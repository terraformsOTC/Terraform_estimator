#!/usr/bin/env python3
"""
First-cut hedonic fit for Terraforms pricing v2 — both money-sword sub-models.

Target:   y = ln(price_native / floor_at_sale)   (the log floor-multiple)
Estimator: weighted Ridge (the frequentist grouped-ridge ~ partial-pooling the
           plan calls for: rare zones/biomes shrink toward the baseline).
Weights:   recency (exp time-decay, half-life H) x settlement-side mass.
Sub-models:
  money_sword_OFF (liquidation):  weight mass 80% BID / 20% ASK
  money_sword_ON  (retail ask):   weight mass 80% ASK / 20% BID

Features: zone, biome, chroma(Flow base), mode-group(Terrain base), level,
          the Biome 0 Flow badge, the 1of1 / S0 / Spine flags, and one
          interaction: Daydream/Terraform x ln(v1 biome prior). The visual traits
          (Mesa, gm, Matrix, Heartbeat, Synchro, Lith0-like) are tags, not
          features. Mode is the parcel's mode AT THE SALE (views.sql,
          build_dream_history.js). Override specials
          (Godmode/Plague/seeds/Lith0) excluded -> Tier-2, each type one floor
          multiple from its own sales (special_multiples).
Shrinkage: thin traits shrink toward v1's multipliers, except those the maintainer has
           approved for pricing from their own recency-weighted sales
           (SALES_ANCHORED, via sales_anchors).

Outputs:  pricing-v2-coeffs.json  (+ a readable console report)
Deps:     numpy, scikit-learn, stdlib sqlite3/json  (no pandas needed)
"""
import os, sys, json, math, sqlite3, time, copy
from collections import Counter, defaultdict
import numpy as np
from sklearn.linear_model import Ridge

HERE = os.path.dirname(os.path.abspath(__file__))
DB = os.path.join(HERE, os.environ.get('DB_PATH', 'terraforms_sales.db'))
MINTED = os.path.join(HERE, '..', 'backend', 'src', 'minted-traits.json')
SPECIAL = os.path.join(HERE, '..', 'backend', 'src', 'special-tokens.json')
ONE_OF_ONE = os.path.join(HERE, '..', 'backend', 'src', 'one-of-one-ids.json')
PRIORS = os.path.join(HERE, 'v1-priors.json')
OUT = os.path.join(HERE, 'pricing-v2-coeffs.json')

