#!/usr/bin/env python3
"""Which anchor do sales track: the floor index, the top collection bid, or the floor listing?

Since 2026-09-23 every floor sample (backend/src/floor-history.json) carries the top collection-wide WETH bid
(append-floor-history.js). This prices every sale since then three ways, with the SAME fitted shape:

  index   predicted = floor index at the sale (the endogenous p12 trailing index, as today) x model multiple
  bid     predicted = top collection bid at the sale x model multiple
  ask     predicted = floor listing at the sale x model multiple (what production does: calibrate-floor.js)

Each arm gets its own level constant, re-solved each day on the single sales of the 30 days before (as
calibrate-floor.js does in production), so a steady gap between anchors costs nothing; what is scored is how
well each anchor follows the market between those days. The shape (multiples relative to the index) is fitted
exactly as backtest_hedonic.py does at each origin (current settings), on the sales before it. A full refit
on the bid is not possible yet: the bid has no history before September.

The bid and the listing are the last floor sample at or before the sale (none older than 6 hours: no lookahead).
Error = |predicted / price - 1|; MdAPE on single sales; 95% intervals by resampling whole days.

Usage:  .venv/bin/python backtest_bid_anchor.py [--step 7] [--workers N]
"""
import os, sys, json, math, time, bisect, sqlite3, argparse
from collections import defaultdict
from multiprocessing import Pool
import numpy as np
import fit_hedonic as fh
import backtest_hedonic as bh

DAY = 86400
BID_START = '2026-09-24'
LEVEL_D = int(os.environ.get('LEVEL_D', 30))   # production: 30
MIN_LEVEL = 10
MAX_AGE = 6 * 3600
HISTORY = os.path.join(fh.HERE, '..', 'backend', 'src', 'floor-history.json')
ARMS = ('index', 'bid', 'ask')

def unix(day):
    return int(time.mktime(time.strptime(day, '%Y-%m-%d')))

