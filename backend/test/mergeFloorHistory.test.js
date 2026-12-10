// The refit fast-forwards main before it runs and merges the floor history it set
// aside: two copies of an append-only file are unioned, never chosen between.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeFloorHistory, format } = require('../scripts/merge-floor-history');

test('floor histories merge as a union by timestamp, oldest first', () => {
  const local = [{ ts: 1, floor: 0.2 }, { ts: 3, floor: 0.22 }, { ts: 4, floor: 0.23, bid: 0.19 }];
  const upstream = [{ ts: 1, floor: 0.2 }, { ts: 2, floor: 0.21, bid: 0.18 }, { ts: 4, floor: 0.23 }];
  assert.deepEqual(mergeFloorHistory(upstream, local), [
    { ts: 1, floor: 0.2 }, { ts: 2, floor: 0.21, bid: 0.18 }, { ts: 3, floor: 0.22 }, { ts: 4, floor: 0.23, bid: 0.19 },
  ]);
  assert.equal(format([{ ts: 1, floor: 0.2 }, { ts: 2, floor: 0.21 }]), '[{"ts":1,"floor":0.2},\n{"ts":2,"floor":0.21}]\n');
});

test('the real file round-trips byte for byte', () => {
  const fs = require('fs');
  const raw = fs.readFileSync(require.resolve('../src/floor-history.json'), 'utf8');
  const h = JSON.parse(raw);
  assert.equal(format(mergeFloorHistory(h, h)), raw);
});
