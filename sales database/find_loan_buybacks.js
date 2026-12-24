// Finds loan buybacks among recent sales and lists them in backend/src/not-sales.json,
// which keeps them out of the model, /sales, sales volume and the weekly report.
//
// A loan buyback is a defaulted borrower buying back the parcel a lender foreclosed
// on. The lender lists the collateral at about what is owed and the borrower takes
// the listing, so the marketplace records a sale whose price is the debt. #5406
// (estimate ~0.26 ETH) "sold" for 3.459 ETH on 2026-12-23 that way; the maintainer
// ruled that such fills are not sales (2026-12-24).
//
// The rule is the sales bot's (loanBuyback.ts in d347h/hypercastle-bot); change the
// two together. A sale is a loan buyback when the seller received the parcel straight
// from a lending contract and the buyer is that loan's borrower: the wallet that put
// the parcel into the loan (from the parcel's transfer history), or else the borrower
// named in the Gondi liquidateLoan call that foreclosed. A lender selling to anyone
// else, or a borrower who repaid and then sold, is a sale.
//
// The transfer history comes from ArtGod, the collection indexer on the maintainer's
// machine (public RPCs cap eth_getLogs at 10 to 10,000 blocks). If it is not running
// nothing is added and the refit carries on.
//
//   node find_loan_buybacks.js            # last 30 days, adds what it finds
//   node find_loan_buybacks.js --days 90  # a longer look back
//   node find_loan_buybacks.js --dry-run  # report only

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { call } = require('./build_dream_history');

const DB_PATH = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const NOT_SALES = path.join(__dirname, '..', 'backend', 'src', 'not-sales.json');
const ARTGOD = (process.env.ARTGOD_URL || 'http://127.0.0.1:42710').replace(/\/+$/, '');

// Contracts that hold a parcel as loan collateral or move it in and out of a loan
// (the list the private-sale scan uses).
const LENDING = new Map([
  ['0xf41b389e0c1950dc0b16c9498eae77131cc08a56', 'Gondi'], // multi-source loan
  ['0xf46a58cada29ff34cf62f72357d2b37815506feb', 'Gondi'], // purchase bundler
  ['0xdcd85fee491de4b1fc11cbc0ba0e78537732f5b8', 'Gondi'], // position migrator
  ['0xf65b99ce6dc5f6c556172bcc0ff27d3665a7d9a8', 'Gondi'], // loan v3.0
  ['0x478f6f994c6fb3cf3e444a489b3ad9edb8ccae16', 'Gondi'], // loan v2
  ['0xca5a494ca20483e21ec1e41fe1d9461da77595bd', 'Gondi'], // loan v1
  ['0xcea7eea12c6fc82d0318704b9d35a4192c2d260a', 'Gondi'], // purchase bundler v3.0
  ['0x3b59bffe109e0f33f20887343759a98b48ecdf5f', 'Gondi'], // purchase bundler v2
  ['0x2995ae7233fa89b314b5a707465b57a582f440f0', 'Gondi'], // liquidation v3
  ['0x97d34635b605c2f1630d6b4c6c5d222b8a2ca47d', 'Gondi'], // liquidation v2
  ['0x237e4421c742d843fdd96d22294d338507e17091', 'Gondi'], // liquidation v1
  ['0x4ecc15ded6e2eb38cce6b0bd0bb0e417813f8f09', 'Gondi'], // marketplace manager v3
  ['0x823de2c44369e94cac3da789ad4b6493e27e4bfe', 'Gondi'], // user vaults v3
  ['0x14a6dcebb2bb73aae1b199ccaada75247b81976d', 'Gondi'], // user vaults v2
  ['0xb6adec2acc851d30d5fb64f3137234bcdcbbad0d', 'NFTfi'], // loan
  ['0x4bc5fa56f2931e7a37417fa55dda71e4b7c2f2a3', 'NFTfi'], // loan refinance
  ['0x2ae3e46290ade43593eabd15642ebd67157f5351', 'NFTfi'], // collateral escrow
]);
// Gondi liquidateLoan(uint256 loanId, Loan loan): the Loan struct opens with the borrower.
const GONDI_LIQUIDATE_LOAN = '0xf6fa901f';

const lower = (a) => String(a || '').toLowerCase();

async function transfersOf(tokenId) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 4; page++) {
    const url = `${ARTGOD}/api/ethereum/terraforms/${tokenId}/activity${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`ArtGod ${res.status} for #${tokenId}`);
    const body = await res.json();
    for (const a of body.activities?.items || []) {
      if (a.kind !== 'transfer' || !a.from || !a.to || !a.txHash) continue;
      out.push({ from: lower(a.from), to: lower(a.to), block: Number(a.blockNumber), logIndex: Number(a.logIndex), unix: Number(a.occurredAt), tx: lower(a.txHash) });
    }
    cursor = body.activities?.nextCursor;
    if (!cursor) break;
  }
  return out.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
}

