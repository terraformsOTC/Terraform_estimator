// build_grail_anchors.js — the last 3 sales of each ultra-rare type, whose average
// sets its value (2026-12-08 and 12-09; see backend/src/grails.js).
//
// Writes backend/src/grail-anchors.json. Run nightly by ops/daily-refit.sh after
// the views (it needs each sale's floor index and mode at the time). Prints each
// group's anchor, and says when one changed since the last run, so the refit log
// shows a new sale moving a whole group.
//
//   node build_grail_anchors.js [--dry-run]

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { snapshotTraits } = require('../backend/src/snapshotTraits');
const { grailGroupOf, pickGrailAnchors, FLOOR_SHARE, MIN_FLOOR_MULTIPLE, SALES_PER_GROUP, SALES_SINCE } = require('../backend/src/grails');
const { estimateHedonic } = require('../backend/src/hedonicModel');
const { ownPriceSales } = require('./own-price');

const DB = path.join(__dirname, process.env.DB_PATH || 'terraforms_sales.db');
const OUT = path.join(__dirname, '..', 'backend', 'src', 'grail-anchors.json');
const dryRun = process.argv.includes('--dry-run');

const traits = new Map(require('../backend/src/minted-traits.json').map((r) => [r.tokenId, snapshotTraits(r)]));
const groupOf = (id) => grailGroupOf(traits.get(id));

const db = new Database(DB, { readonly: true });
const rows = db.prepare(`
  SELECT token_id, event_unix, event_ts, price_native, side, floor_at_sale, mode, zone,
         is_wash, is_bundle, tx_hash, seller
  FROM v_model_sales
  ORDER BY event_unix
`).all();
// Sales paid partly in parcels are not in `sales` (OpenSea lists them as transfers;
// chain_sales.js reads them). They count here like any other, the parcels valued below.
let partExchanges = [];
try {
  partExchanges = db.prepare(`
    SELECT c.tx_hash, c.token_id, c.unix AS event_unix, strftime('%Y-%m-%dT%H:%M:%S.000Z', c.unix, 'unixepoch') AS event_ts,
           c.price AS price_native, upper(c.side) AS side,
           (SELECT floor_eth FROM floor_index_daily WHERE day <= date(c.unix, 'unixepoch') ORDER BY day DESC LIMIT 1) AS floor_at_sale, m.mode, m.zone,
           0 AS is_wash, 0 AS is_bundle, c.seller, c.paid_ids
    FROM chain_sales c
    LEFT JOIN token_meta m ON m.token_id = c.token_id
    WHERE c.paid_ids <> '[]' AND c.paid_other = 0 AND c.bundle_other = 0 AND json_array_length(c.bundle_ids) = 1
  `).all();
} catch { /* chain_sales.js has never run on this DB */ }
db.close();
rows.push(...partExchanges);
rows.sort((a, b) => a.event_unix - b.event_unix);

// Parcels a buyer gave as well as ETH, valued by the model at the sale's floor index
// on the same side as the sale, and added to its price.
//   #1955 (Godmode), 2026-06-12: 11 ETH plus #2451, a biome-0 Blossom parcel.
//   2026-12-09: "The value of the godmode was the ETH it traded for plus the value of
//   that biome 0 Blossom parcel." (#2451's last owner, 0x37e1…c226, bought #1955.)
const SWAPS = [
  { tx: '0xe163d6bdef5d3266b9693c86b317a5886236da42bd47d1d511c713e0f7cfa2d4', forToken: 1955, tokenId: 2451,
    note: 'the buyer also gave #2451 (biome 0 Blossom)' },
  ...partExchanges.filter((p) => groupOf(Number(p.token_id))).flatMap((p) => JSON.parse(p.paid_ids).map((tokenId) => (
    { tx: p.tx_hash, forToken: p.token_id, tokenId, note: `the buyer also gave #${tokenId}` }))),
];
const extras = {};
for (const s of SWAPS) {
  const row = rows.find((r) => String(r.tx_hash).toLowerCase() === s.tx && Number(r.token_id) === s.forToken);
  const t = traits.get(s.tokenId);
  if (!row || !t) { console.log(`[grails] swap ${s.tx.slice(0, 10)}: sale or #${s.tokenId} not found, left out`); continue; }
  const e = estimateHedonic(t, Number(row.floor_at_sale), { floorBasis: 'index' });
  const value = Math.round((row.side === 'ASK' ? e.on : e.off) * 1000) / 1000;
  // several parcels given for one: their values add up under the first one's name
  if (extras[s.tx]) { extras[s.tx].value = Math.round((extras[s.tx].value + value) * 1000) / 1000; extras[s.tx].note += `; ${s.note}`; }
  else extras[s.tx] = { forToken: s.forToken, tokenId: s.tokenId, value, note: s.note };
  console.log(`[grails] swap: #${s.forToken} ${row.price_native} ETH + #${s.tokenId} valued ${value} at floor index ${row.floor_at_sale} (${row.side})`);
}

const { anchors, skipped } = pickGrailAnchors(rows, groupOf, ownPriceSales, extras);
for (const a of Object.values(anchors)) for (const s of a.sales) s.level = traits.get(s.tokenId)?.level ?? null;

const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')).groups || {} : {};
for (const [group, a] of Object.entries(anchors)) {
  const p = prev[group];
  const was = p ? (p.sales ? p.sales[0] : p) : null;
  const now = a.sales[0];
  const changed = was && (was.tokenId !== now.tokenId || was.ts !== now.ts) ? `  NEW (was #${was.tokenId} ${was.price} on ${was.date})` : '';
  const list = a.sales.map((s) => `#${s.tokenId} ${s.price} ${s.side} ${s.date}`).join('; ');
  console.log(`[grails] ${group.padEnd(11)} ${list}${changed}`);
}
const recentSkips = skipped.filter((s) => s.date >= '2025-01-01');
for (const s of recentSkips) console.log(`[grails] skipped ${s.group} #${s.tokenId} ${s.price} on ${s.date}: ${s.why}`);

const out = {
  rule: '2026-12-08/09: the average of the last salesPerGroup sales since salesSince, each moved by sale x (1 - floorShare + floorShare x floor now / floor then). See backend/src/grails.js.',
  floorShare: FLOOR_SHARE,
  salesPerGroup: SALES_PER_GROUP,
  salesSince: SALES_SINCE,
  minFloorMultiple: MIN_FLOOR_MULTIPLE,
  builtThrough: rows.length ? rows[rows.length - 1].event_ts : null,
  groups: anchors,
};
if (dryRun) {
  console.log('[grails] --dry-run: nothing written');
} else {
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`[grails] wrote ${path.relative(process.cwd(), OUT)}`);
}