# Half-life of the recency weights.
#
# 2026-09-23: 60 -> 180, chosen by a rolling-origin backtest rather than a single
# holdout: refit every 14 days on sales up to that day, calibrate the level on the
# preceding 30 days (the way production does), score the next 14 days. Median
# absolute error, side-matched, over two separate years of out-of-sample sales:
#
#                                         2024-09..2025-09   2025-09..2026-09
#   H=60  alpha=10, v1 premia (was live)       11.05%              9.95%
#   H=180 alpha=3, fitted extras + DDTF x biome 10.73%              8.85%
#
# The level is recalibrated daily against sales, so the half-life only has to
# carry the SHAPE — relative trait premiums — which moves slowly. 60 days threw
# most of the data away to track it. 120-270 is a flat optimum; 30 is worse.
# The earlier sweep (ab_vs_v1.js) scored one 20% holdout adjacent to training,
# the same flaw noted on ALPHA below.
#
# 2026-10-21: re-checked with backtest_hedonic.py (52 two-week windows, level
# re-solved daily on the trailing 30 days as production does) once every parcel
# bought at its listed price was in the fit, sweeps included. Nothing beat 180 /
# alpha 3 beyond noise (MdAPE on all purchases, year to 2025-10-20 / 2026-10-20):
#   H=180 a=3 (kept)    9.78% / 8.32%
#   H=270 a=1           9.82% / 8.08%   -0.11pp both years (95% -0.25..+0.25)
#   H=180 a=1           9.68% / 8.25%   -0.08pp (95% -0.20..+0.07)
# Training on two-parcel carts only would have scored 0.3pp better on single
# sales (H=270, a=1); the maintainer chose to keep every purchase (see SWEEP_MODEL).
HALF_LIFE_D = float(os.environ.get('HALF_LIFE_DAYS', 180))
# Recency for a trait's OWN sales (sales_anchors, special_multiples), separate from
# the fit's: the approved rare traits follow their recent sales, while the
# fit's half-life is about the stability of the whole model's shape. At 270 the
# anchors would lean on older sales and undo the approved moves (Dread 7.2x ->
# 4.1x, biome 39 3.0x -> 2.0x).
ANCHOR_HALF_LIFE_D = float(os.environ.get('ANCHOR_HALF_LIFE_DAYS', 180))
# Grid extends below 1.0 so CV can find the true optimum instead of pinning to the
# grid floor (the prior fit selected alpha=1 for both sub-models — a boundary hit
# that means the search never bracketed the minimum).
ALPHA_GRID = [0.1, 0.3, 1.0, 3.0, 10.0, 30.0, 100.0]
# Reference level per factor, dropped from the design matrix. Without this, a full
# dummy set for zone AND biome alongside an intercept is collinear (the dummies sum
# to the intercept), so ridge — not the data — decides how the level is split
# between them. Coefficients then sit on a penalty-determined scale that means
# nothing in particular, and blending them with v1 priors compares two different
# quantities. Dropping a reference makes every coefficient "premium relative to the
# reference parcel", which is exactly what build_priors.js measures.
# Chosen as the most-traded FLOOR-tier value: common enough for a stable intercept,
# unremarkable enough to be a true 1.0 baseline. MUST match build_priors.js.
REF_ZONE = os.environ.get('REF_ZONE', 'Holo')      # 1,799 eligible sales
REF_BIOME = os.environ.get('REF_BIOME', '46')      # 695 eligible sales
# Prior strength, in sales. A trait level with exactly K eligible sales lands
# halfway between its fitted value and its v1 prior. 0 disables shrinkage entirely
# (pure data fit — reproduces the old behaviour).
# K=120 by the same sweep — a strong prior. Held-out error falls monotonically as
# K rises (10.7% -> 10.0% at H=60), which is itself the finding: v1's hand-tuned
# multipliers carry real information, and the sales data alone does not beat them.
PRIOR_K = float(os.environ.get('PRIOR_K', 120))
# How settlement side enters the model.
#   'dummy'    — ONE fit over all sales with an is-ask indicator. ask = bid x a
#                single fitted premium, so the band cannot invert: it is the same
#                parcel priced on two sides, not two parcels priced independently.
#   'reweight' — the original: two separate fits, 80/20 and 20/80 weight mass.
#                Nothing tied the two together, so per-trait noise flipped 16.4%
#                of parcels to bid-above-ask (25.6% once alpha was equalised),
#                against raw data that says ask clears ~25% ABOVE bid at every
#                level bucket and every zone-richness quartile (+18.6% to +26.0%).
#                Kept for reproducing the first fit.
SIDE_MODEL = os.environ.get('SIDE_MODEL', 'dummy')
# Alpha override, and why there is one.
#
# holdout_eval splits on time and scores the most recent 20% of the DB — but that
# window is temporally adjacent to the training data, so a barely-regularised fit
# that tracks the current regime scores well on it. Against sales that landed
# AFTER the DB was built (the live /sales feed, 50 settled sales), the CV pick is
# the worst model on the grid:
#
#   alpha    live feed    bias
#   3          5.4%       -2.4%
#   10         5.0%       +0.8%   <- best out-of-sample
#   30         5.6%       +1.9%
#   100        5.8%       +1.1%
#
# So CV is anti-correlated with real out-of-sample error here, and reading it
# straight would ship the worst option.
#
# 2026-09-03: was 30. The feed those numbers came from was missing ~30% of its
# sales — backend/src/sales.js dropped Blur Pool ETH fills, which are bid-side,
# so alpha was being chosen against an ask-skewed sample. With the full feed the
# minimum moves to 10, which also lands nearly unbiased (+0.8% vs +1.9%).
#
# 2026-09-23: 10 -> 3, from the rolling-origin backtest described at HALF_LIFE_D
# (~3,200 out-of-sample sales, not 50). At H=180: alpha 3 / 10 / 30 scored
# 10.83 / 11.04 / 11.01% on the older year and 8.77 / 9.00 / 9.51% on the recent
# one. The prior shrinkage already handles thin traits, so the penalty has less
# to do. Re-check with ALPHA=, or ALPHA=cv for the (untrustworthy) CV pick.
ALPHA = os.environ.get('ALPHA', '3')
# Rare-zone pooling is off by default now that priors exist: shrinking a thin zone
# toward its OWN v1 prior strictly beats merging it into a 'ZONE_rare' bucket that
# averages mythical 1-of-1 zones together with floor zones. Set >0 to re-enable.
MIN_ZONE_N = int(os.environ.get('MIN_ZONE_N', 0))
OVERRIDE_SPECIALS = {'Godmode', 'Plague', 'X-Seed', 'Y-Seed', 'Lith0'}
# Godmode is not in special-tokens.json: snapshotTraits.js lists it. MUST match.
GODMODE_IDS = {83, 124, 1955}
# Traits whose prior is their own recency-weighted sales (sales_anchors) rather
# than v1's hand-set multiplier. The maintainer reviews them trait by trait (the audit's
# sales_implied against v1_prior) and approves; every other trait stays on its v1
# prior until he has. ANCHOR_SALES=0 reproduces the all-v1 fit.
#   2026-10-20  level 20, Dread, biome 39
#   2026-10-20  the five whose sales sat above v1: First Earth, Avidana, biome
#               17, and the Biome 0 Flow and Matrix badges (Matrix left the
#               model 2026-10-21; see badges)
#   2026-11-04  [SOON], after #2320 sold at 0.90 WETH (16 sales; that one carries
#               93% of the anchor's weight)
#   2026-12-23  biome 9 (v1 floor prior 1.03x dragged blended 1.29x below fitted
#               1.53x and sales_implied 1.63x), plus Tetsu, Aetherking and Shahra
#               whose recent sales sat well above their v1 priors. Gemina stayed
#               on its v1 prior after rolling-origin backtesting showed anchoring
#               it degraded out-of-sample error (24.0% -> 33.2%).
SALES_ANCHORED = {
    ('level', '20'), ('zone', 'Dread'), ('biome', '39'),
    ('zone', 'First Earth'), ('zone', 'Avidana'), ('biome', '17'),
    ('badge', 'biome0_flow'), ('zone', '[SOON]'),
    ('biome', '9'), ('zone', 'Tetsu'), ('zone', 'Aetherking'), ('zone', 'Shahra'),
}
ANCHOR_SALES = os.environ.get('ANCHOR_SALES', '1') != '0'
# Anchored traits priced by their own sales alone: the anchor with no share left on
# the ridge fit, read with its own half-life (days). Level 20 (2026-10-21):
# the two May 2026 sales (#7508 at 7.7 ETH, #6339 at 8.5) are the penthouse
# market. Their anchor sat at 23.4x, and n/(n+K) still left 9% on the ridge's
# 15.7x, a read of the same dozen sales shrunk toward no premium.
# 2026-11-04: half-life 90 -> 180 days, the same as the other anchors. The
# May pair still carries 96% of the weight, so the premium only moved 26.19x ->
# 25.88x; the difference is that a new sale displaces them less quickly.
SALES_ONLY = {('level', '20'): 180.0}
ANCHOR_ROUNDS = 4
# Tier-2 types priced at a floor multiple from their own sales (special_
# multiples; Godmode since 2026-10-21). X-Seed keeps v1's price, and
# hedonicModel.js values Y-Seeds as X-Seeds (2026-10-20).
SALES_PRICED_SPECIALS = {'Lith0', 'Plague', 'Godmode'}
# Premiums the maintainer has set outright, overriding both the fit and any prior.
# Rare biomes, set to what their two latest sales say (2026-10-21, from
# the rare-trait check: each sale against today's model on its day). Biome 74
# 11.9x (the blend gave 6.65x), 81 5.44x (4.27x), 77 6.38x (5.05x), 78 5.60x
# (4.54x). Biomes 76 and 79 stay where they are.
FIXED_PREMIUMS = {('biome', '74'): 11.9, ('biome', '81'): 5.44, ('biome', '77'): 6.38, ('biome', '78'): 5.60}
# Tier-2 floor multiples the maintainer has set over what the type's sales give. Plague
# (2026-10-21): in line with its two latest sales (#1239 at 50 ETH, Dec 2024;
# #4649 at 135, Dec 2022), 10% under the 81.2x the median of all seven gave.
# Godmode (2026-10-23): 60x the floor on the ask side, so the site reads
# 13-14 ETH (13.48 at floor 0.2809 and calibration 0.80; the multiple applies to
# the calibrated floor, so 45x had been showing ~10.1). Its two latest sales: #83
# at 14 ETH, Oct 2025; #1955's June 2026 deal, 11 ETH plus #2451 (Blossom zone,
# biome 0) — the 11 went through Blur, #2451 followed in a separate transfer
# two minutes later; our model valued #2451 ~1.1 ETH that day. The DB has the 11.
# Each entry is (side, multiple): 'bid' is served as the bid; 'ask' is divided by
# the fitted ask premium so the ask lands on it.
FIXED_SPECIAL_MULTIPLES = {'Plague': ('bid', 72.7), 'Godmode': ('ask', 60.0)}
# Sales the maintainer has ruled out of the model, each with his reason
# (excluded-sales.json; own-price.js reads the same file for the floor index and
# the calibration): bids accepted so far under a parcel's value as to be
# anomalous.
EXCLUDED_SALES = {(e['tx'].lower(), int(e['tokenId']))
                  for e in json.load(open(os.path.join(HERE, 'excluded-sales.json')))['sales']}
# Fills that were not sales at all (backend/src/not-sales.json: a defaulted
# borrower buying back foreclosed collateral, 2026-12-24) are out of the model too.
EXCLUDED_SALES |= {(e['tx'].lower(), int(e['tokenId']))
                   for e in json.load(open(os.path.join(HERE, '..', 'backend', 'src', 'not-sales.json')))['sales']}
# Sweep legs: several parcels settled in one transaction, each its own order at its
# own price. The view (v_model_sales) drops every multi-parcel transaction as a
# possible bundle, but only one order spanning several parcels repeats its total
# on every leg. A leg is its own price when no other leg of the transaction
# shares that price, when several sellers share it (separate listings), or when
# it is under 1.5x the day's floor (a floor sweep from one seller; a bundle
# order's total would be far above that) — the same test export_sales_history.js
# uses to tell sweeps from bundles on the /sales page. 2026-10-20: these
# are clear data points and belong in the model. INCLUDE_SWEEPS=0 drops them.
INCLUDE_SWEEPS = os.environ.get('INCLUDE_SWEEPS', '1') != '0'
BUNDLE_MIN_FLOOR_MULTIPLE = 1.5
# How sweep legs enter the fit. 'pool' (default): every leg bought at its own
# listed price, as a single sale. 2026-10-21: collectors buying listed
# parcels at their listed price is real data, however the transaction was
# structured, and belongs in the model even where the backtest scores it a little
# worse (two-parcel carts only, 'pairs', scored 0.3pp better on single sales;
# bigger sweeps are 85% floor listings). 'dummy': every leg with its own fitted
# discount (never served). 'off': none. The calibration reads the same sales
# (own-price.js).
SWEEP_MODEL = os.environ.get('SWEEP_MODEL', 'pool')
MODE_GROUP = {'Terrain': 'Terrain', 'Daydream': 'DDTF', 'Terraform': 'DDTF',
              'Origin Daydream': 'ORIG', 'Origin Terraform': 'ORIG'}
