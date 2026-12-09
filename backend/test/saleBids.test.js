'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createLiveBidHistory, createSaleBidLookup, MAX_GAP_S } = require('../src/saleBids');

const T0 = 1_796_000_000;
const item = (id, price, maker, expires = 0) => ({ price, maker, scope: 'item', expires, tokens: [id] });
const trait = (ids, price, maker, expires = 0) => ({ price, maker, scope: 'trait', expires, tokens: ids });

test('best offer standing at the read before the sale, seller excluded', () => {
  const h = createLiveBidHistory();
  h.record({ offers: [item(1, 0.5, '0xA'), trait([1, 2, 3], 0.6, '0xSELLER')] }, T0);
  h.record({ offers: [item(1, 0.5, '0xA'), trait([1, 2, 3], 0.6, '0xSELLER')] }, T0 + 300);
  assert.deepStrictEqual(h.bidAt(1, T0 + 400, '0xseller'), { price: 0.5, maker: '0xa', expires: 0, scope: 'item' });
  assert.strictEqual(h.bidAt(2, T0 + 400, '0xseller'), null);
  assert.strictEqual(h.bidAt(2, T0 + 400, '0xother').price, 0.6);
});

test('an offer gone at the last read before the sale does not count', () => {
  const h = createLiveBidHistory();
  h.record({ offers: [item(1, 0.8, '0xA'), item(1, 0.3, '0xB')] }, T0);
  h.record({ offers: [item(1, 0.3, '0xB')] }, T0 + 300);
  assert.strictEqual(h.bidAt(1, T0 + 100).price, 0.8);
  assert.strictEqual(h.bidAt(1, T0 + 400).price, 0.3);
});

test('an offer that leaves and comes back is not counted in between', () => {
  const h = createLiveBidHistory();
  h.record({ offers: [item(1, 0.8, '0xA')] }, T0);
  h.record({ offers: [] }, T0 + 300);
  h.record({ offers: [item(1, 0.8, '0xA')] }, T0 + 600);
  assert.strictEqual(h.bidAt(1, T0 + 100).price, 0.8);
  assert.strictEqual(h.bidAt(1, T0 + 400), null);
  assert.strictEqual(h.bidAt(1, T0 + 700).price, 0.8);
});

test('expired offers, sales before the first read and stale reads give nothing', () => {
  const h = createLiveBidHistory();
  h.record({ offers: [item(1, 0.8, '0xA', T0 + 50)] }, T0);
  assert.strictEqual(h.bidAt(1, T0 + 100), null);
  assert.strictEqual(h.bidAt(1, T0 - 1), null);
  h.record({ offers: [item(1, 0.4, '0xB')] }, T0 + 300);
  assert.strictEqual(h.bidAt(1, T0 + 300 + MAX_GAP_S + 1), null);
});

test('an unchanged book adds nothing, a repriced offer adds one span', () => {
  const h = createLiveBidHistory();
  const ids = Array.from({ length: 2000 }, (_, i) => i + 1);
  for (let r = 0; r < 50; r++) h.record({ offers: [trait(ids, 0.2, '0xA'), item(5, 0.7, '0xB')] }, T0 + r * 300);
  assert.strictEqual(h.size, 2);
  h.record({ offers: [trait(ids, 0.202, '0xA'), item(5, 0.7, '0xB')] }, T0 + 50 * 300);
  assert.strictEqual(h.size, 3);
  assert.strictEqual(h.stats().tokenSets, 1);
  assert.strictEqual(h.bidAt(1500, T0 + 50 * 300 + 10).price, 0.202);
  assert.strictEqual(h.bidAt(1500, T0 + 49 * 300 + 10).price, 0.2);
});

test('spans older than the window are forgotten', () => {
  const h = createLiveBidHistory({ keepS: 1000 });
  h.record({ offers: [item(1, 0.5, '0xA'), trait([2, 3], 0.4, '0xB')] }, T0);
  h.record({ offers: [item(1, 0.6, '0xA')] }, T0 + 300);
  for (let t = 600; t <= 2400; t += 300) h.record({ offers: [item(1, 0.6, '0xA')] }, T0 + t);
  assert.strictEqual(h.size, 1);
  assert.strictEqual(h.stats().tokenSets, 0);
  assert.strictEqual(h.bidAt(1, T0 + 2400).price, 0.6);
});

test('memory stays flat on a production-sized book that reprices every read', () => {
  const h = createLiveBidHistory();
  const all = Array.from({ length: 9726 }, (_, i) => i + 1);
  const zones = Array.from({ length: 40 }, (_, z) => all.filter((id) => id % 40 === z));
  for (let r = 0; r < 288; r++) {
    const offers = zones.map((ids, z) => trait(ids, 0.2 + 0.002 * (r % 5) + z / 1000, '0x0506'));
    for (let id = 1; id <= 300; id++) offers.push(item(id, 0.3, '0xC'));
    h.record({ offers }, T0 + r * 300);
  }
  const s = h.stats();
  assert.strictEqual(s.tokenSets, 40);
  assert.ok(s.spans <= 300 + 40 * 288, `spans ${s.spans}`);
});

test('the sale lookup prefers the export and falls back to the live book', () => {
  const h = createLiveBidHistory();
  h.record({ offers: [item(7, 0.9, '0xA')] }, T0);
  const look = createSaleBidLookup({ builtThrough: T0 - 10, bids: { '0xabc:7': [0.5, 'item', '0xb'] } }, h);
  assert.deepStrictEqual(look({ txHash: '0xABC', tokenId: 7, closingDate: T0 - 20 }), { price: 0.5, scope: 'item', maker: '0xb' });
  assert.strictEqual(look({ txHash: '0xdef', tokenId: 7, closingDate: T0 - 20 }), null);
  assert.deepStrictEqual(look({ txHash: '0xdef', tokenId: 7, closingDate: T0 + 60 }), { price: 0.9, scope: 'item', maker: '0xa' });
});
