#!/usr/bin/env node
'use strict';

// chain_sales.js — the sales the chain shows, beside the ones OpenSea reports.
//
// 2026-12-16: the site's sales feed and the sales bot must hold the same sales and say
// the same about them. Both now read a sale by the same rules (backend/src/
// chainSales.js). This is the nightly half: it reads every parcel Transfer since the
// last run, decodes each transaction and keeps the sales in `chain_sales`.
//
//   - A sale OpenSea missed is added to `sales` (source 'chain'), unless part of the
//     price was parcels: the model reads `sales`, and the cash alone is not what such
//     a parcel fetched. Those stay in chain_sales only.
//   - export_sales_history.js puts both on the site, in the bot's terms.
//
//   node chain_sales.js                 # since the last run (first run: FIRST_BLOCK)
//   node chain_sales.js --tx 0x..,0x..  # these transactions too, whatever their age
//   node chain_sales.js --check         # compare with the bot's own record, read nothing
//
// FIRST_BLOCK is the first sale the bot posted (2026-08-11). Every older transaction
// in which parcels moved both ways was read once on 2026-12-16: ten of them were cash
// plus parcels and were added with --tx.

const os = require('os');
const path = require('path');
const { salesInReceipt, TRANSFER_TOPIC } = require('../backend/src/chainSales');

const DB_PATH = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const BOT_DB = process.env.BOT_DB || path.join(os.homedir(), 'HypercastleBot', 'hypercastle-bot', 'data', 'bot.sqlite.db');
const FIRST_BLOCK = Number(process.env.CHAIN_SALES_FIRST_BLOCK) || 25_729_100;
const WASH_THRESHOLD_ETH = 150;   // lib/db.js
const BLUR_POOL = '0x0000000000a39bb272e79075ade125fd351887ac';
const RECEIPTS_PER_CALL = 20;
const OVERLAP = 7_200;            // re-read the last day, so a log an RPC left out is found the next night

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS chain_sales (
    tx_hash       TEXT    NOT NULL,
    token_id      INTEGER NOT NULL,
    log_index     INTEGER NOT NULL,   -- the order's event
    block         INTEGER NOT NULL,
    unix          INTEGER NOT NULL,
    price         REAL    NOT NULL,   -- what the whole order cost, in cash
    currency      TEXT    NOT NULL,   -- ETH | WETH, as the bot says it
    payment_token TEXT    NOT NULL,
    side          TEXT    NOT NULL,   -- ask: a listing was taken | bid: an offer was
    market        TEXT    NOT NULL,   -- seaport | blur
    bundle_ids    TEXT    NOT NULL,   -- JSON: every parcel the order sold
    bundle_other  INTEGER NOT NULL,   -- other collections' NFTs sold with them
    paid_ids      TEXT    NOT NULL,   -- JSON: parcels the buyer gave as well
    paid_other    INTEGER NOT NULL,   -- other collections' NFTs the buyer gave
    buyer         TEXT,
    seller        TEXT,
    PRIMARY KEY (tx_hash, token_id)
  );
  CREATE TABLE IF NOT EXISTS chain_scan_state (name TEXT PRIMARY KEY, last_block INTEGER NOT NULL, updated_at TEXT);
