'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evidenceFor, lowConfidenceFor, estimateHedonic } = require('../src/hedonicModel');

const plain = { zone: 'Alto', biome: 56, level: 10, chroma: 'Flow', mode: 'Terrain' };

test('an estimate names the sales behind each trait, fewest first, and the miss to expect', () => {
  const e = evidenceFor(plain);
  assert.deepEqual(e.sales.map((s) => s.kind).sort(), ['biome', 'zone']);
  assert.ok(e.sales[0].n <= e.sales[1].n);
  assert.equal(e.few, e.sales[0].n < 120);
  assert.ok(e.typicalMiss > 0 && e.typicalMiss < 0.3);
});

test('a rare zone is said to rest on few sales, with a wider miss than a common one', () => {
  const rare = evidenceFor({ ...plain, zone: 'Aetherking' });
  assert.equal(rare.few, true);
  assert.equal(rare.sales[0].name, 'Aetherking');
  assert.ok(rare.typicalMiss > evidenceFor(plain).typicalMiss);
});

test('rare types name their own sales instead, and unknown or reference traits say nothing', () => {
  assert.equal(evidenceFor({ ...plain, isGodmode: true }), null);
  assert.equal(evidenceFor({ ...plain, level: 20 }), null);
  assert.equal(evidenceFor({ ...plain, zone: 'Holo', biome: 46 }), null);
  assert.equal(evidenceFor(null), null);
});

test('a thin estimate names only the traits under the bar (2026-12-20)', () => {
  const rare = evidenceFor({ ...plain, zone: 'Aetherking' });
  assert.ok(rare.thin.length >= 1);
  assert.ok(rare.thin.every((t) => t.n < 120));
  assert.deepStrictEqual(rare.thin, rare.sales.filter((t) => t.n < 120));
  assert.deepStrictEqual(evidenceFor(plain).thin, evidenceFor(plain).sales.filter((t) => t.n < 120));
});

test('lowConfidenceFor flags rare types, all Biome 0s, and thin traits (< 120 sales) (2026-12-23)', () => {
  assert.equal(lowConfidenceFor(plain, estimateHedonic(plain, 0.22)), null);
  const rare = { ...plain, level: 20 };
  const lcRare = lowConfidenceFor(rare, estimateHedonic(rare, 0.22));
  assert.equal(lcRare.kind, 'rare');
  assert.match(lcRare.text, /^Level 20/);

  // Floor-zone Biome 0 (not grail, biome 0 has > 120 sales) is still flagged for high variance.
  const b0Plain = { zone: 'Holo', biome: 0, level: 10, chroma: 'Pulse', mode: 'Terrain' };
  const lcB0 = lowConfidenceFor(b0Plain, estimateHedonic(b0Plain, 0.22));
  assert.equal(lcB0.kind, 'biome0');
  assert.match(lcB0.text, /^Biome 0/);

  // Thin-trait parcel (< 120 sales): trait name before count (e.g. "biome 88 - 75 sales").
  const thin = { ...plain, zone: 'Aetherking' };
  const lcThin = lowConfidenceFor(thin, estimateHedonic(thin, 0.22));
  assert.equal(lcThin.kind, 'thin');
  assert.match(lcThin.text, /Aetherking zone - \d+ sales/);

  const thinBiome = { ...plain, biome: 88 };
  const lcBiome = lowConfidenceFor(thinBiome, estimateHedonic(thinBiome, 0.22));
  assert.equal(lcBiome.kind, 'thin');
  assert.match(lcBiome.text, /biome 88 - \d+ sales/);

  // Origin Terraform (12 parcels total, pooled into ORIG mode).
  const origTf = { zone: 'Dynacrypts', biome: 21, level: 13, chroma: 'Flow', mode: 'Origin Terraform' };
  const lcOt = lowConfidenceFor(origTf, estimateHedonic(origTf, 0.22));
  assert.equal(lcOt.kind, 'rare');
  assert.match(lcOt.text, /^Origin Terraform/);
});
