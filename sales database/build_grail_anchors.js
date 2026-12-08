// build_grail_anchors.js — the latest sale of each ultra-rare type, which sets its
// value (the maintainer, 2026-12-08; see backend/src/grails.js for the rule and groups).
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
const { grailGroupOf, pickGrailAnchors, FLOOR_SHARE, MIN_FLOOR_MULTIPLE } = require('../backend/src/grails');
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
db.close();

const { anchors, skipped } = pickGrailAnchors(rows, groupOf, ownPriceSales);
for (const a of Object.values(anchors)) a.level = traits.get(a.tokenId)?.level ?? null;

const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')).groups || {} : {};
for (const [group, a] of Object.entries(anchors)) {
  const p = prev[group];
  const changed = p && (p.tokenId !== a.tokenId || p.ts !== a.ts) ? `  NEW (was #${p.tokenId} ${p.price} on ${p.date})` : '';
  console.log(`[grails] ${group.padEnd(11)} #${a.tokenId} ${a.price} ${a.side} on ${a.date}, floor index ${a.floorIndex}${changed}`);
}
const recentSkips = skipped.filter((s) => s.date >= '2025-01-01');
for (const s of recentSkips) console.log(`[grails] skipped ${s.group} #${s.tokenId} ${s.price} on ${s.date}: ${s.why}`);

const out = {
  rule: 'the maintainer, 2026-12-08: the latest sale sets the value; value = sale x (1 - floorShare + floorShare x floor now / floor then). See backend/src/grails.js.',
  floorShare: FLOOR_SHARE,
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
