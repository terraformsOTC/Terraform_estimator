'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateDesirable, desirableFor, DEFAULT_RULE } = require('../src/desirableParcels');

function addDays(base, offset) {
  const d = new Date(Date.parse(`${base}T00:00:00Z`) + offset * 86400000);
  return d.toISOString().slice(0, 10);
}

test('stays unready and emits zero tags while fewer than 90 days are recorded', () => {
  const lines = [];
  for (let i = 0; i < 60; i++) {
    const date = addDays('2026-12-23', i);
    lines.push({ type: 'day', date });
    lines.push({ date, tokenId: 5694, modelOn: 0.42, bestBid: 2.0, vsModel: 3.76, bestMaker: '0xaaa' });
  }
  const out = evaluateDesirable(lines);
  assert.equal(out.ready, false);
  assert.equal(out.daysRecorded, 60);
  assert.deepEqual(out.parcels, {});
  assert.equal(desirableFor(5694, out), null);
});

test('tags a parcel with sustained >= +50% item bids across 90+ days and rejects brief/stale/weak bids', () => {
  const lines = [];
  const start = '2026-12-23';
  for (let i = 0; i < 100; i++) {
    const date = addDays(start, i);
    lines.push({ type: 'day', date });
    // #5694: sustained high bid on 80 of 100 days, spanning all 100 days, active at end
    if (i % 5 !== 0) {
      lines.push({
        date, tokenId: 5694, modelOn: 0.42, bestBid: 2.0, vsModel: 3.76,
        bestMaker: i < 50 ? '0xaaa' : '0xbbb',
      });
    }
    // #100: only bid on day 0 and day 99 (span 100d, but coverage only 2% -> rejected)
    if (i === 0 || i === 99) {
      lines.push({ date, tokenId: 100, modelOn: 0.4, bestBid: 1.0, vsModel: 1.5, bestMaker: '0xaaa' });
    }
    // #200: bid +30% every day (below +50% threshold -> rejected)
    lines.push({ date, tokenId: 200, modelOn: 0.4, bestBid: 0.52, vsModel: 0.30, bestMaker: '0xaaa' });
    // #300: bid +100% for first 70 days, then vanished for last 30 days (stale > 14d -> rejected)
    if (i < 70) {
      lines.push({ date, tokenId: 300, modelOn: 0.4, bestBid: 0.8, vsModel: 1.0, bestMaker: '0xaaa' });
    }
  }
  const out = evaluateDesirable(lines);
  assert.equal(out.ready, true);
  assert.equal(out.daysRecorded, 100);
  assert.deepEqual(Object.keys(out.parcels), ['5694']);
  assert.equal(out.parcels['5694'].days, 80);
  assert.equal(out.parcels['5694'].distinctMakers, 2);
  assert.equal(out.parcels['5694'].medianVsModel, 3.76);

  const tag = desirableFor(5694, out);
  assert.equal(tag.label, 'Uniquely desirable');
  assert.match(tag.text, /\+376% median across 80 days/);
  assert.equal(desirableFor(100, out), null);
  assert.equal(desirableFor(200, out), null);
  assert.equal(desirableFor(300, out), null);
});

test('same-day re-runs deduplicate cleanly without double-counting days', () => {
  const lines = [];
  for (let i = 0; i < DEFAULT_RULE.minObservedDays; i++) {
    const date = addDays('2026-12-23', i);
    lines.push({ type: 'day', date });
    lines.push({ date, tokenId: 6144, modelOn: 0.34, bestBid: 1.5, vsModel: 3.41, bestMaker: '0xaaa' });
    // Duplicate same-day re-run with updated bid
    lines.push({ date, tokenId: 6144, modelOn: 0.34, bestBid: 1.6, vsModel: 3.71, bestMaker: '0xaaa' });
  }
  const out = evaluateDesirable(lines);
  assert.equal(out.ready, true);
  assert.equal(out.parcels['6144'].days, DEFAULT_RULE.minObservedDays);
  assert.equal(out.parcels['6144'].latestBid, 1.6);
});
