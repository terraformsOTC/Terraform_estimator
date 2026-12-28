// Structural guarantees of the hedonic model that a refit must never break. The
// daily refit ships unattended, so these run against whatever coefficients are
// committed, not against fixed numbers.
const test = require('node:test');
const assert = require('node:assert');
const { estimateHedonic, ASK_PREMIUM, FLOOR_CALIBRATION } = require('../src/hedonicModel');
const { estimatePrice } = require('../src/pricingModel');
const { snapshotTraits } = require('../src/snapshotTraits');
const coeffs = require('../src/pricing-v2-coeffs.json');
const snapshot = require('../src/minted-traits.json');

const FLOOR = 0.25;
const all = snapshot.map((rec) => snapshotTraits(rec));

test('every minted parcel prices, with bid <= ask', () => {
  const bad = [];
  for (const t of all) {
    const e = estimateHedonic(t, FLOOR);
    if (!(e.off > 0 && e.on > 0 && e.off <= e.on)) bad.push(t.tokenId);
  }
  assert.deepStrictEqual(bad, [], `parcels with a missing or inverted range: ${bad.slice(0, 10)}`);
});

test('the ask premium is a real premium', () => {
  assert.ok(ASK_PREMIUM > 1 && ASK_PREMIUM < 1.5, `ask premium ${ASK_PREMIUM}`);
});

test('fitted parcel flags replace the v1 premiums rather than stacking on them', () => {
  const extra = coeffs.money_sword_on.multipliers.extra;
  if (!extra) return; // pre-2.2 coefficients carry v1 premiums instead
  const plain = all.find((t) => t.mode === 'Terrain' && t.zone === 'Holo' && !t.isOneOfOne
    && !t.isS0 && !t.specialType && t.chroma === 'Flow');
  assert.ok(plain, 'a plain Holo parcel exists in the snapshot');
  const base = estimateHedonic(plain, FLOOR).on;
  for (const [key, trait] of [['one_of_one', { isOneOfOne: true }], ['s0', { isS0: true }], ['spine', { specialType: 'Spine' }]]) {
    const got = estimateHedonic({ ...plain, ...trait }, FLOOR).on / base;
    assert.ok(Math.abs(got - extra[key]) < 0.01, `${key}: priced x${got.toFixed(3)}, fitted x${extra[key]}`);
  }
});

test('a Daydream parcel does not carry its full biome premium', () => {
  const table = coeffs.money_sword_on.multipliers.mode_biome?.DDTF;
  if (!table) return;
  const terrain = { tokenId: 0, zone: 'Holo', biome: 0, level: 10, chroma: 'Hyper', mode: 'Terrain',
    specialType: null, isOneOfOne: false, isS0: false, isGodmode: false, isLith0like: false, isGm: false, mysteryValue: 40000 };
  const daydream = { ...terrain, mode: 'Daydream' };
  const ratio = estimateHedonic(daydream, FLOOR).on / estimateHedonic(terrain, FLOOR).on;
  const ddtf = coeffs.money_sword_on.multipliers.mode.DDTF;
  assert.ok(Math.abs(ratio - ddtf * table['0']) < 0.01, `biome-0 Daydream/Terrain ratio ${ratio}`);
  assert.ok(table['0'] < 1, 'biome 0 is discounted in Daydream');
  assert.ok(table['9'] < 0.9, `biome 9 is discounted in Daydream (got ${table['9']})`);
  assert.strictEqual(table['46'], 1, 'the reference biome carries no discount');
});

test('1of1 splits Terrain vs non-Terrain and Terrain high-??? applies only in Terrain (2026-12-23)', () => {
  const extra = coeffs.money_sword_on.multipliers.extra;
  if (!extra?.one_of_one_non_terrain || !extra?.high_mystery_terrain) return;
  const plain = { tokenId: 0, zone: 'Holo', biome: 46, level: 10, chroma: 'Flow', mode: 'Terrain',
    specialType: null, isOneOfOne: false, isS0: false, isGodmode: false, isLith0like: false, isGm: false, mysteryValue: 40000 };
  const dd = { ...plain, mode: 'Daydream' };
  const rTerr = estimateHedonic({ ...plain, isOneOfOne: true }, FLOOR).on / estimateHedonic(plain, FLOOR).on;
  const rDd = estimateHedonic({ ...dd, isOneOfOne: true }, FLOOR).on / estimateHedonic(dd, FLOOR).on;
  assert.ok(Math.abs(rTerr - extra.one_of_one) < 0.01, `Terrain 1of1 x${rTerr.toFixed(3)} vs ${extra.one_of_one}`);
  assert.ok(Math.abs(rDd - extra.one_of_one_non_terrain) < 0.01, `Daydream 1of1 x${rDd.toFixed(3)} vs ${extra.one_of_one_non_terrain}`);
  const rHiT = estimateHedonic({ ...plain, mysteryValue: 52000 }, FLOOR).on / estimateHedonic(plain, FLOOR).on;
  const rHiD = estimateHedonic({ ...dd, mysteryValue: 52000 }, FLOOR).on / estimateHedonic(dd, FLOOR).on;
  assert.ok(Math.abs(rHiT - extra.high_mystery_terrain) < 0.01, `Terrain high-??? x${rHiT.toFixed(3)} vs ${extra.high_mystery_terrain}`);
  assert.strictEqual(rHiD, 1, 'Daydream high-??? carries no Terrain high-??? premium');
});