def fit_and_price(job):
    """Fit the current config on sales up to `origin`; return model/price for the trailing 60 days and the
    `step` days after (the sales whose levels and errors we need)."""
    origin, step = job
    recs, priors = bh.data()
    cfg = bh.CURRENT
    train_all = [r for r in recs if r['u'] <= origin]
    train = [r for r in train_all if bh.keep_sweep(r, cfg['sweeps'])]
    X, cols = fh.build_design(train, priors, sweep_model=cfg['sweeps'])
    y = np.array([r['y'] for r in train])
    w = fh.recency_weights([r['u'] for r in train], cfg['half_life'])
    _, premium, mult, _ = fh.fit_multipliers(train, X, y, w, cols, fh.trait_counts(train), priors, priors,
                                             cfg['alpha'], prior_k=cfg['prior_k'])
    out = []
    for r in recs:
        if origin - (LEVEL_D + 2) * DAY < r['u'] <= origin + step * DAY:
            # model / price relative to the index: exp(predicted log multiple - actual log multiple)
            out.append({'tid': r['tid'], 'u': r['u'], 'sweep': r['sweep'], 'side': r['side'],
                        'test': r['u'] > origin, 'raw': math.exp(fh.predict_log(r, mult, premium) - r['y'])})
    return origin, out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--step', type=int, default=7)
    ap.add_argument('--workers', type=int, default=min(8, os.cpu_count()))
    args = ap.parse_args()

    hist = [h for h in json.load(open(HISTORY)) if h.get('floor')]
    hist.sort(key=lambda h: h['ts'])
    hts = [h['ts'] for h in hist]
    def sample_at(u):
        i = bisect.bisect_right(hts, u) - 1
        if i < 0 or u - hts[i] > MAX_AGE:
            return None
        return hist[i]

    con = sqlite3.connect(fh.DB)
    index_at = {(t, int(u)): f for t, u, f in con.execute('SELECT token_id, event_unix, floor_at_sale FROM v_model_sales WHERE floor_at_sale > 0')}
    con.close()

    recs, _ = bh.data()
    newest = recs[-1]['u']
    start = unix(BID_START)
    origins = list(range(start, newest, args.step * DAY))
    print(f"{len(origins)} origins from {BID_START}, refit every {args.step} days; newest sale "
          f"{time.strftime('%Y-%m-%d %H:%M', time.gmtime(newest))} UTC")
    t0 = time.time()
    with Pool(args.workers) as pool:
        runs = pool.map(fit_and_price, [(o, args.step) for o in origins])
    print(f"fits done in {time.time() - t0:.0f}s")

    sales = []   # each test sale once, with the run that priced it and that run's trailing sales
    for origin, rows in runs:
        enrich = []
        for r in rows:
            idx = index_at.get((r['tid'], r['u']))
            s = sample_at(r['u'])
            if idx is None:
                continue
            # price/index = actual multiple; raw = model/actual  ->  price / (anchor x model) = (idx/anchor) / raw
            a = {'index': idx, 'bid': s and s.get('bid'), 'ask': s and s.get('floor')}
            enrich.append({**r, 'idx': idx, 'anchor': a})
        trail = [e for e in enrich if not e['test'] and not e['sweep']]
        test = [e for e in enrich if e['test']]
        # earlier test sales count toward later days' levels, as in production
        for e in test:
            day0 = e['u'] - e['u'] % DAY
            pool_ = [x for x in trail + [t for t in test if not t['sweep']] if day0 - LEVEL_D * DAY <= x['u'] < day0]
            pred = {}
            for arm in ARMS:
                if not e['anchor'][arm]:
                    continue
                levels = [(x['idx'] / x['anchor'][arm]) / x['raw'] for x in pool_ if x['anchor'][arm]]
                if len(levels) < MIN_LEVEL:
                    continue
                c = float(np.median(levels))
                # predicted / price = (anchor x model x c) / price = (anchor / idx) x raw x c
                pred[arm] = (e['anchor'][arm] / e['idx']) * e['raw'] * c
            sales.append({**e, 'ratio': pred})

    both = [s for s in sales if all(a in s['ratio'] for a in ARMS)]
    singles = [s for s in both if not s['sweep']]
    print(f"\npriced {len(sales)} sales since {BID_START}; {len(both)} have all three anchors and levels "
          f"({len(singles)} single, {len(both) - len(singles)} sweep legs)")

    def mdape(rows, arm):
        return float(np.median([abs(r['ratio'][arm] - 1) for r in rows])) * 100 if rows else float('nan')
    def bias(rows, arm):
        return (float(np.median([r['ratio'][arm] for r in rows])) - 1) * 100 if rows else float('nan')

    print("\nMdAPE % on single sales (median signed error % in brackets: + = predicted too high)")
    segs = [('all singles', singles),
            ('bought at a listing (ASK)', [s for s in singles if s['side'] == 'ASK']),
            ('sold into a bid (BID)', [s for s in singles if s['side'] == 'BID'])]
    for name, rows in segs:
        print(f"  {name:<28} n={len(rows):<4} " + "  ".join(f"{arm} {mdape(rows, arm):5.1f} ({bias(rows, arm):+5.1f})" for arm in ARMS))
    # by month, to see whether one anchor wins when the market moves
    print("\nby month, singles:")
    by_m = defaultdict(list)
    for s in singles:
        by_m[time.strftime('%Y-%m', time.gmtime(s['u']))].append(s)
    for m in sorted(by_m):
        rows = by_m[m]
        print(f"  {m}  n={len(rows):<4} " + "  ".join(f"{arm} {mdape(rows, arm):5.1f}" for arm in ARMS))

    # paired differences, resampling whole days
    days = defaultdict(list)
    for s in singles:
        days[s['u'] // DAY].append(s)
    keys = sorted(days)
    rng = np.random.default_rng(7)
    def diff(rows, a, b):
        return mdape(rows, a) - mdape(rows, b)
    print("\npaired, singles (negative = the first anchor is more accurate); 95% from resampling days:")
    for a, b in (('bid', 'index'), ('ask', 'index'), ('bid', 'ask')):
        point = diff(singles, a, b)
        boots = []
        for _ in range(2000):
            pick = rng.choice(len(keys), size=len(keys), replace=True)
            rows = [s for i in pick for s in days[keys[i]]]
            boots.append(diff(rows, a, b))
        lo, hi = np.percentile(boots, [2.5, 97.5])
        print(f"  {a} - {b}: {point:+.2f}pp (95% {lo:+.2f} .. {hi:+.2f})")

    out = os.path.join(fh.HERE, 'backtest-bid-anchor.json')
    json.dump({'built': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'step_days': args.step, 'level_days': LEVEL_D,
               'n_singles': len(singles),
               'mdape': {name: {arm: mdape(rows, arm) for arm in ARMS} for name, rows in segs},
               'sales': [{'tid': s['tid'], 'u': s['u'], 'side': s['side'], 'sweep': s['sweep'], 'ratio': s['ratio']} for s in both]},
              open(out, 'w'), indent=1)
    print(f"\nwrote {out}")

if __name__ == '__main__':
    main()