# Plan §4.5: level premium lives ONLY at the extremes (basement L1–3, penthouse
# L18–20). Interior levels L4–17 are pooled flat (no dummy → absorbed into the
# baseline, multiplier 1.0). Fitting a free dummy per level instead let thin
# interior cells learn large spurious premiums/discounts from noise — e.g. the
# prior fit priced L17–L19 BELOW floor (0.46–0.60x) and missed L1 entirely.
EXTREME_LEVELS = {1, 2, 3, 18, 19, 20}
# Parcel flags fitted as features. Since 2.2.0 these are fitted directly rather
# than v1 premiums stacked after the fit.
# 2026-12-23 (2.5.0): split 1of1 into Terrain (`one_of_one`, ~1.04x) vs non-Terrain
# (`one_of_one_non_terrain`, ~0.96x — Daydream/Terraform hide the 1of1 terrain) and
# add Terrain high-??? (>50,000, ~1.024x); both improved out-of-sample accuracy in
# a 52-window rolling-origin backtest (2024-12 .. 2026-12).
EXTRA_FLAGS = ['one_of_one', 'one_of_one_non_terrain', 's0', 'spine', 'high_mystery_terrain']
HIGH_MYSTERY_MIN = 50000
S0_MIN, S0_MAX = 1703376000, 1705190399     # MUST match snapshotTraits.js
# Daydream / Terraform hide the terrain, so a biome premium should not carry over
# in full. One interaction captures it: DDTF x ln(biome multiple), fitted, so a
# DDTF parcel's biome effect is scaled by biome^beta (beta < 0).
# 2026-12-23 (2.5.0): pass 2 drives this interaction from pass 1's blended biome
# multipliers (floored at 1.0) rather than v1 priors alone, so biomes v1 rated as
# floor (such as biome 9 and biome 35) still get a Daydream discount and cheap
# Daydream flips do not dilute their Terrain premiums.
DDTF_BIOME_INTERACTION = os.environ.get('DDTF_BIOME', '1') != '0'
# Plausible floor-multiple band; outside = data error / uncaught wash -> drop.
# Level 20 has no upper bound (2026-10-21): penthouses at 52x and 62x the
# floor (#6698 at 15 ETH, #5825 at 17.99) were real sales.
MULT_LO, MULT_HI = 0.25, 40.0
UNCAPPED_LEVELS = {20}

def load_aux():
    mt = {e['tokenId']: e for e in json.load(open(MINTED))}
    special = json.load(open(SPECIAL))
    override_ids = {int(k) for k, v in special.items() if v in OVERRIDE_SPECIALS}
    flags = {
        'one_of_one': set(json.load(open(ONE_OF_ONE))),
        'spine': {int(k) for k, v in special.items() if v == 'Spine'},
        'special': {int(k): v for k, v in special.items()},
    }
    return mt, override_ids, flags

def is_s0(m):
    ts = m.get('antennaFirstTs') or 0
    return bool(m.get('antennaOn')) and S0_MIN <= ts <= S0_MAX

def tier2_type(tid, m, flags):
    """The Tier-2 type the site prices a parcel under (hedonicModel.js isTier2,
    snapshotTraits.js specialType): Godmode, else a special-tokens type, else
    Plague chroma — or None for a parcel the fit prices."""
    if tid in GODMODE_IDS:
        return 'Godmode'
    st = flags['special'].get(tid) or ('Plague' if m['chroma'] == 'Plague' else None)
    return st if st in OVERRIDE_SPECIALS else None

def load_records(mt, override_ids, flags):
    """Eligible sales for the fit, and the Tier-2 sales kept aside for
    special_multiples. Eligible = the view's model_eligible, plus sweep legs that
    carry their own price (INCLUDE_SWEEPS)."""
    con = sqlite3.connect(DB)
    rows = con.execute("""
        SELECT token_id, event_unix, price_native, floor_at_sale, side,
               zone, biome, level, mode, model_eligible, is_bundle, tx_hash, lower(seller)
        FROM v_model_sales
        WHERE floor_at_sale > 0 AND price_native > 0
          AND is_wash = 0 AND lower(buyer) <> lower(seller)
          AND payment_symbol IN ('ETH', 'WETH')
    """).fetchall()
    con.close()
    # Legs of one transaction at one price, and how many sellers they come from;
    # and how many parcels each transaction settled.
    groups = defaultdict(lambda: [0, set()])
    tx_tokens = defaultdict(set)
    for r in rows:
        if r[10]:
            g = groups[(r[11], r[2])]
            g[0] += 1
            g[1].add(r[12])
            tx_tokens[r[11]].add(r[0])
    def own_price(tx, price, floor):
        n, sellers = groups[(tx, price)]
        return n == 1 or len(sellers) > 1 or price < BUNDLE_MIN_FLOOR_MULTIPLE * floor
    recs, tier2, dropped = [], [], Counter()
    for tid, u, price, floor, side, zone, biome, level, mode, eligible, bundle, tx, seller in rows:
        if (str(tx).lower(), tid) in EXCLUDED_SALES:
            dropped['excluded_by_hand'] += 1; continue
        if bundle:
            if not (INCLUDE_SWEEPS and own_price(tx, price, floor)):
                dropped['bundle_order'] += 1; continue
        elif not eligible:
            dropped['ineligible'] += 1; continue
        m = mt.get(tid)
        if m is None:
            dropped['not_in_snapshot'] += 1; continue
        mult = price / floor
        lvl = int(level) if (level not in (None, '')) else int(m['level'])
        rec = {
            'tid': tid, 'u': int(u), 'y': math.log(mult), 'mult': mult,
            'side': side,
            'zone': zone or m['zone'],
            'biome': str(biome if biome is not None else m['biome']),
            'level': lvl,
            'mode_group': MODE_GROUP.get(mode or m['mode'], 'Terrain'),
            'chroma': m['chroma'],                 # Flow / Pulse / Hyper (Plague: Tier-2)
            'mystery': m['mysteryValue'],
            'one_of_one': tid in flags['one_of_one'] and MODE_GROUP.get(mode or m['mode'], 'Terrain') == 'Terrain',
            'one_of_one_non_terrain': tid in flags['one_of_one'] and MODE_GROUP.get(mode or m['mode'], 'Terrain') != 'Terrain',
            'high_mystery_terrain': (m['mysteryValue'] is not None and m['mysteryValue'] > HIGH_MYSTERY_MIN
                                     and MODE_GROUP.get(mode or m['mode'], 'Terrain') == 'Terrain'),
            's0': is_s0(m),
            # Penthouse outranks Spine (2026-10-20): on a level-20 parcel the
            # Spine flag adds nothing, and the sale counts toward the penthouse.
            'spine': tid in flags['spine'] and lvl != 20,
            'sweep': bool(bundle),
            'tx_legs': len(tx_tokens[tx]) if bundle else 1,
        }
        if bundle and (SWEEP_MODEL == 'off' or (SWEEP_MODEL == 'pairs' and rec['tx_legs'] != 2)):
            dropped['sweep_not_pair' if SWEEP_MODEL == 'pairs' else 'sweep'] += 1; continue
        special = tier2_type(tid, m, flags)
        if special is not None:
            # Out of the fit; priced from its own sales. Only the lower band
            # applies: a Plague parcel at 70x the floor is a real sale.
            if mult >= MULT_LO:
                tier2.append({**rec, 'special': special})
            dropped['override_special'] += 1; continue
        if tid in override_ids:
            dropped['override_special'] += 1; continue
        if m['chroma'] == 'Plague':           # Plague = Tier-2 override
            dropped['plague_chroma'] += 1; continue
        if not (MULT_LO <= mult and (mult <= MULT_HI or lvl in UNCAPPED_LEVELS)):
            dropped['extreme_multiple'] += 1; continue
        recs.append(rec)
    return recs, tier2, dropped

