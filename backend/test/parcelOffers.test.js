// the maintainer's rule (2026-12-08): no parcel is valued below a WETH bid standing on it.
// These pin down which offers count, and that the floor lifts the estimate.
const test = require('node:test');
const assert = require('node:assert');
const {
  parseTokenSet, normaliseOffer, buildOfferIndex, bestOfferFor, makersOf, OPENSEA_CONDUIT_KEY, WETH,
} = require('../src/parcelOffers');
const { estimateHedonic, applyOfferFloor } = require('../src/hedonicModel');
const { snapshotTraits } = require('../src/snapshotTraits');
const snapshot = require('../src/minted-traits.json');

const TF = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const NOW = 1_800_000_000;
const e18 = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

// A raw OpenSea offer, shaped like /api/v2/offers/collection/terraforms/all.
function offer({ price, maker = '0xAAA', token, traits, encoded, qty = 1, status = 'ACTIVE', currency = 'WETH',
  end = NOW + 3600, conduitKey = OPENSEA_CONDUIT_KEY }) {
  const consideration = token != null
    ? [{ itemType: 2, token: TF, identifierOrCriteria: String(token), startAmount: '1' }]
    : [{ itemType: 4, token: TF, identifierOrCriteria: '123', startAmount: String(qty) }];
  return {
    status,
    price: { currency, value: String(e18(price * qty)) },
    price_per_item: { currency, value: String(e18(price)) },
    remaining_quantity: qty,
    criteria: token != null ? null : { traits: traits || null, encoded_token_ids: encoded ?? '*' },
    protocol_data: { parameters: { offerer: maker, endTime: String(end), conduitKey, offer: [{ token: WETH }], consideration } },
  };
}
const funded = (...makers) => new Map(makers.map(m => [m.toLowerCase(), { weth: 10, allowance: 1e9 }]));

test('token sets: ids and inclusive ranges, collection-wide is null', () => {
  assert.strictEqual(parseTokenSet('*'), null);
  assert.strictEqual(parseTokenSet(''), null);
  assert.deepStrictEqual([...parseTokenSet('7,132:134,9910:9999')].sort((a, b) => a - b), [7, 132, 133, 134, 9910, 9911]);
});

test('item and trait offers count; collection, non-WETH, inactive and foreign-conduit ones do not', () => {
  assert.deepStrictEqual(normaliseOffer(offer({ price: 0.8, token: 984 })).tokens, [984]);
  const t = normaliseOffer(offer({ price: 0.5, traits: [{ type: 'Zone', value: 'Uwo' }], encoded: '6716,6720:6721' }));
  assert.strictEqual(t.scope, 'trait');
  assert.deepStrictEqual(t.tokens, [6716, 6720, 6721]);
  assert.strictEqual(normaliseOffer(offer({ price: 0.19 })), null); // collection-wide: separate path
  assert.strictEqual(normaliseOffer(offer({ price: 0.8, token: 984, currency: 'ETH' })), null);
  assert.strictEqual(normaliseOffer(offer({ price: 0.8, token: 984, status: 'INACTIVE' })), null);
  assert.strictEqual(normaliseOffer(offer({ price: 0.8, token: 984, conduitKey: '0x00' })), null);
});

test('a multi-parcel offer counts per item, not its total', () => {
  const o = normaliseOffer(offer({ price: 0.174, qty: 2, traits: [{ type: 'Mode', value: 'Terrain' }], encoded: '1:10' }));
  assert.ok(Math.abs(o.price - 0.174) < 1e-9);
});

test('only offers the bidder can pay for count', () => {
  const offers = [
    offer({ price: 0.8, token: 984, maker: '0xRICH' }),
    offer({ price: 2.0, token: 984, maker: '0xPOOR' }),     // holds 1 WETH
    offer({ price: 1.5, token: 984, maker: '0xNOAPPROVE' }), // WETH not approved to the conduit
    offer({ price: 3.0, token: 984, maker: '0xRICH', end: NOW - 1 }), // expired
  ];
  const funds = new Map([
    ['0xrich', { weth: 5, allowance: 1e9 }],
    ['0xpoor', { weth: 1, allowance: 1e9 }],
    ['0xnoapprove', { weth: 5, allowance: 0 }],
  ]);
  const { byToken, counts } = buildOfferIndex(offers, funds, NOW);
  assert.strictEqual(bestOfferFor({ byToken }, 984, { now: NOW }).price, 0.8);
  assert.strictEqual(counts.unfunded, 2);
  assert.strictEqual(counts.expired, 1);
});

test('the best offer wins across scopes, and the owner\'s own bid is skipped', () => {
  const offers = [
    offer({ price: 0.5, token: 2353, maker: '0xA' }),
    offer({ price: 0.6, traits: [{ type: 'Zone', value: 'Greysunn' }], encoded: '2353', maker: '0xB' }),
    offer({ price: 0.9, token: 2353, maker: '0xOWNER' }),
  ];
  const index = buildOfferIndex(offers, funded('0xA', '0xB', '0xOWNER'), NOW);
  assert.strictEqual(bestOfferFor(index, 2353, { now: NOW }).price, 0.9);
  const best = bestOfferFor(index, 2353, { now: NOW, owner: '0xOwner' });
  assert.strictEqual(best.price, 0.6);
  assert.strictEqual(best.scope, 'trait');
  assert.strictEqual(bestOfferFor(index, 2353, { now: NOW + 7200 }), null); // all expired by then
  assert.deepStrictEqual(makersOf(offers).sort(), ['0xa', '0xb', '0xowner']);
});

test('a bid above the model is the value; a bid inside the range lifts only the low end; a bid below changes nothing', () => {
  const traits = snapshotTraits(snapshot.find(r => r.tokenId === 984));
  const est = estimateHedonic(traits, 0.2);
  const bid = Math.round((est.on * 2) * 1000) / 1000;
  const lifted = applyOfferFloor(est, bid, { scope: 'item', maker: '0xa' });
  assert.strictEqual(lifted.off, bid);
  assert.strictEqual(lifted.on, bid); // the bid itself, no spread added (the maintainer, 2026-12-08)
  const mid = Math.round(((est.off + est.on) / 2) * 1000) / 1000;
  const inside = applyOfferFloor(est, mid, { scope: 'trait' });
  assert.strictEqual(inside.off, mid);
  assert.strictEqual(inside.on, Math.round(est.on * 1000) / 1000);
  assert.strictEqual(lifted.modelOff, est.off);
  assert.deepStrictEqual(lifted.offerFloorSource, { scope: 'item', maker: '0xa' });
  assert.strictEqual(applyOfferFloor(est, est.off / 2, { scope: 'item' }), est);
  // Two-argument calls (the sales feeds, with the collection bid at the time) are unchanged.
  assert.strictEqual(applyOfferFloor(est, bid).offerFloorSource, undefined);
});
