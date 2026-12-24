#!/usr/bin/env node
'use strict';

// Export every sale in the local sales DB to the backend, so the site's sales
// page can show (and filter) the whole market history rather than the ~50 most
// recent events the live OpenSea feed carries.
//
//   node export_sales_history.js     # -> backend/src/sales-history.json
//                                    #    backend/src/floor-index.json
//
// Run nightly by ops/daily-refit.sh after catchup and build_floor_index, and
// committed with the other artifacts; the backend loads both at boot and merges
// in live sales newer than the export.
//
// WHAT IS EXPORTED
// Every ETH / WETH / Blur Pool sale except self-trades (a router's internal leg,
// never a sale — see lib/db.js). USDC sales (4, all 2022) are left out: the site
// prices everything in ETH.
//
// FORMAT
// Compact and append-friendly: one sale per line, oldest first, wallet addresses
// held once in a table in first-seen order. New sales only append lines, so the
// nightly commit is a small diff rather than a rewritten 3MB file.
//
// `kind` separates the three things OpenSea reports as a multi-parcel sale:
//   single  one parcel in the transaction
//   sweep   several parcels, each its own order at its own price (a real price)
//   bundle  one order for several parcels: every leg the same price, one seller,
//           one buyer, and a price of at least 1.5x the day's floor (a sweep of
//           floor parcels from one seller also shares a price, but at about 1x
//           the floor). The per-leg price is not what that parcel sold for: the
//           row's last column, `total`, is what the buyer paid for the whole
//           order, read from the chain by build_order_totals.js (OpenSea repeats
//           the total on every leg for some orders and splits it evenly for
//           others; order-totals.json says which). salesHistory.js splits the
//           total between the parcels by our estimate of each (2026-12-09).
//
// Since 2026-08-11 each sale is the one chain_sales.js read from the chain by the
// sales bot's rules: the gross price, what one order sold together (no guessing from
// the price), and the parcels a buyer gave on top of the cash, which OpenSea does not
// report as a sale at all. `deal` holds what the other columns cannot say:
//   side       'ask' | 'bid', only where the currency does not give it (a listing
//              priced in WETH)
//   paid       parcels the buyer gave as well, [ids]
//   paidOther  how many NFTs of other collections the buyer gave
//   others     how many NFTs of other collections were sold in the same order
//   order      which order of the transaction a bundle belongs to
// `chain.block` is the last block read: the server follows the chain from there.

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const OUT_DIR = path.join(__dirname, '..', 'backend', 'src');
const SALES_OUT = path.join(OUT_DIR, 'sales-history.json');
const FLOOR_OUT = path.join(OUT_DIR, 'floor-index.json');

const CURRENCY = {
  '0x0000000000000000000000000000000000000000': 0, // ETH, a taken listing
  '': 0,
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 1, // WETH, an accepted offer
  '0x0000000000a39bb272e79075ade125fd351887ac': 2, // Blur Pool ETH, an accepted offer
};
const CURRENCIES = ['ETH', 'WETH', 'BETH'];
const KINDS = ['single', 'sweep', 'bundle'];
const BUNDLE_MIN_FLOOR_MULTIPLE = 1.5;
// What each bundle order's legs mean (build_order_totals.js). An order not read
// yet: OpenSea's Wyvern era (to mid-2022) repeated totals, Seaport splits.
const ORDER_TOTALS = (() => { try { return require('./order-totals.json'); } catch { return {}; } })();
const conventionOf = (tx, date) => ORDER_TOTALS[tx]?.convention || (date < '2022-07-01' ? 'total' : 'item');

const BLUR_POOL = '0x0000000000a39bb272e79075ade125fd351887ac';

/** chain_sales.js's sales, keyed "tx:tokenId", and the last block it read. */
function readChain(db) {
  try {
    return {
      onChain: new Map(db.prepare("SELECT * FROM chain_sales WHERE currency <> '' AND price > 0").all().map((c) => [`${c.tx_hash}:${c.token_id}`, c])),
      chainBlock: db.prepare("SELECT last_block FROM chain_scan_state WHERE name = 'sales'").get()?.last_block ?? null,
    };
  } catch { return { onChain: new Map(), chainBlock: null }; }   // never run on this DB
}

/** The row of a sale read from the chain: kind, legs, price per leg, total and deal. */
function chainShape(c, currency, txLegs) {
  const ids = JSON.parse(c.bundle_ids);
  const paid = JSON.parse(c.paid_ids);
  const together = ids.length + c.bundle_other;
  const deal = {};
  if (c.side !== (currency === 0 ? 'ask' : 'bid')) deal.side = c.side;
  if (paid.length) deal.paid = paid;
  if (c.paid_other) deal.paidOther = c.paid_other;
  if (c.bundle_other) deal.others = c.bundle_other;
  if (together > 1) deal.order = c.log_index;
  return {
    kind: together > 1 ? 2 : txLegs > 1 ? 1 : 0,
    legs: together > 1 ? together : txLegs,
    price: c.price / together,
    total: together > 1 ? c.price : null,
    deal: Object.keys(deal).length ? deal : null,
  };
}

