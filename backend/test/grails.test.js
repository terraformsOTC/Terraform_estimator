// The ultra-rare types valued from their latest sale (2026-12-08; grails.js).
const test = require('node:test');
const assert = require('node:assert');
const { grailGroupOf, grailValue, pickGrailAnchors, relativeFactor, FLOOR_SHARE } = require('../src/grails');
const { ownPriceSales } = require('../../sales database/own-price');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} vs ${b}`);
const base = { specialType: null, isGodmode: false, level: 10, zone: 'Holo', mode: 'Terrain' };

test('groups: first match wins', () => {
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'X-Seed', isGodmode: true }), 'Godmode');
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'Y-Seed', level: 2 }), 'Seed');
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'X-Seed' }), 'Seed');
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'Plague' }), 'Plague');
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'Lith0' }), 'Lith0');
  assert.strictEqual(grailGroupOf({ ...base, level: 1 }), 'Level 1/20');
  assert.strictEqual(grailGroupOf({ ...base, level: 20, specialType: 'Spine' }), 'Level 1/20');
  assert.strictEqual(grailGroupOf({ ...base, level: 2 }), null);
  assert.strictEqual(grailGroupOf({ ...base, specialType: 'Spine' }), null);
});

test('biome-0 Flow Terrain parcels in Rare and Mythical zones are a group, nothing else is', () => {
  const b0 = { ...base, biome: 0, chroma: 'Flow', mode: 'Terrain' };
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Venmon' }), 'Biome 0 Flow', 'Rare zone');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Dread' }), 'Biome 0 Flow', 'Mythical zone');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Cradle' }), null, 'Premium zone');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Alto' }), null, 'Floor zone');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Royal', mode: 'Daydream' }), null, 'not Terrain');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Venmon', chroma: 'Pulse' }), null, 'not Flow');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Venmon', biome: 1 }), null, 'not biome 0');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Venmon', specialType: 'X-Seed' }), 'Seed', 'a seed stays a seed');
  assert.strictEqual(grailGroupOf({ ...b0, zone: 'Venmon', level: 20 }), 'Level 1/20');
  assert.strictEqual(relativeFactor('Biome 0 Flow', { zone: 'Dread' }), 1, 'one value for the group');
});

test('the biome-0 Flow group counts sales from 2025, the others from 2023', () => {
  const groupOf = (id) => (id < 10 ? 'Biome 0 Flow' : 'Lith0');
  const row = (token_id, date, price) => ({ token_id, event_unix: Date.parse(date) / 1000, event_ts: `${date}T00:00:00Z`, price_native: price,
    side: 'BID', floor_at_sale: 0.2, mode: 'Terrain', zone: 'Venmon', is_wash: 0, is_bundle: 0, tx_hash: `0x${token_id}${date}`, seller: '0xa' });
  const { anchors, skipped } = pickGrailAnchors([row(1, '2024-02-20', 17), row(2, '2026-05-15', 2.8), row(11, '2024-02-20', 9)], groupOf, ownPriceSales);
  assert.deepStrictEqual(anchors['Biome 0 Flow'].sales.map((s) => s.tokenId), [2]);
  assert.deepStrictEqual(anchors.Lith0.sales.map((s) => s.tokenId), [11]);
  assert.deepStrictEqual(skipped.map((s) => [s.tokenId, s.why]), [[1, 'before 2025-01-01']]);
});

test('the latest sale sets the value; only a tenth follows the floor', () => {
  const PREM = 1.18;
  const bid = { group: 'Lith0', price: 7, side: 'BID', floorIndex: 0.2, zone: 'x', mode: 'Terrain' };
  const same = grailValue(bid, base, 0.2, PREM);
  near(same.off, 7); near(same.on, 7 * PREM);
  const halved = grailValue(bid, base, 0.1, PREM);
  near(halved.off, 7 * (1 - FLOOR_SHARE / 2), 'the floor halves, the value drops 5%');
  const ask = grailValue({ ...bid, side: 'ASK' }, base, 0.2, PREM);
  near(ask.on, 7, 'a taken listing is the ask end'); near(ask.off, 7 / PREM);
});

test('seeds keep v1 structure around the sale: zone tier, dreamed discount; Y as X', () => {
  const anchor = { group: 'Seed', price: 4, side: 'BID', floorIndex: 0.17, zone: '[MOON]', mode: 'Terrain' };
  const at = (t) => grailValue(anchor, { ...base, specialType: 'X-Seed', ...t }, 0.17, 1.18).off;
  near(at({ zone: '[MOON]' }), 4);
  near(at({ zone: 'Aetherking' }), 4 * 2.5, 'Mythical zone');
  near(at({ zone: '[MOON]', mode: 'Daydream' }), 4 * 0.72, 'dreamed');
  near(at({ zone: 'Aetherking', mode: 'Terraform' }), 4 * 0.72, 'dreamed drops the zone tier');
  near(grailValue(anchor, { ...base, specialType: 'Y-Seed', zone: 'Dynacrypts' }, 0.17, 1.18).off, at({ zone: 'Dynacrypts' }));
  assert.strictEqual(relativeFactor('Lith0', { zone: 'Aetherking' }), 1);
});

test('picking anchors: latest wins; wash, excluded, bundle-order and sub-2x sales skipped', () => {
  const row = (o) => ({ token_id: 1, event_unix: 100, event_ts: '2026-01-01T00:00:00Z', price_native: 5, side: 'BID',
    floor_at_sale: 0.2, mode: 'Terrain', zone: 'Holo', is_wash: 0, is_bundle: 0, tx_hash: `0x${o.event_unix ?? 100}`, seller: '0xa', ...o });
  const groupOf = (id) => (id === 1 || id === 2 ? 'Lith0' : null);
  const rows = [
    row({ event_unix: 100, price_native: 5 }),
    row({ event_unix: 200, price_native: 7, token_id: 2 }),                       // the anchor
    row({ event_unix: 300, price_native: 9, is_wash: 1 }),                        // wash
    row({ event_unix: 400, price_native: 0.3 }),                                  // under 2x the floor
    row({ event_unix: 500, price_native: 12, is_bundle: 1, tx_hash: '0xb' }),     // a bundle order: one seller,
    row({ event_unix: 500, price_native: 12, is_bundle: 1, tx_hash: '0xb', token_id: 3 }), // one price, >= 1.5x
    row({ event_unix: 600, price_native: 20, token_id: 9 }),                      // not a grail
  ];
  const { anchors, skipped } = pickGrailAnchors(rows, groupOf, ownPriceSales);
  assert.deepStrictEqual(anchors.Lith0.sales.map((s) => [s.tokenId, s.price]), [[2, 7], [1, 5]], 'newest first');
  assert.strictEqual(anchors.Lith0.sales[0].floorIndex, 0.2);
  assert.deepStrictEqual(skipped.map((s) => s.why), ['under 2x the floor']);
});

test('the last 3 sales set the value, averaged; a 4th older one is dropped', () => {
  const row = (o) => ({ token_id: 1, event_ts: '2026-01-01T00:00:00Z', side: 'BID', floor_at_sale: 0.2, mode: 'Terrain',
    zone: 'Holo', is_wash: 0, is_bundle: 0, tx_hash: `0x${o.event_unix}`, seller: '0xa', ...o });
  const rows = [100, 200, 300, 400].map((t, i) => row({ event_unix: t, price_native: [99, 6, 9, 12][i] }));
  const { anchors } = pickGrailAnchors(rows, () => 'Lith0', ownPriceSales);
  assert.deepStrictEqual(anchors.Lith0.sales.map((s) => s.price), [12, 9, 6]);
  const v = grailValue(anchors.Lith0, base, 0.2, 1.18);
  near(v.off, 9, 'the average of 12, 9 and 6 at an unchanged floor');
  assert.strictEqual(v.each.length, 3);
  const mixed = grailValue({ group: 'Lith0', sales: [
    { price: 10, side: 'BID', floorIndex: 0.2, zone: 'x', mode: 'Terrain' },
    { price: 10, side: 'BID', floorIndex: 0.1, zone: 'x', mode: 'Terrain' },
  ] }, base, 0.2, 1.18);
  near(mixed.off, (10 + 10 * (0.9 + 0.1 * 2)) / 2, 'each sale moves with the floor since its own date');
});

test('sales before 2023 are left out (bull market); a group can keep fewer than 3', () => {
  const row = (o) => ({ token_id: 1, side: 'ASK', floor_at_sale: 0.3, mode: 'Terrain', zone: 'Holo', is_wash: 0,
    is_bundle: 0, tx_hash: `0x${o.event_unix}`, seller: '0xa', ...o });
  const rows = [
    row({ event_unix: 100, event_ts: '2022-12-23T00:00:00Z', price_native: 95.55 }),
    row({ event_unix: 200, event_ts: '2022-12-24T00:00:00Z', price_native: 135 }),
    row({ event_unix: 300, event_ts: '2024-12-09T00:00:00Z', price_native: 50 }),
  ];
  const { anchors, skipped } = pickGrailAnchors(rows, () => 'Plague', ownPriceSales);
  assert.deepStrictEqual(anchors.Plague.sales.map((s) => s.price), [50]);
  assert.deepStrictEqual(skipped.map((s) => s.why), ['before 2023-01-01', 'before 2023-01-01']);
  const none = pickGrailAnchors(rows.slice(0, 2), () => 'Plague', ownPriceSales);
  assert.strictEqual(none.anchors.Plague, undefined, 'no sale since then: the model prices it');
});

test('a parcel the buyer gave as well is added to the price paid', () => {
  const rows = [{ token_id: 1955, event_unix: 100, event_ts: '2026-06-12T22:47:47Z', price_native: 11, side: 'ASK',
    floor_at_sale: 0.27548, mode: 'Origin Terraform', zone: 'Alto', is_wash: 0, is_bundle: 0, tx_hash: '0xE163', seller: '0xa' }];
  const extras = { '0xe163': { forToken: 1955, tokenId: 2451, value: 1.086, note: 'biome 0 Blossom' } };
  const { anchors } = pickGrailAnchors(rows, () => 'Godmode', ownPriceSales, extras);
  const s = anchors.Godmode.sales[0];
  near(s.price, 12.086); assert.strictEqual(s.paid, 11); assert.strictEqual(s.extra.tokenId, 2451);
  const other = pickGrailAnchors(rows, () => 'Godmode', ownPriceSales, { '0xe163': { ...extras['0xe163'], forToken: 7 } });
  assert.strictEqual(other.anchors.Godmode.sales[0].price, 11, 'only for the parcel it was given for');
});
