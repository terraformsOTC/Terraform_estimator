// build_order_totals.js — what a buyer actually paid for a multi-parcel order.
//
// A bundle on /sales is one order for several parcels: one seller, one buyer, one
// transaction, every leg reported at the same price, at least 1.5x the day's floor
// (export_sales_history.js). OpenSea reports such an order two ways, and only the
// chain says which:
//   total  every leg carries the ORDER TOTAL (the old Wyvern exchange's bundles,
//          2021-22; a few Seaport bundle offers since);
//   item   every leg carries ITS OWN share, the order total being the sum (most
//          Seaport-era orders: #4075 + #6268 on 2026-12-08 show 0.65 each and the
//          buyer paid 1.30 WETH).
// Checked 2026-12-09 on a sample of 40 such orders: 25 item, 5 total, the rest
// undecidable from the transaction alone. Until then every bundle was read as
// "total", so a Seaport basket showed half (or less) of what it fetched.
//
// How a transaction is read:
//   WETH / Blur Pool: the token moved out of the buyer's wallet in the transaction;
//   ETH: the transaction's value, when the buyer sent it.
// That amount is compared with the leg price (total) and with the sum of the
// buyer's legs in the transaction (item); within 15% decides it. Otherwise the
// exchange decides: OpenSea's Wyvern contracts reported totals, Seaport per item.
//
// Writes order-totals.json beside it: { "<tx>": { convention, how, paid } }.
// Incremental: only orders not yet in the file are read. Run nightly by
// ops/daily-refit.sh before export_sales_history.js.
//
//   node build_order_totals.js [--dry-run]

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const OUT = path.join(__dirname, 'order-totals.json');
const RPC = process.env.ORDER_TOTALS_RPC || 'https://ethereum.publicnode.com';
const BUNDLE_MIN_FLOOR_MULTIPLE = 1.5;
const TOLERANCE = 0.15;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TOKENS = new Set([
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', // WETH
  '0x0000000000a39bb272e79075ade125fd351887ac', // Blur Pool
]);
const WYVERN = new Set([
  '0x7be8076f4ea4a4ad08075c2508e481d6c946d12b', // OpenSea Wyvern v1
  '0x7f268357a8c2552623316e2562d90e642bb538e5', // OpenSea Wyvern v2
]);
const dryRun = process.argv.includes('--dry-run');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
      const j = await res.json();
      if (j.result) return j.result;
    } catch { /* retry */ }
    await sleep(800 * (i + 1));
  }
  return null;
}

/** total | item | null, from what left the buyer's wallet. Pure, for tests. */
function judge({ paid, legPrice, legs, buyerLegsSum }) {
  if (!(paid > 0)) return null;
  const near = (x) => x > 0 && Math.abs(paid / x - 1) <= TOLERANCE;
  if (near(legPrice * legs) || near(buyerLegsSum)) return 'item';
  if (near(legPrice)) return 'total';
  return null;
}

async function readOrder(o) {
  const [tx, receipt] = await Promise.all([rpc('eth_getTransactionByHash', [o.tx]), rpc('eth_getTransactionReceipt', [o.tx])]);
  if (!tx || !receipt) return null;
  const buyer = o.buyer;
  let paid = 0;
  let how = null;
  if (o.token && TOKENS.has(o.token)) {
    for (const l of receipt.logs) {
      if (!TOKENS.has(l.address.toLowerCase()) || l.topics[0] !== TRANSFER || l.topics.length < 3) continue;
      if (`0x${l.topics[1].slice(26)}`.toLowerCase() === buyer) paid += Number(BigInt(l.data)) / 1e18;
    }
    how = 'token';
  } else if (String(tx.from).toLowerCase() === buyer) {
    paid = Number(BigInt(tx.value)) / 1e18;
    how = 'eth-value';
  }
  const convention = judge({ paid, legPrice: o.price, legs: o.legs, buyerLegsSum: o.buyerLegsSum });
  if (convention) return { convention, how, paid: Math.round(paid * 1e6) / 1e6 };
  const to = String(tx.to || '').toLowerCase();
  return { convention: WYVERN.has(to) ? 'total' : 'item', how: WYVERN.has(to) ? 'wyvern' : 'seaport-default', paid: paid > 0 ? Math.round(paid * 1e6) / 1e6 : null };
}

async function main() {
  const db = new Database(DB_PATH, { readonly: true });
  const floor = new Map(db.prepare('SELECT day, floor_eth FROM floor_index_daily').all().map((r) => [r.day, r.floor_eth]));
  const rows = db.prepare(`
    SELECT lower(tx_hash) AS tx, token_id, event_ts, price_native AS price, lower(buyer) AS buyer, lower(seller) AS seller,
           lower(COALESCE(payment_token, '')) AS token
    FROM sales WHERE lower(buyer) <> lower(seller) AND is_wash = 0 AND price_native > 0
  `).all();
  db.close();

  const byTx = new Map();
  for (const r of rows) {
    const t = byTx.get(r.tx) || { rows: [] };
    t.rows.push(r);
    byTx.set(r.tx, t);
  }
  const cache = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
  const todo = [];
  for (const [tx, t] of byTx) {
    const tokens = new Set(t.rows.map((r) => r.token_id));
    if (tokens.size < 2 || cache[tx]) continue;
    const prices = new Set(t.rows.map((r) => r.price));
    const buyers = new Set(t.rows.map((r) => r.buyer));
    const sellers = new Set(t.rows.map((r) => r.seller));
    const r0 = t.rows[0];
    const f = floor.get(r0.event_ts.slice(0, 10));
    if (prices.size !== 1 || buyers.size !== 1 || sellers.size !== 1 || !(f > 0) || r0.price < BUNDLE_MIN_FLOOR_MULTIPLE * f) continue;
    const buyerLegsSum = t.rows.filter((r) => r.buyer === r0.buyer).reduce((s, r) => s + r.price, 0);
    todo.push({ tx, buyer: r0.buyer, price: r0.price, legs: tokens.size, buyerLegsSum, token: r0.token, date: r0.event_ts.slice(0, 10) });
  }
  console.log(`[order-totals] ${Object.keys(cache).length} known, ${todo.length} to read`);
  let failed = 0;
  for (const o of todo) {
    const res = await readOrder(o);
    if (!res) { failed += 1; continue; }
    cache[o.tx] = res;
    if (o.date >= '2025-01-01') console.log(`[order-totals] ${o.date} ${o.legs} legs at ${o.price}: ${res.convention} (${res.how}, paid ${res.paid})`);
    await sleep(250);
  }
  const counts = Object.values(cache).reduce((c, v) => { c[`${v.convention}/${v.how}`] = (c[`${v.convention}/${v.how}`] || 0) + 1; return c; }, {});
  console.log('[order-totals]', counts, failed ? `${failed} unread (retried next run)` : '');
  if (dryRun) { console.log('[order-totals] --dry-run: nothing written'); return; }
  const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(OUT, JSON.stringify(sorted, null, 1) + '\n');
}

if (require.main === module) main().catch((e) => { console.error('[order-totals] FAILED', e.message); process.exit(1); });
module.exports = { judge };
