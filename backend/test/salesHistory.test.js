// The sales-history feed: filter rule, facet counts, totals, and the live merge.
const test = require('node:test');
const assert = require('node:assert');
const { createSalesHistory, parseFilters } = require('../src/salesHistory');
const { estimateHedonic, applyOfferFloor } = require('../src/hedonicModel');

const T = {
  1: { tokenId: 1, zone: 'Alto', biome: 42, level: 10, chroma: 'Flow', mode: 'Terrain' },
  2: { tokenId: 2, zone: 'Holo', biome: 42, level: 17, chroma: 'Pulse', mode: 'Daydream' },
  3: { tokenId: 3, zone: 'Alto', biome: 65, level: 4, chroma: 'Flow', mode: 'Terrain' },
};
const history = {
  exportedAt: '2026-09-24T00:00:00Z',
  currencies: ['ETH', 'WETH', 'BETH'],
  kinds: ['single', 'sweep', 'bundle'],
  addresses: ['0xa', '0xb', '0xc'],
  // unix, tokenId, price, currency, legs, kind, buyer, seller, tx, total (bundles)
  rows: [
    [1000, 1, 0.20, 0, 1, 0, 0, 1, '0x01'],
    [2000, 2, 0.30, 1, 1, 0, 1, 2, '0x02'],
    [3000, 3, 1.00, 0, 2, 2, 2, 0, '0x03', 2.0],   // a bundle order: 2.0 for both,
    [3000, 1, 1.00, 0, 2, 2, 2, 0, '0x03', 2.0],   // OpenSea showing 1.00 each
  ],
};
const make = () => createSalesHistory({
  history,
  floorIndex: { days: { '1970-01-01': 0.2 } },
  getSnapshotTraits: (id) => (T[id] ? { ...T[id], specialType: null, isOneOfOne: false, isS0: false, isGodmode: false } : null),
  floorHistory: () => [],
});

test('newest first, every sale priced at its day’s floor', () => {
  const r = make().query({});
  assert.deepStrictEqual(r.sales.map((s) => s.closingDate), [3000, 3000, 2000, 1000]);
  const single = r.sales.find((s) => s.txHash === '0x01');
  assert.strictEqual(single.floorAtSaleSource, 'index');
  assert.ok(single.estimate > 0);
  assert.strictEqual(single.seller, '0xb');
  assert.strictEqual(single.winner, '0xa');
});

test('OR within an attribute, AND across attributes', () => {
  const h = make();
  assert.strictEqual(h.query({ zone: 'Alto' }).total, 3);
  assert.strictEqual(h.query({ zone: 'Alto,Holo' }).total, 4);
  assert.strictEqual(h.query({ zone: 'Alto', biome: '42' }).total, 2);
  assert.strictEqual(h.query({ zone: 'Alto', mode: 'Daydream' }).total, 0);
});

test('facets count each attribute under the other filters only', () => {
  const r = make().query({ zone: 'Alto' });
  // The zone list still offers Holo, though Holo is not selected.
  assert.deepStrictEqual(r.facets.zone, { Alto: 3, Holo: 1 });
  // Biomes are counted within Alto.
  assert.deepStrictEqual(r.facets.biome, { 42: 2, 65: 1 });
});

test('sale size: at least min, at most max, in ETH, with facets and totals to match', () => {
  const h = make();
  assert.strictEqual(h.query({ min: '0.3' }).total, 3);               // 0.30 and the 0.90 bundle legs
  assert.strictEqual(h.query({ max: '0.3' }).total, 2);
  assert.strictEqual(h.query({ min: '0.25', max: '0.5' }).total, 1);
  const r = h.query({ min: '0.5', zone: 'Alto' });
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(r.facets.zone, { Alto: 2 });                 // Holo's only sale is 0.30
  assert.strictEqual(r.summary.volume, 2);
  assert.deepStrictEqual(r.filters, { zone: ['Alto'], minPrice: 0.5 });
  assert.deepStrictEqual(parseFilters({ min: 'x', max: '-1' }), {});  // nonsense is ignored
});

