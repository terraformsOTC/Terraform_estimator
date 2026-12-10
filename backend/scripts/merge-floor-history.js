#!/usr/bin/env node
// merge-floor-history.js <a.json> <b.json> <out.json>: the union of two floor-history
// files, one sample per timestamp, oldest first, written the way append-floor-history.js
// writes it. The file is append-only and has several writers (the hourly sampler, the
// pre-push hook in any checkout or worktree, the refit), so two copies of it are merged,
// never chosen between.
const fs = require('fs');

function mergeFloorHistory(...lists) {
  const byTs = new Map();
  for (const list of lists) for (const s of list) byTs.set(s.ts, { ...byTs.get(s.ts), ...s });
  return [...byTs.values()].sort((x, y) => x.ts - y.ts);
}

function format(history) {
  return JSON.stringify(history, null, 0).replace(/},{/g, '},\n{') + '\n';
}

if (require.main === module) {
  const [a, b, out] = process.argv.slice(2);
  if (!a || !b || !out) { console.error('usage: merge-floor-history.js <a.json> <b.json> <out.json>'); process.exit(2); }
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const merged = mergeFloorHistory(read(a), read(b));
  fs.writeFileSync(out, format(merged));
  console.log(`[floor-history] merged: ${merged.length} samples`);
}

module.exports = { mergeFloorHistory, format };