`;

/** A `sales` row for a sale OpenSea did not report. Null when cash was not the whole price. */
function toSalesRow(s) {
  if (s.paidTokenIds.length || s.paidOtherNfts || s.bundleOtherNfts || !s.currency) return null;
  const price = s.price / s.bundleTokenIds.length;   // each leg its share, as OpenSea gives Seaport orders
  return {
    tx_hash: s.txHash, token_id: s.tokenId, payment_symbol: s.currency, payment_decimals: 18,
    // a Blur bid is paid from Blur Pool, which is how views.sql knows it was a bid
    payment_token: s.market === 'blur' && s.side === 'bid' ? BLUR_POOL : s.paymentToken,
    price_raw: (BigInt(s.priceWei) / BigInt(s.bundleTokenIds.length)).toString(), price_native: price,
    buyer: s.buyer, seller: s.seller, event_ts: new Date(s.unix * 1000).toISOString(), event_unix: s.unix,
    is_wash: price >= WASH_THRESHOLD_ETH ? 1 : 0, inserted_at: new Date().toISOString(),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Some backends answer null for a receipt others have: ask each in turn.
async function oneReceipt(tx) {
  const { RPCS, rpcOnce } = require('./build_dream_history');
  for (let i = 0; i < RPCS.length * 4; i++) {
    try {
      const { result } = await rpcOnce(RPCS[i % RPCS.length], { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [tx] });
      if (result) return result;
    } catch { /* the next one */ }
    await sleep(500 * (1 + Math.floor(i / RPCS.length)));
  }
  throw new Error(`no RPC has the receipt of ${tx}`);
}

async function readSales(txs) {
  const { rpc, timestamps, PACE_MS } = require('./build_dream_history');
  const found = [];
  for (let i = 0; i < txs.length; i += RECEIPTS_PER_CALL) {
    const chunk = txs.slice(i, i + RECEIPTS_PER_CALL);
    const res = await rpc(chunk.map((tx, id) => ({ jsonrpc: '2.0', id, method: 'eth_getTransactionReceipt', params: [tx] })));
    const receipts = new Map((Array.isArray(res) ? res : []).map((r) => [r.id, r.result]));
    for (let id = 0; id < chunk.length; id++) {
      const receipt = receipts.get(id) || await oneReceipt(chunk[id]);
      for (const s of salesInReceipt(receipt)) {
        if (s.seller !== s.buyer) found.push({ ...s, block: Number(receipt.blockNumber) });
      }
    }
    await sleep(PACE_MS);
  }
  const ts = await timestamps([...new Set(found.map((s) => s.block))]);
  for (const s of found) s.unix = ts.get(s.block);
  return found;
}

/** Store the sales, add what OpenSea missed. Returns the ones it added to `sales`. */
function store(db, sales) {
  const put = db.prepare(`INSERT OR REPLACE INTO chain_sales VALUES
    (@txHash, @tokenId, @logIndex, @block, @unix, @price, @currency, @paymentToken, @side, @market, @bundleIds, @bundleOtherNfts, @paidIds, @paidOtherNfts, @buyer, @seller)`);
  const add = db.prepare(`INSERT OR IGNORE INTO sales
    (tx_hash, token_id, marketplace, payment_symbol, payment_decimals, payment_token, price_raw, price_native, buyer, seller, event_ts, event_unix, is_bundle, is_wash, source, inserted_at)
    VALUES (@tx_hash, @token_id, 'opensea', @payment_symbol, @payment_decimals, @payment_token, @price_raw, @price_native, @buyer, @seller, @event_ts, @event_unix, 0, @is_wash, 'chain', @inserted_at)`);
  const added = [];
  for (const s of sales) {
    const { parties: _p, priceWei: _w, bundleTokenIds, paidTokenIds, ...row } = s;
    put.run({ ...row, bundleIds: JSON.stringify(bundleTokenIds), paidIds: JSON.stringify(paidTokenIds) });
    const sale = toSalesRow(s);
    if (sale && add.run(sale).changes) added.push(s);
  }
  if (added.length) {
    db.prepare(`UPDATE sales SET is_bundle = 1 WHERE tx_hash IN
      (SELECT tx_hash FROM sales GROUP BY tx_hash HAVING COUNT(DISTINCT token_id) > 1)`).run();
  }
  return added;
}

/** Every sale the bot recorded against ours: parcel, price, currency, side, bundle, parcels given. */
function check(db) {
  const fs = require('fs');
  const Database = require('better-sqlite3');
  if (!fs.existsSync(BOT_DB)) { console.log('[chain-sales] no bot record on this machine: not compared'); return 0; }
  const bot = new Database(BOT_DB, { readonly: true });
  const ids = bot.prepare('SELECT sale_id FROM sale_dedupe').all().map((r) => r.sale_id.split(':'));
  const payloads = bot.prepare('SELECT payload FROM sales').all().map((r) => JSON.parse(r.payload));
  bot.close();
  const ours = new Map(db.prepare('SELECT * FROM chain_sales').all().map((r) => [`${r.tx_hash}:${r.token_id}`, r]));
  const scanned = db.prepare("SELECT last_block FROM chain_scan_state WHERE name = 'sales'").get()?.last_block ?? 0;
  const problems = [];

  const theirs = new Set(ids.map(([tx, , token]) => `${tx}:${token}`));
  const newer = new Set(payloads.filter((s) => s.payload.blockNumber > scanned).map((s) => `${s.payload.txHash}:${s.tokenId}`));
  for (const key of theirs) if (!ours.has(key) && !newer.has(key)) problems.push(`only the bot has ${key}`);
  const firstBot = payloads.length ? Math.min(...payloads.map((s) => s.payload.blockNumber)) : Infinity;
  for (const [key, r] of ours) if (r.block >= firstBot && !theirs.has(key)) problems.push(`only the site has ${key}`);
  let compared = 0;
  for (const s of payloads) {
    const p = s.payload;
    const r = ours.get(`${p.txHash}:${s.tokenId}`);
    if (!r) continue;
    compared += 1;
    const bot_ = [s.price.amount, s.price.symbol, s.orderSide, JSON.stringify((p.bundleTokenIds || [s.tokenId]).map(Number)), p.bundleOtherNfts ?? 0, JSON.stringify((p.paidTokenIds || []).map(Number)), p.paidOtherNfts ?? 0].join(' ');
    const site = [r.price, r.currency, r.side, r.bundle_ids, r.bundle_other, r.paid_ids, r.paid_other].join(' ');
    if (bot_ !== site) problems.push(`#${s.tokenId} ${p.txHash.slice(0, 10)}: bot "${bot_}", site "${site}"`);
  }
  for (const p of problems.slice(0, 20)) console.log(`[chain-sales] MISMATCH ${p}`);
  console.log(`[chain-sales] against the bot: ${theirs.size} sales, ${compared} compared term by term, ${problems.length} mismatches`);
  return problems.length;
}