test("a bundle order's total is split by our estimate of each parcel (2026-12-09)", () => {
  const r = make().query({});
  const bundle = r.sales.filter((s) => s.kind === 'bundle');
  assert.strictEqual(bundle.length, 2);
  const [a, b] = bundle;
  assert.ok(Math.abs(a.salePrice + b.salePrice - 2) < 1e-5, 'the shares add up to the total');
  assert.ok(Math.abs(a.salePrice / b.salePrice - a.estimate / b.estimate) < 1e-4, 'in proportion to the estimates');
  assert.ok(a.estimate !== b.estimate, 'the case needs unequal estimates');
  assert.ok(bundle.every((s) => s.priceInferred && s.orderTotal === 2));
  // Every leg reads the order's over/under against the sum of the estimates.
  assert.ok(Math.abs(a.vsReference - b.vsReference) < 1e-4);
  assert.ok(Math.abs(r.summary.volume - (0.2 + 0.3 + 2)) < 1e-5);
  // Inferred shares stay out of the averages.
  const graded = (r.summary.vsFloor?.n || 0) + (r.summary.vsEstimate?.n || 0);
  assert.strictEqual(graded, 2);
});

test('an export from before the total column: the leg price is the total', () => {
  const old = { ...history, rows: history.rows.map((row) => row.slice(0, 9)) };
  const r = createSalesHistory({
    history: old,
    floorIndex: { days: { '1970-01-01': 0.2 } },
    getSnapshotTraits: (id) => (T[id] ? { ...T[id], specialType: null, isOneOfOne: false, isS0: false, isGodmode: false } : null),
    floorHistory: () => [],
  }).query({});
  const bundle = r.sales.filter((s) => s.kind === 'bundle');
  assert.ok(Math.abs(bundle[0].salePrice + bundle[1].salePrice - 1) < 1e-5);
});

test('live sales newer than the export merge in once', () => {
  const h = make();
  const live = {
    fetchedAt: 5,
    sales: [
      { txHash: '0x09', tokenId: 2, salePrice: 0.4, currency: 'ETH', closingDate: 4000, traits: T[2], basis: 'estimate', reference: 0.3, vsReference: 0.33 },
      { txHash: '0x02', tokenId: 2, salePrice: 0.3, currency: 'WETH', closingDate: 2000, traits: T[2] },
    ],
  };
  const r = h.query({}, live);
  assert.strictEqual(r.total, 5);
  assert.strictEqual(r.sales[0].source, 'live');
  assert.strictEqual(r.liveSalesAdded, 1);
});

test('a rare type\'s estimate is marked, the model\'s is not (2026-12-18)', () => {
  const traits = { ...T, 4: { tokenId: 4, zone: 'Alto', biome: 42, level: 20, chroma: 'Flow', mode: 'Terrain' } };
  const h = createSalesHistory({
    history: { ...history, rows: [[1000, 1, 0.20, 0, 1, 0, 0, 1, '0x01'], [2000, 4, 2.0, 0, 1, 0, 1, 2, '0x04']] },
    floorIndex: { days: { '1970-01-01': 0.2 } },
    getSnapshotTraits: (id) => (traits[id] ? { ...traits[id], specialType: null, isOneOfOne: false, isS0: false, isGodmode: false } : null),
    floorHistory: () => [],
  });
  const live = { fetchedAt: 5, sales: [{ txHash: '0x0a', tokenId: 4, salePrice: 2.5, currency: 'ETH', closingDate: 4000, traits: traits[4],
    basis: 'estimate', reference: 2.4, vsReference: 0.04, pricingV2: { on: 2.4, tier: 'grail', grail: { group: 'Level 1/20' } } }] };
  const r = h.query({}, live);
  const of = (tx) => r.sales.find((s) => s.txHash === tx).estimateRare;
  assert.strictEqual(of('0x01'), undefined, 'a model estimate');
  assert.deepStrictEqual(of('0x04'), { tier: 'grail', group: 'Level 1/20' }, 'from the export');
  assert.deepStrictEqual(of('0x0a'), { tier: 'grail', group: 'Level 1/20' }, 'a live sale');
});

test('pagination and bad input are clamped', () => {
  const h = make();
  assert.strictEqual(h.query({ limit: '2', offset: '1' }).sales.length, 2);
  assert.strictEqual(h.query({ limit: '9999' }).limit, 200);
  assert.strictEqual(h.query({ offset: '-5' }).offset, 0);
  assert.deepStrictEqual(parseFilters({ biome: 'x,42', level: '' }), { biome: new Set([42]) });
});