async function liquidatedBorrower(txHash) {
  const tx = await call('eth_getTransactionByHash', [txHash]);
  const input = lower(tx?.input);
  if (!input.startsWith(GONDI_LIQUIDATE_LOAN) || !LENDING.has(lower(tx?.to))) return null;
  const body = input.slice(10);
  const word = (n) => body.slice(n * 64, n * 64 + 64);
  const offset = parseInt(word(1), 16);
  if (!Number.isSafeInteger(offset) || offset % 32) return null;
  const slot = word(offset / 32);
  return slot.length === 64 && /^0{24}/.test(slot) ? '0x' + slot.slice(24) : null;
}

/** The loan behind a sale, when the sale is its borrower buying the parcel back; else null. */
async function loanBuyback(sale) {
  const seller = lower(sale.seller), buyer = lower(sale.buyer);
  if (!seller || !buyer || seller === buyer || LENDING.has(seller)) return null;
  const past = (await transfersOf(sale.tokenId)).filter((t) =>
    t.tx !== sale.tx && (sale.block ? t.block < sale.block : t.unix < sale.unix));
  let i = past.length - 1;
  while (i >= 0 && past[i].to !== seller) i--;
  if (i < 0 || !LENDING.has(past[i].from)) return null;
  const exit = past[i];
  let holder = exit.from, borrower = null;
  for (let j = i - 1; j >= 0; j--) {
    if (past[j].to !== holder) continue;
    if (!LENDING.has(past[j].from)) { borrower = past[j].from; break; }
    holder = past[j].from;
  }
  if (!borrower) borrower = await liquidatedBorrower(exit.tx);
  if (!borrower || borrower === seller || borrower !== buyer) return null;
  return { platform: LENDING.get(exit.from), foreclosureTx: exit.tx, foreclosedOn: new Date(exit.unix * 1000).toISOString().slice(0, 10) };
}

async function main() {
  const argv = process.argv.slice(2);
  const days = Number(argv[argv.indexOf('--days') + 1]) || 30;
  const dryRun = argv.includes('--dry-run');
  const list = JSON.parse(fs.readFileSync(NOT_SALES, 'utf8'));
  const known = new Set(list.sales.map((s) => `${lower(s.tx)}:${s.tokenId}`));

  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const db = new Database(DB_PATH, { readonly: true });
  const sales = new Map();
  for (const r of db.prepare(`SELECT tx_hash, token_id, event_unix, price_native, buyer, seller FROM sales
                              WHERE event_unix >= ? AND price_native > 0 AND is_bundle = 0`).all(since)) {
    sales.set(`${lower(r.tx_hash)}:${r.token_id}`, { tx: lower(r.tx_hash), tokenId: r.token_id, unix: r.event_unix, price: r.price_native, buyer: r.buyer, seller: r.seller });
  }
  let chainRows = [];
  try {
    chainRows = db.prepare(`SELECT tx_hash, token_id, block, unix, price, buyer, seller, bundle_ids FROM chain_sales WHERE unix >= ?`).all(since);
  } catch { /* no chain_sales table yet */ }
  for (const r of chainRows) {
    if (JSON.parse(r.bundle_ids || '[]').length > 1) continue;
    const key = `${lower(r.tx_hash)}:${r.token_id}`;
    sales.set(key, { ...(sales.get(key) || {}), tx: lower(r.tx_hash), tokenId: r.token_id, block: r.block, unix: r.unix, price: r.price, buyer: r.buyer || sales.get(key)?.buyer, seller: r.seller || sales.get(key)?.seller });
  }
  db.close();

  const found = [];
  for (const [key, sale] of sales) {
    if (known.has(key)) continue;
    let hit;
    try {
      hit = await loanBuyback(sale);
    } catch (err) {
      if (/fetch failed|ECONNREFUSED|ArtGod|aborted|timeout/i.test(String(err.message))) {
        console.log(`[loan-buybacks] ArtGod not reachable (${err.message}): nothing checked this run`);
        process.exitCode = 1;
        return;
      }
      console.log(`[loan-buybacks] #${sale.tokenId} ${sale.tx.slice(0, 10)}: not checked (${err.message})`);
      continue;
    }
    if (!hit) continue;
    const date = new Date(sale.unix * 1000).toISOString().slice(0, 10);
    found.push({
      tx: sale.tx, tokenId: sale.tokenId, date, priceEth: Math.round(sale.price * 1e4) / 1e4,
      kind: 'loan-buyback',
      reason: `A defaulted ${hit.platform} loan. The lender foreclosed on the parcel on ${hit.foreclosedOn} (tx ${hit.foreclosureTx}) and the borrower bought it back.`,
      by: 'find_loan_buybacks.js', on: new Date().toISOString().slice(0, 10),
    });
    console.log(`[loan-buybacks] #${sale.tokenId} ${date} ${sale.price} ETH: a loan buyback (${hit.platform}, foreclosed ${hit.foreclosedOn})`);
  }
  console.log(`[loan-buybacks] ${sales.size} sales in the last ${days} days checked, ${found.length} new loan buyback(s)`);
  if (!found.length || dryRun) return;
  list.sales.push(...found);
  fs.writeFileSync(NOT_SALES, JSON.stringify(list, null, 2) + '\n');
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

module.exports = { loanBuyback, liquidatedBorrower, LENDING };