test('the ultra-rare types are valued from their own last 3 sales (grails.js)', () => {
  const anchors = require('../src/grail-anchors.json').groups;
  const { grailGroupOf, grailValue } = require('../src/grails');
  let n = 0;
  for (const t of all) {
    const group = grailGroupOf(t);
    if (!group) continue;
    n += 1;
    const a = anchors[group];
    assert.ok(a, `${group} has an anchor sale`);
    const e = estimateHedonic(t, FLOOR);
    assert.strictEqual(e.tier, 'grail', `#${t.tokenId}`);
    const v = grailValue(a, t, FLOOR * FLOOR_CALIBRATION, ASK_PREMIUM);
    assert.ok(Math.abs(e.off - v.off) <= 0.001, `#${t.tokenId}: bid ${e.off}, want ${v.off.toFixed(3)}`);
    assert.ok(Math.abs(e.on / e.off - ASK_PREMIUM) < 0.005, `#${t.tokenId}: ask/bid ${e.on / e.off}`);
  }
  assert.ok(n > 100, `${n} ultra-rare parcels`);
});

test('levels 1 and 20 are one value; levels 2 and 19 share one premium', () => {
  const price = (t) => estimateHedonic(t, FLOOR).on;
  const plain = all.filter((t) => !t.specialType && !t.isGodmode);
  const l1 = plain.find((t) => t.level === 1 && t.mode === 'Terrain');
  const l20 = plain.find((t) => t.level === 20 && t.mode === 'Terrain');
  assert.strictEqual(price(l1), price(l20));
  const l2 = { tokenId: 0, zone: 'Kairo', level: 2, biome: 30, chroma: 'Flow', mode: 'Terrain', specialType: null,
    isOneOfOne: false, isS0: false, isGodmode: false, isLith0like: false, isGm: false, mysteryValue: 40000 };
  const l19 = { ...l2, zone: 'Alto', level: 19 };
  assert.strictEqual(price(l2), price(l19));
  assert.strictEqual(estimateHedonic(l2, FLOOR).off, estimateHedonic(l19, FLOOR).off);
});

test('Spine adds nothing on a level-20 (penthouse) parcel', () => {
  const penthouse = all.find((t) => t.level === 20 && !t.specialType && !t.isOneOfOne && !t.isS0);
  assert.ok(penthouse, 'a plain level-20 parcel exists');
  assert.strictEqual(estimateHedonic({ ...penthouse, specialType: 'Spine' }, FLOOR).on, estimateHedonic(penthouse, FLOOR).on);
});

test('the visual traits are tags, not premiums', () => {
  const plain = { tokenId: 0, zone: 'Holo', biome: 39, level: 10, chroma: 'Flow', mode: 'Terrain', specialType: null,
    isOneOfOne: false, isS0: false, isGodmode: false, isLith0like: false, isGm: false, mysteryValue: 40000 };
  const price = (t) => estimateHedonic(t, FLOOR).on;
  assert.strictEqual(price({ ...plain, mysteryValue: 20000 }), price(plain));                     // Mesa
  const b71 = { ...plain, biome: 71 };
  assert.strictEqual(price({ ...b71, mysteryValue: 20000, isGm: true }), price(b71));            // gm
  const b58 = { ...plain, biome: 58, zone: 'Intro Forest' };
  assert.ok(!estimateHedonic(b58, FLOOR).breakdown.on.some((p) => /matrix/i.test(p.label)));     // Matrix
  assert.strictEqual(price({ ...plain, specialType: 'Synchro' }), price(plain));                  // Synchro (legacy)
  assert.strictEqual(price({ ...plain, isSynchro: true }), price(plain));                         // Synchro (orthogonal)
  assert.strictEqual(price({ ...plain, biome: 0, isLith0like: true }), price({ ...plain, biome: 0 })); // Lith0-like
  const blood = { ...plain, zone: '[BLOOD]', biome: 32 };
  const pulse = estimateHedonic({ ...blood, chroma: 'Pulse' }, FLOOR);
  assert.ok(!pulse.breakdown.on.some((p) => /heartbeat/i.test(p.label)));                       // Heartbeat
  assert.ok(!coeffs.meta.fixed_premiums?.['badge mesa']);
});

test('exactly the approved traits lean on their own sales', () => {
  const audit = coeffs.money_sword_on.prior_audit || [];
  const approved = coeffs.meta.sales_anchored;
  if (!approved) return; // coefficients from before 2.3
  const onSales = audit.filter((a) => a.prior_source === 'sales').map((a) => `${a.kind} ${a.name}`).sort();
  assert.deepStrictEqual(onSales, [...approved].sort());
});
