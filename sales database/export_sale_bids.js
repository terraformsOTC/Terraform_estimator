// export_sale_bids.js — for every sale since the bid record began, the best WETH
// offer standing on that parcel when it sold (an offer on the parcel itself, or a
// trait offer covering it), so /sales grades each sale against the figure the
// value rule gives: max(model, highest bid) (the maintainer, 2026-12-08: "yes feed it the
// intel history").
//
// The record is the bidding bot's intel collector on this machine
// (~/ops/bidding/intel/intel.db, every OpenSea offer each minute since
// 2026-10-28, with each offer's status changes). Collection-wide offers are not
// here: floor-history.json already carries those.
//
// An offer counts at a sale's moment when:
//   - it is in WETH, signed before the sale and not expired;
//   - it was on the book: from up to 10 minutes before the collector first saw it
//     (never before it was signed) until its status left 'active' (cancelled,
//     filled, invalidated: a status the collector logs within a minute);
//   - its last logged status at that moment is active and fillable (an offer
//     whose bidder ran out of WETH is 'invalidated' until topped up);
//   - its maker is not the seller (an owner's own offer is no price for the sale).
// A fill shows up as 'filled' seconds after the sale it made, so the bid that a
// sale accepted counts as standing at that sale.
//
// Writes backend/src/sale-bids.json: { since, builtThrough, bids: { "tx:tokenId":
// [price, 'item'|'trait', maker] } }, only sales that had such a bid. Run nightly by
// ops/daily-refit.sh; without the intel database it writes nothing and exits 0.
//
//   node export_sale_bids.js [--dry-run]

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { snapshotTraits } = require('../backend/src/snapshotTraits');

const SALES_DB = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const INTEL_DB = process.env.INTEL_DB || path.join(os.homedir(), 'ops', 'bidding', 'intel', 'intel.db');
const OUT = path.join(__dirname, '..', 'backend', 'src', 'sale-bids.json');
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const PRE_SIGHT_S = 600;
const dryRun = process.argv.includes('--dry-run');

if (!fs.existsSync(INTEL_DB)) {
  console.log(`[sale-bids] no intel database at ${INTEL_DB} — nothing written`);
  process.exit(0);
}

const traits = new Map(require('../backend/src/minted-traits.json').map((r) => [r.tokenId, { ...snapshotTraits(r), antennaOn: r.antennaOn }]));

// Trait offer criteria -> the parcels they cover, on today's traits.
const FIELD = {
  Zone: (t) => t.zone,
  Biome: (t) => String(t.biome),
  Level: (t) => String(t.level),
  Chroma: (t) => t.chroma,
  Mode: (t) => t.mode,
  Antenna: (t) => (t.antennaOn ? 'On' : 'Off'),
};
const coverCache = new Map();
function covered(criteria) {
  if (coverCache.has(criteria)) return coverCache.get(criteria);
  let set = null;
  try {
    const kvs = JSON.parse(criteria);
    if (Array.isArray(kvs) && kvs.length && kvs.every((kv) => FIELD[kv.key])) {
      set = new Set();
      for (const [id, t] of traits) if (kvs.every((kv) => FIELD[kv.key](t) === String(kv.value))) set.add(id);
    }
  } catch { set = null; }
  coverCache.set(criteria, set);
  return set;
}

const intel = new Database(INTEL_DB, { readonly: true, fileMustExist: true });
const since = intel.prepare('SELECT MIN(at) AS at FROM runs').get().at;

const salesDb = new Database(SALES_DB, { readonly: true });
const sales = salesDb.prepare(`
  SELECT lower(tx_hash) AS tx, token_id, event_unix AS ts, lower(seller) AS seller
  FROM sales WHERE event_unix >= ? AND lower(buyer) <> lower(seller)
  ORDER BY event_unix
`).all(since);
salesDb.close();
const times = sales.map((s) => s.ts);
const firstAtOrAfter = (t) => { let lo = 0, hi = times.length; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; } return lo; };

// Every offer whose time on the book covers a sale of a parcel it bids on.
const candidates = sales.map(() => []);
const offers = intel.prepare(`
  SELECT order_id, maker, scope, token_id, criteria, price_wei, quantity, valid_from, valid_until,
         first_seen, status, status_at
  FROM offers WHERE scope IN ('token', 'attribute') AND lower(currency) = ?
`);
let read = 0;
for (const o of offers.iterate(WETH)) {
  read += 1;
  const start = Math.max(o.valid_from ?? 0, o.first_seen - PRE_SIGHT_S);
  const end = Math.min(o.valid_until ?? Infinity, o.status === 'active' ? Infinity : o.status_at);
  if (!(end > start)) continue;
  let tokens = null;
  if (o.scope === 'token') tokens = new Set([Number(o.token_id)]);
  else tokens = covered(o.criteria);
  if (!tokens || !tokens.size) continue;
  const qty = Math.max(1, Number(o.quantity) || 1);
  const price = Number(BigInt(o.price_wei) / BigInt(qty)) / 1e18;
  const maker = String(o.maker).toLowerCase();
  for (let i = firstAtOrAfter(start); i < sales.length && times[i] < end; i++) {
    const s = sales[i];
    if (!tokens.has(Number(s.token_id)) || s.seller === maker) continue;
    candidates[i].push({ id: o.order_id, price, maker, scope: o.scope === 'token' ? 'item' : 'trait' });
  }
}
console.log(`[sale-bids] ${sales.length} sales since ${new Date(since * 1000).toISOString()}, ${read} offers read`);

// The best candidate whose logged status at the sale is active and fillable.
const statusAt = intel.prepare(`
  SELECT status, fillability FROM status_log WHERE order_id = ? AND at <= ? ORDER BY at DESC LIMIT 1
`);
const bids = {};
for (let i = 0; i < sales.length; i++) {
  const list = candidates[i].sort((a, b) => b.price - a.price);
  for (const c of list) {
    const st = statusAt.get(c.id, sales[i].ts);
    // Nothing logged yet: posted in the minutes before the collector saw it.
    if (st && !(st.status === 'active' && (st.fillability == null || st.fillability === 'fillable'))) continue;
    bids[`${sales[i].tx}:${sales[i].token_id}`] = [Math.round(c.price * 1e6) / 1e6, c.scope, c.maker.slice(0, 10)];
    break;
  }
}
intel.close();

const out = {
  rule: 'Best WETH offer on the parcel (item or trait) standing when it sold, seller\'s own excluded; from the intel collector. See "sales database/export_sale_bids.js".',
  since,
  builtThrough: times.length ? times[times.length - 1] : since,
  bids,
};
console.log(`[sale-bids] ${Object.keys(bids).length} sales had a bid on the parcel`);
if (dryRun) console.log('[sale-bids] --dry-run: nothing written');
else { fs.writeFileSync(OUT, JSON.stringify(out) + '\n'); console.log(`[sale-bids] wrote ${path.relative(process.cwd(), OUT)}`); }