function main() {
  const db = new Database(DB_PATH, { readonly: true });
  const floorIndex = new Map(
    db.prepare('SELECT day, floor_eth FROM floor_index_daily ORDER BY day').all()
      .map((r) => [r.day, r.floor_eth]),
  );
  const rows = db.prepare(`
    SELECT tx_hash, token_id, event_unix, event_ts, price_native,
           lower(COALESCE(payment_token, '')) AS token,
           lower(buyer) AS buyer, lower(seller) AS seller
    FROM sales
    WHERE lower(buyer) <> lower(seller)
      AND is_wash = 0
      AND price_native > 0
    ORDER BY event_unix, tx_hash, token_id
  `).all().filter((r) => r.token in CURRENCY).map((r) => ({ ...r, tx_hash: r.tx_hash.toLowerCase() }));
  const { onChain, chainBlock } = readChain(db);
  db.close();
  // Fills that were not sales (backend/src/not-sales.json) are not exported: they
  // stay off /sales, out of volume and out of the open-data release.
  const notSales = new Set(require('../backend/src/not-sales.json').sales.map((s) => `${s.tx.toLowerCase()}:${s.tokenId}`));
  for (const key of notSales) onChain.delete(key);
  for (let i = rows.length - 1; i >= 0; i--) if (notSales.has(`${rows[i].tx_hash}:${rows[i].token_id}`)) rows.splice(i, 1);
  for (const r of rows) {
    const c = onChain.get(`${r.tx_hash}:${r.token_id}`);
    if (!c) continue;
    onChain.delete(`${r.tx_hash}:${r.token_id}`);
    Object.assign(r, { chain: c, buyer: c.buyer || r.buyer, seller: c.seller || r.seller });
  }
  // What is left, OpenSea does not call a sale: part of the price was parcels.
  for (const c of onChain.values()) {
    rows.push({
      tx_hash: c.tx_hash, token_id: c.token_id, event_unix: c.unix, event_ts: new Date(c.unix * 1000).toISOString(),
      token: c.market === 'blur' && c.side === 'bid' ? BLUR_POOL : c.payment_token, buyer: c.buyer, seller: c.seller, chain: c,
    });
  }
  rows.sort((a, b) => a.event_unix - b.event_unix || (a.tx_hash < b.tx_hash ? -1 : a.tx_hash > b.tx_hash ? 1 : a.token_id - b.token_id));

  // Per-transaction shape, to tell a bundle order from a sweep.
  const byTx = new Map();
  for (const r of rows) {
    const t = byTx.get(r.tx_hash) || { tokens: new Set(), prices: new Set(), buyers: new Set(), sellers: new Set() };
    t.tokens.add(r.token_id); t.prices.add(r.price_native);
    t.buyers.add(r.buyer); t.sellers.add(r.seller);
    byTx.set(r.tx_hash, t);
  }

  const addrIndex = new Map();
  const addresses = [];
  const addr = (a) => {
    if (!addrIndex.has(a)) { addrIndex.set(a, addresses.length); addresses.push(a); }
    return addrIndex.get(a);
  };

  const counts = { single: 0, sweep: 0, bundle: 0 };
  const lines = rows.map((r) => {
    const t = byTx.get(r.tx_hash);
    const legs = t.tokens.size;
    const shape = r.chain ? chainShape(r.chain, CURRENCY[r.token], legs) : null;
    let kind = shape?.kind ?? 0;
    if (!shape && legs > 1) {
      const floor = floorIndex.get(r.event_ts.slice(0, 10));
      const oneOrder = t.prices.size === 1 && t.buyers.size === 1 && t.sellers.size === 1;
      kind = oneOrder && floor > 0 && r.price_native >= BUNDLE_MIN_FLOOR_MULTIPLE * floor ? 2 : 1;
    }
    counts[KINDS[kind]]++;
    const row = [
      r.event_unix, r.token_id, Number((shape?.price ?? r.price_native).toFixed(8)), CURRENCY[r.token],
      shape?.legs ?? legs, kind, addr(r.buyer), addr(r.seller), r.tx_hash,
    ];
    if (shape) {
      if (shape.total != null || shape.deal) row.push(shape.total == null ? null : Number(shape.total.toFixed(8)));
      if (shape.deal) row.push(shape.deal);
    } else if (kind === 2) {
      const total = conventionOf(r.tx_hash, r.event_ts.slice(0, 10)) === 'total' ? r.price_native : r.price_native * legs;
      row.push(Number(total.toFixed(8)));
    }
    return JSON.stringify(row);
  });

  const header = {
    version: 1,
    exportedAt: new Date().toISOString(),
    source: 'sales database/terraforms_sales.db via export_sales_history.js',
    columns: ['unix', 'tokenId', 'price', 'currency', 'legs', 'kind', 'buyer', 'seller', 'tx', 'total', 'deal'],
    chain: { block: chainBlock },
    currencies: CURRENCIES,
    kinds: KINDS,
  };
  const out = [
    '{',
    ...Object.entries(header).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)},`),
    '"addresses":[',
    addresses.map((a) => JSON.stringify(a)).join(',\n'),
    '],',
    '"rows":[',
    lines.join(',\n'),
    ']}',
    '',
  ].join('\n');
  JSON.parse(out); // never write a file the backend cannot load
  fs.writeFileSync(SALES_OUT, out);

  const days = [...floorIndex.entries()];
  const floorOut = [
    '{',
    `"version":1,`,
    `"method":${JSON.stringify('12th percentile of clean single-parcel sales over a trailing 14+ day window (build_floor_index.js) — the floor the model was fitted against')},`,
    '"days":{',
    days.map(([d, f]) => `${JSON.stringify(d)}:${Number(f.toFixed(6))}`).join(',\n'),
    '}}',
    '',
  ].join('\n');
  JSON.parse(floorOut);
  fs.writeFileSync(FLOOR_OUT, floorOut);

  const kb = (p) => Math.round(fs.statSync(p).size / 1024);
  console.log(`sales-history.json: ${lines.length} sales (${counts.single} single, ${counts.sweep} sweep legs, `
    + `${counts.bundle} bundle legs), ${addresses.length} wallets, ${kb(SALES_OUT)}KB`);
  console.log(`floor-index.json: ${days.length} days, ${kb(FLOOR_OUT)}KB`);
}

main();
