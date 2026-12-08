// The ultra-rare types valued from their latest sale (the maintainer, 2026-12-08; grails.js).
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
  assert.strictEqual(anchors.Lith0.tokenId, 2);
  assert.strictEqual(anchors.Lith0.price, 7);
  assert.strictEqual(anchors.Lith0.floorIndex, 0.2);
  assert.deepStrictEqual(skipped.map((s) => s.why), ['under 2x the floor']);
});