async function main() {
  const Database = require('better-sqlite3');
  const db = new Database(DB_PATH);
  db.exec(SCHEMA);
  if (process.argv.includes('--check')) { process.exitCode = check(db) ? 1 : 0; return; }

  const { call, scan, CONFIRMATIONS } = require('./build_dream_history');
  const state = db.prepare("SELECT last_block FROM chain_scan_state WHERE name = 'sales'").get();
  const from = state ? Math.max(FIRST_BLOCK, state.last_block + 1 - OVERLAP) : FIRST_BLOCK;
  const to = parseInt(await call('eth_blockNumber', []), 16) - CONFIRMATIONS;
  const logs = from <= to ? await scan(from, to, [TRANSFER_TOPIC], 'chain-sales') : [];
  const named = (process.argv[process.argv.indexOf('--tx') + 1] || '').match(/0x[0-9a-f]{64}/gi) || [];
  const txs = [...new Set([...logs.map((l) => l.transactionHash), ...named].map((h) => h.toLowerCase()))];
  const sales = await readSales(txs);

  const added = db.transaction(() => {
    const out = store(db, sales);
    if (from <= to) db.prepare("INSERT OR REPLACE INTO chain_scan_state (name, last_block, updated_at) VALUES ('sales', ?, ?)").run(to, new Date().toISOString());
    return out;
  })();
  console.log(`[chain-sales] blocks ${from}-${to}: ${logs.length} transfers, ${txs.length} transactions, ${sales.length} sales`);
  for (const s of added) console.log(`[chain-sales] OpenSea has no sale for #${s.tokenId} ${s.price} ${s.currency} (${s.txHash.slice(0, 10)}): added`);
  for (const s of sales) if (s.paidTokenIds.length || s.paidOtherNfts) console.log(`[chain-sales] part exchange: #${s.tokenId} for ${s.price} ${s.currency} + ${[...s.paidTokenIds.map((id) => `#${id}`), ...(s.paidOtherNfts ? [`${s.paidOtherNfts} other NFTs`] : [])].join(', ')}`);
  db.close();
}

if (require.main === module) {
  main().catch((err) => { console.error(`[chain-sales] failed: ${err.message}`); process.exit(1); });
}

module.exports = { SCHEMA, store, toSalesRow };