def badges(r):
    """The badges the model prices: Biome 0 Flow only, a biome-and-chroma
    effect. The visual traits left the model 2026-10-21 (complexity for no
    reliable signal) — Mesa, gm and Matrix, then Heartbeat; like Lith0-like and
    Synchro they stay tags on the site, their parcels valued as plain parcels of
    their zone, biome and chroma."""
    b = {}
    b['biome0_flow'] = 1 if (r['biome'] == '0' and r['chroma'] == 'Flow') else 0
    return b

def pool_rare_zones(recs, min_n):
    cnt = Counter(r['zone'] for r in recs)
    rare = {z for z, c in cnt.items() if c < min_n}
    for r in recs:
        if r['zone'] in rare:
            r['zone'] = 'ZONE_rare'
    return len(rare), sum(cnt[z] for z in rare)

def ddtf_biome_x(r, biome_map, floor_one=False):
    """Interaction regressor: ln(biome multiple) on Daydream/Terraform parcels, 0
    elsewhere. Pass 1 uses v1 priors; pass 2 uses pass 1's blended biome
    multipliers (floored at 1.0 so sub-1.0 floor biomes do not invert into a
    Daydream premium)."""
    if r['mode_group'] != 'DDTF':
        return 0.0
    lo = 1.0 if floor_one else 1e-6
    return math.log(max(float(biome_map.get(r['biome'], 1.0)), lo))

def build_design(recs, priors, sweep_model=None):
    # REF_ZONE / REF_BIOME are dropped: they ARE the baseline, so their coefficient
    # is 1.0 by construction and estimating one would make the design collinear.
    zones = sorted({r['zone'] for r in recs} - {REF_ZONE})
    biomes = sorted({r['biome'] for r in recs} - {REF_BIOME}, key=lambda x: int(x))
    # Only extreme levels get a dummy; interior L4–17 pool flat into the baseline.
    levels = sorted(l for l in {r['level'] for r in recs} if l in EXTREME_LEVELS)
    chromas = ['Pulse', 'Hyper']          # Flow = baseline
    modes = ['DDTF', 'ORIG']              # Terrain = baseline
    badge_names = ['biome0_flow']
    cols = ([f'zone={z}' for z in zones] + [f'biome={b}' for b in biomes] +
            [f'level={l}' for l in levels] + [f'chroma={c}' for c in chromas] +
            [f'mode={m}' for m in modes] + [f'badge={b}' for b in badge_names] +
            [f'extra={e}' for e in EXTRA_FLAGS] +
            (['inter=ddtf_biome'] if DDTF_BIOME_INTERACTION else []))
    # Settlement side as a feature rather than as a pair of reweighted fits. BID is
    # the baseline; the ASK coefficient IS the bid/ask spread, estimated once from
    # all 20,271 sales instead of inferred by differencing two independent fits.
    if SIDE_MODEL == 'dummy':
        cols = cols + ['side=ask']
    sweep_dummy = (sweep_model or SWEEP_MODEL) == 'dummy' and any(r.get('sweep') for r in recs)
    if sweep_dummy:
        cols = cols + ['sweep=1']
    idx = {c: i for i, c in enumerate(cols)}
    X = np.zeros((len(recs), len(cols)), dtype=np.float64)
    for i, r in enumerate(recs):
        if r['zone'] != REF_ZONE: X[i, idx[f"zone={r['zone']}"]] = 1
        if r['biome'] != REF_BIOME: X[i, idx[f"biome={r['biome']}"]] = 1
        if r['level'] in EXTREME_LEVELS: X[i, idx[f"level={r['level']}"]] = 1
        if r['chroma'] in chromas: X[i, idx[f"chroma={r['chroma']}"]] = 1
        if r['mode_group'] in modes: X[i, idx[f"mode={r['mode_group']}"]] = 1
        for bn, bv in badges(r).items():
            if bv: X[i, idx[f'badge={bn}']] = 1
        for e in EXTRA_FLAGS:
            if r[e]: X[i, idx[f'extra={e}']] = 1
        if DDTF_BIOME_INTERACTION:
            X[i, idx['inter=ddtf_biome']] = ddtf_biome_x(r, priors['biome'])
        if SIDE_MODEL == 'dummy' and r['side'] == 'ASK': X[i, idx['side=ask']] = 1
        if sweep_dummy and r.get('sweep'): X[i, idx['sweep=1']] = 1
    return X, cols

def side_weights(recs, w_time, bid_share):
    """Scale time-weights so total mass is bid_share on BID, (1-bid_share) on ASK."""
    w_time = np.asarray(w_time, float)
    is_bid = np.array([r['side'] == 'BID' for r in recs])
    mb, ma = w_time[is_bid].sum(), w_time[~is_bid].sum()
    w = np.where(is_bid, w_time * (bid_share / mb), w_time * ((1 - bid_share) / ma))
    return w * (len(w) / w.sum())          # normalise mean(w)=1 so alpha is comparable

def holdout_eval(X, y, w, alpha, order, frac=0.20):
    n = len(y); k = int(n * (1 - frac))
    tr, te = order[:k], order[k:]
    mdl = Ridge(alpha=alpha, fit_intercept=True)
    mdl.fit(X[tr], y[tr], sample_weight=w[tr])
    pred = mdl.predict(X[te])
    pct = np.abs(np.exp(pred - y[te]) - 1.0)     # |predicted/actual - 1| in multiple space
    return float(np.median(pct))

def select_shared_alpha(recs, X, y, u, shares):
    """One alpha for every sub-model, chosen jointly by the worst sub-model's
    held-out error.

    Selecting alpha per sub-model is what made the two incomparable. Ridge runs
    with fit_intercept=True, so the intercept is NOT penalised: at a high alpha
    the trait coefficients are squashed toward 1 and the level collects in the
    baseline, at a low alpha it stays out in the coefficients. The first fit
    picked 100 for the bid model and 0.1 for the ask model, so their baselines
    (1.56x vs 1.09x) were measuring different things — and on any parcel without
    a strong trait multiple to outweigh that gap, the bid band sat ABOVE the ask
    band. 16.4% of tier-1 parcels, rising to 32% of the plainest sixth, against
    raw data that says ask clears 25% above bid.

    side_weights already normalises mean(w)=1 with the comment "so alpha is
    comparable". This is the part that actually uses that.

    Criterion is the worst side, not the mean: a mean lets a good bid fit pay for
    a bad ask fit, and the ask model is the one setting the top of the band. In
    practice the bid model is nearly flat in alpha (10.34% at 0.1 vs 10.01% at
    100 — inside the noise) while the ask model degrades steeply, so the joint
    choice costs the bid side ~0.3pp and saves the ask side ~2.9pp.
    """
    ref = max(u)
    w_time = np.power(0.5, ((ref - np.asarray(u)) / 86400.0) / HALF_LIFE_D)
    order = np.argsort(u)
    scored = []
    for a in ALPHA_GRID:
        errs = [holdout_eval(X, y, side_weights(recs, w_time, bs), a, order)
                for bs in shares]
        scored.append((max(errs), a, errs))
    worst, alpha, errs = min(scored, key=lambda t: t[0])
    print(f"Shared alpha {alpha} (worst-side held-out error {worst:.1%}; "
          + ", ".join(f"{bs:.0%} bid -> {e:.1%}" for bs, e in zip(shares, errs)) + ")\n")
    return alpha