test('volumes: trailing windows and calendar years, bundle totals counted once', () => {
  const v = make().volumes(null, 3500);
  const w = Object.fromEntries(v.windows.map(({ key, ...x }) => [key, x]));
  // Every fixture sale is within a day of t=3500; the bundle's 2.0 counts once
  // (its legs' shares add up to it).
  assert.deepStrictEqual(w['24h'], { count: 4, volume: 2.5 });
  assert.deepStrictEqual(w.all, { count: 4, volume: 2.5 });
  assert.deepStrictEqual(v.years, [{ year: 1970, count: 4, volume: 2.5 }]);
  assert.strictEqual(v.first, 1000);

  // The window opens at t=1500: the t=1000 sale falls out, the rest stay.
  const later = make().volumes(null, 1000 + 86_400 + 500);
  const w2 = Object.fromEntries(later.windows.map(({ key, ...x }) => [key, x]));
  assert.deepStrictEqual(w2['24h'], { count: 3, volume: 2.3 });
});

// #850 through the history path, once the nightly export holds it: the floor and
// the standing bid both come from the floor-history sample before the sale, so it
// is graded against the estimate the site was showing — as the live feed does.
const T850 = {
  tokenId: 850, zone: '[MENU]', level: 11, biome: 30, chroma: 'Flow', mode: 'Terrain',
  specialType: null, isOneOfOne: false, isGodmode: false, isS0: false,
};
const history850 = (samples) => createSalesHistory({
  history: { ...history, rows: [[1792505531, 850, 0.2809354, 0, 1, 0, 0, 1, '0x434d']] },
  floorIndex: { days: {} },
  getSnapshotTraits: (id) => (id === 850 ? T850 : null),
  floorHistory: () => samples,
});

test('a sale is graded against the estimate shown then, offer floor included', () => {
  // A bid above the model's 0.277 ask: since 2026-12-08 only such a bid moves the
  // figure (max(model, bid)), so #850's real 0.27 bid would no longer bind.
  const [sale] = history850([{ ts: 1792500000, floor: 0.28085, bid: 0.30 }]).query({}).sales;
  const shown = applyOfferFloor(estimateHedonic(T850, 0.28085, { floorBasis: 'live' }), 0.30).on;
  assert.ok(shown > estimateHedonic(T850, 0.28085, { floorBasis: 'live' }).on);
  assert.strictEqual(sale.estimate, shown);
  assert.strictEqual(sale.reference, shown);
  assert.ok(sale.vsReference < 0);
});

test('a sale from before bids were recorded keeps the unfloored estimate', () => {
  const [sale] = history850([{ ts: 1792500000, floor: 0.28085 }]).query({}).sales;
  assert.strictEqual(sale.estimate, estimateHedonic(T850, 0.28085, { floorBasis: 'live' }).on);
});

test('a WETH offer sale uses the model estimate even when merged from the live OpenSea feed (2026-12-22)', () => {
  const rawModel = estimateHedonic(T850, 0.28085, { floorBasis: 'live' }).on;
  const live = {
    fetchedAt: 5,
    sales: [{
      txHash: '0x5204', tokenId: 850, salePrice: 0.85, currency: 'WETH', closingDate: 1792509999,
      traits: T850, basis: 'estimate', reference: rawModel, vsReference: (0.85 - rawModel) / rawModel,
      pricingV2: applyOfferFloor(estimateHedonic(T850, 0.28085, { floorBasis: 'live' }), 0.85),
    }],
  };
  const h = history850([{ ts: 1792500000, floor: 0.28085, bid: 0.27 }]);
  const merged = h.query({}, live).sales.find((s) => s.txHash === '0x5204');
  assert.strictEqual(merged.side, 'bid');
  assert.strictEqual(merged.estimate, rawModel);
  assert.strictEqual(merged.reference, rawModel);
  assert.ok(merged.vsReference > 0);
});

test('a fill listed in not-sales.json is no sale: off the list and out of volume (2026-12-24)', () => {
  const opts = {
    history,
    floorIndex: { days: { '1970-01-01': 0.2 } },
    getSnapshotTraits: (id) => (T[id] ? { ...T[id], specialType: null, isOneOfOne: false, isS0: false, isGodmode: false } : null),
    floorHistory: () => [],
  };
  const all = createSalesHistory(opts);
  const without = createSalesHistory({ ...opts, notSales: new Set(['0x02:2']) });
  assert.strictEqual(without.query({}).total, all.query({}).total - 1);
  assert.ok(!without.query({}).sales.some((s) => s.txHash === '0x02'));
  const vol = (h) => h.volumes(null, 4000).windows.find((w) => w.key === 'all')?.volume ?? h.volumes(null, 4000).years.reduce((t, y) => t + y.volume, 0);
  assert.ok(Math.abs(vol(all) - vol(without) - 0.30) < 1e-9);
});