def fit_submodel(recs, X, y, u, label, bid_share, alpha=None):
    ref = max(u)
    w_time = np.power(0.5, ((ref - np.asarray(u)) / 86400.0) / HALF_LIFE_D)
    w = side_weights(recs, w_time, bid_share)
    order = np.argsort(u)                          # time order for the split
    if alpha is None:
        # Per-sub-model selection. Kept for SHARED_ALPHA=0 / historical fits only —
        # see select_shared_alpha for why this is not the default any more.
        scored = [(holdout_eval(X, y, w, a, order), a) for a in ALPHA_GRID]
        holdout_err, alpha = min(scored, key=lambda t: t[0])
    else:
        holdout_err = holdout_eval(X, y, w, alpha, order)
    mdl = Ridge(alpha=alpha, fit_intercept=True)
    mdl.fit(X, y, sample_weight=w)                 # final fit on all data
    # in-sample weighted R^2
    pred = mdl.predict(X)
    ss_res = np.sum(w * (y - pred) ** 2)
    ybar = np.average(y, weights=w)
    ss_tot = np.sum(w * (y - ybar) ** 2)
    r2 = 1 - ss_res / ss_tot
    return mdl, dict(label=label, bid_share=bid_share, alpha=alpha,
                     holdout_median_pct_err=holdout_err, weighted_r2=float(r2),
                     n=len(y))

def coeffs_to_multipliers(mdl, cols, priors, ddtf_biome_map=None, ddtf_floor_one=False):
    out = {'baseline_multiple': float(math.exp(mdl.intercept_)),
           'zone': {}, 'biome': {}, 'level': {}, 'chroma': {}, 'mode': {}, 'badge': {},
           'extra': {}}
    bmap = ddtf_biome_map if ddtf_biome_map is not None else priors['biome']
    lo = 1.0 if ddtf_floor_one else 1e-6
    for c, b in zip(cols, mdl.coef_):
        kind, name = c.split('=', 1)
        # side=ask is the bid/ask spread, not a trait. It scales the baseline, so
        # it is returned separately rather than dropped into a multiplier table
        # that consumers apply per parcel.
        if kind == 'side':
            continue
        if kind == 'sweep':
            # What a sweep leg clears at against the same parcel sold alone. Kept
            # for the record and for reading sweep legs fairly (predict_log); the
            # site prices a single sale and never applies it.
            out['sweep_discount'] = round(float(math.exp(b)), 4)
            continue
        if kind == 'inter':
            # Expanded to a per-biome table so the backend needs no priors at
            # runtime: a DDTF parcel on biome b multiplies by biome_b ** beta.
            beta = float(b)
            out['ddtf_biome_beta'] = round(beta, 6)
            out['mode_biome'] = {'DDTF': {
                str(k): round(math.exp(beta * math.log(max(float(v), lo))), 4)
                for k, v in bmap.items()}}
            continue
        out[kind][name] = round(float(math.exp(b)), 4)
    return out


def ask_premium(mdl, cols):
    """exp(beta) on the is-ask indicator: how much more a taken listing settles
    for than an accepted offer on the same parcel. One number, >1, applied to the
    baseline — which is precisely what makes an inverted band unrepresentable."""
    for c, b in zip(cols, mdl.coef_):
        if c == 'side=ask':
            return float(math.exp(b))
    return 1.0

def trait_counts(recs):
    """Unweighted eligible-sale count per trait level — the evidence behind each
    coefficient. Deliberately NOT time-weighted: recency decides how much a sale
    says about today's price, but prior strength is about how much data exists at
    all, and a 2022 Aetherking sale is still evidence that Aetherking is rare."""
    c = {'zone': Counter(), 'biome': Counter(), 'level': Counter(), 'badge': Counter()}
    for r in recs:
        c['zone'][r['zone']] += 1
        c['biome'][r['biome']] += 1
        # str() because coefficient names come back off the design-matrix columns
        # as strings ('level=1' -> '1'). Counting under int 1 would silently miss
        # every lookup, zeroing w and handing all levels to the prior.
        if r['level'] in EXTREME_LEVELS: c['level'][str(r['level'])] += 1
        for bn, bv in badges(r).items():
            if bv: c['badge'][bn] += 1
    return c

def shrink_to_priors(mult, counts, priors, K, anchors=None):
    """Blend each fitted coefficient toward its prior with weight n/(n+K).

    The prior is the trait's own sales (`anchors`, from sales_anchors, already in
    coefficient space) wherever it has any, and its v1 multiplier otherwise. A
    thin trait therefore lands near what its own recent sales say rather than near
    v1's hand-set number, while a well-traded one stays with the fit.

    In LOG space: these are multipliers, so the neutral midpoint between 0.5x and
    2.0x is 1.0x, not 1.25x. A linear blend would bias every coefficient upward.

    Zone/biome/level priors are TOTAL floor-multiples for a reference parcel
    carrying that trait, but a fitted coefficient is only one factor in
    `baseline x zone_c x biome_c x ...`. They have to be divided into coefficient
    space first, or the blend silently inflates every shrunk trait by the baseline
    (~8%). Badge priors are already interaction premiums, not totals, so they are
    used as-is.

    A trait in SALES_ONLY that has sales takes its anchor outright.
    """
    if K <= 0:
        return []
    base = mult['baseline_multiple']
    audit = []
    for kind in ('zone', 'biome', 'level', 'badge'):
        pri = priors.get(kind, {})
        for name, fitted in list(mult[kind].items()):
            # A zone v1 has never heard of (custom 1-of-1 zones) gets v1's own
            # default for an unknown zone: no premium.
            v1 = pri.get(str(name), 1.0)
            if v1 <= 0: v1 = 1.0
            if kind != 'badge': v1 = v1 / base
            anchor = (anchors or {}).get((kind, str(name)))
            prior = anchor if anchor is not None else v1
            n = counts[kind].get(name, 0)
            w = 0.0 if anchor is not None and (kind, str(name)) in SALES_ONLY else n / (n + K)
            blended = math.exp(w * math.log(fitted) + (1 - w) * math.log(prior))
            mult[kind][name] = round(blended, 4)
            audit.append({'kind': kind, 'name': str(name), 'n': n, 'w': round(w, 3),
                          'fitted': fitted, 'prior': round(prior, 4),
                          'prior_source': 'sales' if anchor is not None else 'v1',
                          'v1_prior': round(v1, 4), 'blended': round(blended, 4)})
    return audit

def predict_log(r, mult, premium):
    """ln(floor multiple) the model gives a record's parcel on its sale's side —
    the product hedonicModel.js forms in subModelMultiple, so this sees what the
    site serves."""
    lg = math.log(mult['baseline_multiple'])
    lg += math.log(mult['zone'].get(r['zone'], 1.0))
    lg += math.log(mult['biome'].get(r['biome'], 1.0))
    lg += math.log(mult['level'].get(str(r['level']), 1.0))
    if r['chroma'] in ('Pulse', 'Hyper'):
        lg += math.log(mult['chroma'].get(r['chroma'], 1.0))
    g = r['mode_group']
    if g != 'Terrain':
        lg += math.log(mult['mode'].get(g, 1.0))
    mb = mult.get('mode_biome', {}).get(g, {}).get(r['biome'])
    if mb is not None:
        lg += math.log(mb)
    for bn, bv in badges(r).items():
        if bv: lg += math.log(mult['badge'].get(bn, 1.0))
    for e in EXTRA_FLAGS:
        if r[e]: lg += math.log(mult['extra'].get(e, 1.0))
    if r['side'] == 'ASK':
        lg += math.log(premium)
    if r.get('sweep') and 'sweep_discount' in mult:
        lg += math.log(mult['sweep_discount'])
    return lg

def trait_keys(r):
    """The shrunk coefficients a record carries (the reference zone and biome
    are fixed at 1.0 and carry none)."""
    keys = []
    if r['zone'] != REF_ZONE: keys.append(('zone', r['zone']))
    if r['biome'] != REF_BIOME: keys.append(('biome', r['biome']))
    if r['level'] in EXTREME_LEVELS: keys.append(('level', str(r['level'])))
    keys += [('badge', bn) for bn, bv in badges(r).items() if bv]
    return keys

def recency(us, half_life=None):
    """Half-life weights, relative to the newest of `us`: only the ratios
    matter, so a trait whose sales are all old still speaks for itself, its
    latest sales loudest. Defaults to the anchors' half-life."""
    h = ANCHOR_HALF_LIFE_D if half_life is None else half_life
    ref = max(us)
    return [0.5 ** (((ref - u) / 86400.0) / h) for u in us]

def wmedian(xs, ws):
    """Weighted median, interpolated between neighbours (midpoint rule). Robust
    to the odd valuable parcel dumped into a floor bid or flipped in launch week,
    which a mean over a handful of sales is not; two equal-weight sales give
    their midpoint."""
    pts = sorted(zip(xs, ws))
    total = sum(w for _, w in pts)
    acc, mids = 0.0, []
    for _, w in pts:
        mids.append((acc + w / 2) / total)
        acc += w
    if mids[0] >= 0.5: return pts[0][0]
    if mids[-1] <= 0.5: return pts[-1][0]
    for i in range(1, len(pts)):
        if mids[i] >= 0.5:
            t = (0.5 - mids[i - 1]) / (mids[i] - mids[i - 1])
            return pts[i - 1][0] + t * (pts[i][0] - pts[i - 1][0])

def sales_anchors(recs, mult, premium, half_life=None):
    """Each zone, biome, extreme level and badge's premium as its own sales put
    it: the recency-weighted median, over its sales, of price / the model's price
    for the same parcel without that premium.

    These replace v1's hand-set multipliers as the priors (shrink_to_priors), so a
    trait with too few sales for the fit to trust lands on its own recent sales
    (2026-10-20: trust the objective sales data, however scarce). The fit
    itself can't do this: ridge pulls a premium resting on a few sales toward
    none, and the recency weights make old sales of a rare trait nearly
    weightless — so before this, level 20's two May 2026 sales at ~27x the floor
    moved its premium from v1's 11.1x to 11.2x."""
    us = [r['u'] for r in recs]
    wts = recency(us, half_life)
    own_wts = {key: recency(us, h) for key, h in SALES_ONLY.items()}
    by = defaultdict(lambda: ([], []))
    for i, r in enumerate(recs):
        lg = predict_log(r, mult, premium)
        for kind, name in trait_keys(r):
            own = math.log(mult[kind].get(name, 1.0))
            xs, ws = by[(kind, name)]
            xs.append(r['y'] - (lg - own))
            ws.append(own_wts.get((kind, name), wts)[i])
    return {k: math.exp(wmedian(xs, ws)) for k, (xs, ws) in by.items()}

def special_multiples(tier2, premium):
    """Tier-2 types (Godmode, Plague, the seeds, Lith0) are too few to fit. As in
    v1, the type sets the value and the parcel's other traits don't stack on it
    (an origin X-Seed is an X-Seed, not an origin x an X-Seed). So each type gets
    one floor multiple, read off its own sales: the recency-weighted median of
    price / floor index, bid side (a taken listing counted as bid x the ask
    premium). hedonicModel.js prices the type at that multiple, in place of v1's
    hand-set one; a type with no sale keeps v1's price."""
    by = defaultdict(list)
    for r in tier2:
        by[r['special']].append(r)
    out = {}
    for typ, rs in sorted(by.items()):
        rs.sort(key=lambda r: r['u'])
        xs = [r['y'] - (math.log(premium) if r['side'] == 'ASK' else 0.0) for r in rs]
        out[typ] = {'multiple': round(math.exp(wmedian(xs, recency([r['u'] for r in rs]))), 3),
                    'n': len(rs), 'n_ask': sum(r['side'] == 'ASK' for r in rs),
                    'last_sale': time.strftime('%Y-%m-%d', time.gmtime(rs[-1]['u']))}
    return out

def recency_weights(u, half_life=None):
    """The fit's sample weights: half-life decay from the newest sale,
    normalised to mean 1 so alpha means the same at any data size."""
    h = HALF_LIFE_D if half_life is None else half_life
    w = np.power(0.5, ((max(u) - np.asarray(u)) / 86400.0) / h)
    return w * (len(w) / w.sum())

def _fit_multipliers_core(recs, X, y, w, cols, counts, priors, all_priors, alpha,
                          prior_k=None, anchor_half_life=None, anchored=None):
    k = PRIOR_K if prior_k is None else prior_k
    anchored = SALES_ANCHORED if anchored is None else anchored

    def run_pass(X_in, ddtf_biome_map=None, ddtf_floor_one=False):
        mdl = Ridge(alpha=alpha, fit_intercept=True)
        mdl.fit(X_in, y, sample_weight=w)
        premium = ask_premium(mdl, cols)
        fitted = coeffs_to_multipliers(mdl, cols, all_priors, ddtf_biome_map, ddtf_floor_one)

        def shrink(anchors=None):
            m = copy.deepcopy(fitted)
            a = shrink_to_priors(m, counts, priors, k, anchors)
            m['zone'][REF_ZONE] = 1.0
            m['biome'][REF_BIOME] = 1.0
            # Set inside the loop, so the sales anchors read the other traits against
            # the premium the site will actually serve.
            for (kind, name), v in FIXED_PREMIUMS.items():
                m[kind][name] = v
                for entry in a:
                    if (entry['kind'], entry['name']) == (kind, name):
                        entry.update(prior=v, prior_source='fixed', blended=v)
            return m, a

        base, audit = shrink()
        if ANCHOR_SALES and k > 0 and anchored:
            # A few rounds, because rare traits co-occur (Mesa sits inside biome 39, a
            # Shahra parcel on biome 74): each pass prices the others at their current
            # values before reading a trait's own sales.
            for _ in range(ANCHOR_ROUNDS):
                anchors = sales_anchors(recs, base, premium, anchor_half_life)
                base, audit = shrink({key: v for key, v in anchors.items() if key in anchored})
        return mdl, premium, base, audit

    X_used = X
    mdl, premium, base, audit = run_pass(X)
    if DDTF_BIOME_INTERACTION and 'inter=ddtf_biome' in cols:
        bmap = {str(bk): float(bv) for bk, bv in base['biome'].items()}
        X2 = X.copy()
        j = cols.index('inter=ddtf_biome')
        for i, r in enumerate(recs):
            X2[i, j] = ddtf_biome_x(r, bmap, floor_one=True)
        X_used = X2
        mdl, premium, base, audit = run_pass(X2, ddtf_biome_map=bmap, ddtf_floor_one=True)
    return mdl, premium, base, audit, X_used

def fit_multipliers(recs, X, y, w, cols, counts, priors, all_priors, alpha,
                    prior_k=None, anchor_half_life=None, anchored=None):
    """The fit proper: weighted Ridge, then each trait's prior (v1's multiplier,
    or its own sales for the anchored ones), then FIXED_PREMIUMS — exactly the
    multipliers the site serves. When DDTF_BIOME_INTERACTION is active, pass 2
    re-runs the fit using pass 1's blended biome multipliers (floored at 1.0) so
    biomes v1 rated as floor still receive a Daydream discount. Shared with
    backtest_hedonic.py, so the backtest scores this and nothing else.
    Returns (ridge model, ask premium, multipliers, prior audit)."""
    mdl, premium, base, audit, _ = _fit_multipliers_core(
        recs, X, y, w, cols, counts, priors, all_priors, alpha,
        prior_k=prior_k, anchor_half_life=anchor_half_life, anchored=anchored)
    return mdl, premium, base, audit

def emit_side_dummy(result, recs, X, y, u, cols, counts, priors, all_priors, tier2=()):
    """Single fit, side as a feature. Emits the same two-sub-model schema the
    backend already reads, so hedonicModel.js needs no change: identical trait
    multipliers on both sides, baselines differing by exactly the fitted premium.

    The spread is deliberately one number rather than per-trait. Measured raw it
    is flat — +26.0% / +23.0% / +21.2% across L4-8 / L9-13 / L14-17, and +20.1% /
    +22.4% / +18.6% / +25.1% across zone-richness quartiles — so a per-trait
    spread would be fitting noise, and fitting that noise is what produced the
    inverted bands in the first place.
    """
    w = recency_weights(u)                         # mean(w)=1, so alpha is comparable
    order = np.argsort(u)
    if ALPHA == 'cv':
        scored = [(holdout_eval(X, y, w, a, order), a) for a in ALPHA_GRID]
        holdout_err, alpha = min(scored, key=lambda t: t[0])
    else:
        alpha = float(ALPHA)
        holdout_err = holdout_eval(X, y, w, alpha, order)

    mdl, premium, base, audit, X_fit = _fit_multipliers_core(recs, X, y, w, cols, counts, priors, all_priors, alpha)
    pred = mdl.predict(X_fit)
    ybar = np.average(y, weights=w)
    r2 = float(1 - np.sum(w * (y - pred) ** 2) / np.sum(w * (y - ybar) ** 2))

    if ANCHOR_SALES and PRIOR_K > 0:
        # What each trait's own sales say against the final model, applied or not,
        # so the traits still on v1 can be reviewed against their sales.
        implied = sales_anchors(recs, base, premium)
        for entry in audit:
            v = implied.get((entry['kind'], entry['name']))
            if v is not None:
                entry['sales_implied'] = round(v, 4)
    all_specials = special_multiples(tier2, premium)
    specials = {k: v for k, v in all_specials.items() if k in SALES_PRICED_SPECIALS}
    for typ, (side, mult) in FIXED_SPECIAL_MULTIPLES.items():
        if typ in specials:
            bid = mult / premium if side == 'ask' else mult
            specials[typ] = {**specials[typ], 'multiple': round(bid, 3), 'sales_say': specials[typ]['multiple'],
                             'source': f'fixed: {mult}x {side}'}

    # Per-side held-out error, so the report stays comparable with the two-fit run.
    n = len(y); k = int(n * 0.8); te = order[k:]
    side_err = {}
    for name, want in (('bid', 'BID'), ('ask', 'ASK')):
        m = [i for i in te if recs[i]['side'] == want]
        side_err[name] = float(np.median(np.abs(np.exp(mdl.predict(X_fit[m]) - y[m]) - 1.0))) if m else None

    print(f"=== single fit, settlement side as a feature ===")
    print(f"  alpha {alpha}  | weighted R^2 {r2:.3f}  | holdout median err {holdout_err:.1%}")
    print(f"  per-side holdout: bid {side_err['bid']:.1%}  ask {side_err['ask']:.1%}")
    print(f"  fitted ask premium: {premium:.4f}x  ({premium - 1:+.1%})")
    print(f"  baseline floor-multiple: bid {base['baseline_multiple']:.2f}x  "
          f"ask {base['baseline_multiple'] * premium:.2f}x")
    print(f"  fitted flags: " + ", ".join(f"{k} {v:.3f}x" for k, v in base['extra'].items()))
    moved = sorted((a for a in audit if a.get('prior_source') == 'sales'),
                   key=lambda a: -abs(math.log(a['prior'] / a['v1_prior'])))[:10]
    if moved:
        print(f"  largest moves off v1 (n = sales, w = weight left on the fit):")
        for a in moved:
            print(f"    {a['kind']:<6} {a['name']:<14} n={a['n']:<5} w={a['w']:<5} "
                  f"v1 {a['v1_prior']:>7.2f}x -> sales {a['prior']:>7.2f}x => {a['blended']:>7.2f}x")
    for typ, sp in specials.items():
        print(f"  Tier-2 {typ:<8} {sp['multiple']:6.2f}x the floor index, bid  ({sp['n']} sales, last {sp['last_sale']})")
    if 'ddtf_biome_beta' in base:
        print(f"  DDTF x ln(biome prior) beta {base['ddtf_biome_beta']:+.3f} "
              f"(biome 0 in Daydream/Terraform x{base['mode_biome']['DDTF'].get('0', 1):.3f})")

    result['meta']['alpha_selection'] = 'single fit, side as a feature'
    result['meta']['side_model'] = 'dummy'
    result['ask_premium'] = {'value': round(premium, 6),
                             'note': 'ask = bid x this. One fit, is-ask indicator; '
                                     'guarantees ask >= bid for every parcel.'}
    if specials:
        result['special_multiples'] = specials
    # Every Tier-2 type's sales, applied or not, for review.
    result['special_sales'] = all_specials
    shared = dict(alpha=alpha, holdout_median_pct_err=holdout_err,
                  weighted_r2=r2, n=len(y), prior_audit=audit)
    for label, bid_share, mult_base in (
            ('money_sword_off', 0.80, base['baseline_multiple']),
            ('money_sword_on', 0.20, base['baseline_multiple'] * premium)):
        mult = {**base, 'baseline_multiple': mult_base}
        result[label] = {'label': label, 'bid_share': bid_share,
                         'holdout_median_pct_err': side_err['bid' if bid_share > 0.5 else 'ask'],
                         **{k: v for k, v in shared.items() if k != 'holdout_median_pct_err'},
                         'multipliers': mult}


def main():
    mt, override_ids, flags = load_aux()
    recs, tier2, dropped = load_records(mt, override_ids, flags)
    # The interaction needs the v1 biome priors whatever PRIOR_K is.
    priors = json.load(open(PRIORS))
    # A/B mode: train on the oldest (1-frac); hold out the newest frac for ab_vs_v1.js.
    ab_frac = float(os.environ.get('AB_TEST_FRAC', 0))
    cutoff = None
    if ab_frac > 0:
        us = sorted(r['u'] for r in recs)
        cutoff = us[int(len(us) * (1 - ab_frac))]
        recs = [r for r in recs if r['u'] <= cutoff]
        print(f"A/B mode: train on sales <= {time.strftime('%Y-%m-%d', time.gmtime(cutoff))} "
              f"(cutoff {cutoff}); {len(recs)} train records (test = newest {ab_frac:.0%})")
    out_path = os.path.join(HERE, 'pricing-v2-coeffs-train.json') if cutoff else OUT
    n_rare_zones, n_rare_sales = pool_rare_zones(recs, MIN_ZONE_N)
    print(f"Pooled {n_rare_zones} thin zones (<{MIN_ZONE_N} sales, {n_rare_sales} sales) → 'ZONE_rare'")
    X, cols = build_design(recs, priors)
    y = np.array([r['y'] for r in recs])
    print(f"Sweep legs: {SWEEP_MODEL}")
    u = [r['u'] for r in recs]
    print(f"Records: {len(recs)} eligible structural sales "
          f"({sum(r['side']=='BID' for r in recs)} BID / {sum(r['side']=='ASK' for r in recs)} ASK; "
          f"{sum(r['sweep'] for r in recs)} of them sweep legs at their own price)")
    print(f"Dropped: {dict(dropped)}")
    print(f"Features: {len(cols)}  |  half-life {HALF_LIFE_D:.0f}d\n")

    # raw side gap (motivates the split): median multiple by side
    med_bid = np.median([r['mult'] for r in recs if r['side'] == 'BID'])
    med_ask = np.median([r['mult'] for r in recs if r['side'] == 'ASK'])
    print(f"Raw median floor-multiple — BID {med_bid:.2f}x  vs  ASK {med_ask:.2f}x "
          f"(ask premium {med_ask/med_bid-1:+.0%})\n")

    result = {'meta': {
        'built': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'target': 'ln(price_native / floor_at_sale)',
        'floor': 'endogenous p12 trailing index (build_floor_index.js)',
        'half_life_days': HALF_LIFE_D,
        'estimator': 'weighted Ridge (alpha by CV)' if ALPHA == 'cv' else f'weighted Ridge (alpha {ALPHA}, fixed)',
        'n_eligible': len(recs), 'features': len(cols),
        'train_cutoff_unix': cutoff,
        'reference_parcel': {'zone': REF_ZONE, 'biome': REF_BIOME, 'level': 'interior L4-17',
                             'chroma': 'Flow', 'mode': 'Terrain'},
        'prior_k': PRIOR_K,
        'priors': 'v1-priors.json (build_priors.js), except sales_anchored' if PRIOR_K > 0 else 'none (pure data fit)',
        'sales_anchored': sorted(f'{k} {n}' for k, n in SALES_ANCHORED) if ANCHOR_SALES else [],
        'sales_only': {f'{k} {n}': f'{h:g}d half-life' for (k, n), h in SALES_ONLY.items()} if ANCHOR_SALES else {},
        'specials_from_sales': sorted(SALES_PRICED_SPECIALS),
        'fixed_premiums': {f'{k} {n}': v for (k, n), v in FIXED_PREMIUMS.items()},
        'fixed_special_multiples': {t: {'side': sd, 'multiple': m} for t, (sd, m) in FIXED_SPECIAL_MULTIPLES.items()},
        'excluded_sales': len(EXCLUDED_SALES),
        'sweeps': (f'{SWEEP_MODEL}: multi-parcel legs at their own price (one seller repeating one price '
                   f'at >= {BUNDLE_MIN_FLOOR_MULTIPLE}x floor = a bundle order, never)') if INCLUDE_SWEEPS else 'excluded',
        'n_sweep_legs': sum(r['sweep'] for r in recs),
        'penthouse_spine': 'Spine adds nothing on level 20',
        'excluded': 'override specials (Godmode/Plague/seeds/Lith0), Plague chroma, bundles, wash, self-trades',
        'fitted_flags': EXTRA_FLAGS,
        'interactions': ['DDTF x ln(fitted biome)'] if DDTF_BIOME_INTERACTION else [],
        'mode': 'at the sale: Terrain until the parcel\'s first Daydreaming/Terraformed event (parcel_dreams, build_dream_history.js)'}}

    counts = trait_counts(recs)
    if PRIOR_K <= 0:
        priors_for_shrink = {}
    else:
        priors_for_shrink = priors

    if SIDE_MODEL == 'dummy':
        emit_side_dummy(result, recs, X, y, u, cols, counts, priors_for_shrink, priors, tier2)
        json.dump(result, open(out_path, 'w'), indent=1)
        print(f"\nWrote {out_path}")
        return

    sub_models = [('money_sword_off', 0.80), ('money_sword_on', 0.20)]
    # One alpha across sub-models unless explicitly disabled. Both baselines then
    # sit on the same penalty scale, which is what makes off and on comparable to
    # each other for a single parcel. NOTE: necessary but not sufficient — it
    # equalises the baselines and still leaves per-trait coefficients free to
    # cross, which is why SIDE_MODEL='dummy' is the default.
    shared_alpha = (select_shared_alpha(recs, X, y, u, [bs for _, bs in sub_models])
                    if os.environ.get('SHARED_ALPHA', '1') != '0' else None)
    result['meta']['alpha_selection'] = 'shared (worst-side holdout)' if shared_alpha is not None else 'per sub-model'

    for label, bid_share in sub_models:
        mdl, diag = fit_submodel(recs, X, y, u, label, bid_share, alpha=shared_alpha)
        mult = coeffs_to_multipliers(mdl, cols, priors)
        audit = shrink_to_priors(mult, counts, priors_for_shrink, PRIOR_K)
        # The reference levels carry no dummy, so state their 1.0 explicitly rather
        # than leaving consumers to infer it from a missing key.
        mult['zone'][REF_ZONE] = 1.0
        mult['biome'][REF_BIOME] = 1.0
        result[label] = {**diag, 'multipliers': mult, 'prior_audit': audit}
        print(f"=== {label}  (BID mass {bid_share:.0%}/ ASK {1-bid_share:.0%}) ===")
        print(f"  alpha {diag['alpha']}  | weighted R^2 {diag['weighted_r2']:.3f}"
              f"  | holdout median err {diag['holdout_median_pct_err']:.1%}")
        print(f"  baseline floor-multiple: {mult['baseline_multiple']:.2f}x")
        zr = sorted(mult['zone'].items(), key=lambda t: -t[1])
        print(f"  top zones:  " + ", ".join(f"{k} {v:.2f}x" for k, v in zr[:5]))
        print(f"  low zones:  " + ", ".join(f"{k} {v:.2f}x" for k, v in zr[-3:]))
        print(f"  chroma: " + ", ".join(f"{k} {v:.2f}x" for k, v in mult['chroma'].items())
              + "  (Flow=1.00 base)")
        print(f"  mode:   " + ", ".join(f"{k} {v:.2f}x" for k, v in mult['mode'].items())
              + "  (Terrain=1.00 base)")
        lv = mult['level']
        print(f"  level extremes: " + ", ".join(f"L{k} {lv[k]:.2f}x" for k in
              ['1', '2', '20', '19'] if k in lv))
        print(f"  badges: " + ", ".join(f"{k} {v:.2f}x" for k, v in mult['badge'].items()))
        if audit:
            # Where the prior did the most work. These are the coefficients the raw
            # fit got wrong for lack of data, so they are the ones worth eyeballing.
            moved = sorted(audit, key=lambda a: -abs(math.log(a['blended'] / a['fitted'])))[:6]
            print(f"  largest prior corrections (n = eligible sales, w = data weight):")
            for a in moved:
                print(f"    {a['kind']:<6} {a['name']:<14} n={a['n']:<5} w={a['w']:<5} "
                      f"fitted {a['fitted']:>7.2f}x -> prior {a['prior']:>7.2f}x "
                      f"=> {a['blended']:>7.2f}x")
        print()

    json.dump(result, open(out_path, 'w'), indent=2)
    print(f"Wrote {out_path}")

if __name__ == '__main__':
    main()
