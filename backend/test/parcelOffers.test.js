// The maintainer's rule (2026-12-08): no parcel is valued below a WETH bid standing on it.
// These pin down which offers count, and that the floor lifts the estimate.
const test = require('node:test');
const assert = require('node:assert');
const {
  parseTokenSet, normaliseOffer, buildOfferIndex, bestOfferFor, makersOf, rankParcelOffers, withMakerNames, OPENSEA_CONDUIT_KEY, WETH,
} = require('../src/parcelOffers');
const { estimateHedonic, applyOfferFloor } = require('../src/hedonicModel');
const { snapshotTraits } = require('../src/snapshotTraits');
const snapshot = require('../src/minted-traits.json');

const TF = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const NOW = 1_800_000_000;
const e18 = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

// A raw OpenSea offer, shaped like /api/v2/offers/collection/terraforms/all.
function offer({ price, maker = '0xAAA', token, traits, encoded, qty = 1, status = 'ACTIVE', currency = 'WETH',
  end = NOW + 3600, conduitKey = OPENSEA_CONDUIT_KEY, start = NOW - 60 }) {
  const consideration = token != null
    ? [{ itemType: 2, token: TF, identifierOrCriteria: String(token), startAmount: '1' }]
    : [{ itemType: 4, token: TF, identifierOrCriteria: '123', startAmount: String(qty) }];
  return {
    status,
    price: { currency, value: String(e18(price * qty)) },
    price_per_item: { currency, value: String(e18(price)) },
    remaining_quantity: qty,
    criteria: token != null ? null : { traits: traits || null, encoded_token_ids: encoded ?? '*' },
    protocol_data: { parameters: { offerer: maker, startTime: String(start), endTime: String(end), conduitKey, offer: [{ token: WETH }], consideration } },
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

test('/offers ranks each parcel once by its best offer, three ways, without the owner\'s own bid', () => {
  const offers = [
    offer({ price: 2.0, token: 10, maker: '0xA', start: NOW - 9000 }),
    offer({ price: 0.9, token: 11, maker: '0xOWNER', start: NOW - 10 }),          // the owner's: skipped
    offer({ price: 0.4, token: 11, maker: '0xB', start: NOW - 5000 }),
    offer({ price: 0.5, traits: [{ type: 'Zone', value: 'Uwo' }], encoded: '12:13', maker: '0xC', start: NOW - 100 }),
  ];
  const index = buildOfferIndex(offers, funded('0xA', '0xB', '0xC', '0xOWNER'), NOW);
  assert.strictEqual(index.byToken.get(10)[0].placed, NOW - 9000);
  const models = { 10: 4.0, 11: 0.2, 12: 0.5, 13: null };
  const opts = { now: NOW, ownerOf: (id) => (id === 11 ? '0xowner' : null), modelFor: (id) => models[id] };
  const { rows, parcels } = rankParcelOffers(index, opts);
  assert.strictEqual(parcels, 4);
  assert.deepStrictEqual(rows.map(r => [r.tokenId, r.offer.price]), [[10, 2.0], [12, 0.5], [13, 0.5], [11, 0.4]]);
  assert.strictEqual(rows.find(r => r.tokenId === 11).vsModel, 1);            // 0.4 on a 0.2 model: +100%
  assert.strictEqual(rows.find(r => r.tokenId === 13).vsModel, null);         // no model: no ratio
  // Each list keeps its own top `limit`: with one row each, the highest offer,
  // the highest against the model and the newest all survive.
  const one = rankParcelOffers(index, { ...opts, limit: 1 });
  assert.deepStrictEqual(one.rows.map(r => r.tokenId).sort(), [10, 11, 12].sort());
});

test('a bid above the model is the value; a bid inside the range lifts only the low end; a bid below changes nothing', () => {
  const traits = snapshotTraits(snapshot.find(r => r.tokenId === 984));
  const est = estimateHedonic(traits, 0.2);
  const bid = Math.round((est.on * 2) * 1000) / 1000;
  const lifted = applyOfferFloor(est, bid, { scope: 'item', maker: '0xa' });
  assert.strictEqual(lifted.off, bid);
  assert.strictEqual(lifted.on, bid); // the bid itself, no spread added (2026-12-08)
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

// ─── the bid on a parcel when it sold (saleBids.js) ─────────────────────────
const { createLiveBidHistory, createSaleBidLookup } = require('../src/saleBids');

test('sale bids: the export first, then the live offer book; seller and gaps excluded', () => {
  const live = createLiveBidHistory();
  const book = (offers) => ({ offers });
  live.record(book([{ price: 0.9, maker: '0xSELLER', scope: 'item', expires: 0, tokens: [7] }, { price: 0.5, maker: '0xb', scope: 'trait', expires: 0, tokens: [7, 8] }]), 1000);
  live.record(book([{ price: 0.6, maker: '0xc', scope: 'item', expires: 0, tokens: [7] }]), 1300);
  live.record(book([]), 1600);
  const lookup = createSaleBidLookup({ builtThrough: 900, bids: { '0xabc:7': [4, 'item', '0x0506'] } }, live);
  assert.deepStrictEqual(lookup({ txHash: '0xABC', tokenId: 7, closingDate: 800, seller: '0xs' }), { price: 4, scope: 'item', maker: '0x0506' });
  assert.strictEqual(lookup({ txHash: '0xdef', tokenId: 7, closingDate: 850, seller: '0xs' }), null, 'covered by the export: no bid then');
  assert.strictEqual(lookup({ txHash: '0x1', tokenId: 7, closingDate: 1100, seller: '0xseller' }).price, 0.5, "the seller's own offer is skipped");
  assert.strictEqual(lookup({ txHash: '0x2', tokenId: 7, closingDate: 1400, seller: '0xs' }).price, 0.6);
  assert.strictEqual(lookup({ txHash: '0x3', tokenId: 7, closingDate: 1700, seller: '0xs' }), null, 'the offers went');
  assert.strictEqual(lookup({ txHash: '0x4', tokenId: 7, closingDate: 1600 + 16 * 60, seller: '0xs' }), null);
});

test('a taken listing is graded against the bid on its parcel when above model; an accepted WETH offer is graded against the model itself (2026-12-22)', async () => {
  const { createSalesHistory } = require('../src/salesHistory');
  const T = { tokenId: 850, zone: '[MENU]', level: 11, biome: 30, chroma: 'Flow', mode: 'Terrain',
    specialType: null, isOneOfOne: false, isGodmode: false, isS0: false };
  const make = (currencyIndex, parcelBidAt) => createSalesHistory({
    history: { version: 1, columns: [], currencies: ['ETH', 'WETH'], kinds: ['single'], addresses: ['0xb', '0xs'],
      rows: [[1792505531, 850, 0.9, currencyIndex, 1, 0, 0, 1, '0x434d']] },
    floorIndex: { days: {} },
    getSnapshotTraits: (id) => (id === 850 ? T : null),
    floorHistory: () => [{ ts: 1792500000, floor: 0.28085, bid: 0.27 }],
    parcelBidAt,
  }).query({}).sales[0];
  const bidLookup = (sale) => (sale.txHash === '0x434d' ? { price: 0.9, scope: 'item' } : null);
  const rawModel = estimateHedonic(T, 0.28085, { floorBasis: 'live' }).on;
  assert.ok(rawModel < 0.9);
  // Taken listing (ETH, side=ask): offer floor applies so listing and sale agree.
  const askWithBid = make(0, bidLookup);
  assert.strictEqual(askWithBid.estimate, 0.9);
  assert.strictEqual(askWithBid.reference, 0.9);
  assert.strictEqual(askWithBid.vsReference, 0);
  // Accepted WETH offer (side=bid): graded against the model itself, not the bid that filled (#4768).
  const bidSale = make(1, bidLookup);
  assert.strictEqual(bidSale.estimate, rawModel);
  assert.strictEqual(bidSale.reference, rawModel);
  assert.ok(bidSale.vsReference > 0, 'a WETH offer above the model must show its premium over the model, not 0%');
});

// The maintainer's rule as an invariant (2026-12-08): "if model value higher than highest WETH
// bid, model value; if WETH bid is higher than model value, state WETH bid value".
// Each end of the range is max(model, bid), with nothing added on top.
test('the value rule holds on every end of every range: max(model, bid), no spread on top', () => {
  const rows = Object.values(snapshot);
  const r3 = x => Math.round(x * 1000) / 1000;
  let lifted = 0;
  for (let i = 0; i < 300; i++) {
    const row = rows[(i * 31) % rows.length];
    const est = estimateHedonic(snapshotTraits(row), 0.2);
    if (!est || !(est.on > 0)) continue;
    const bid = r3(est.on * (0.3 + (i % 13) * 0.15));
    const out = applyOfferFloor(est, bid, { scope: 'collection' });
    assert.ok(Math.abs(out.off - r3(Math.max(est.off, bid))) < 0.0011, `#${row.tokenId} low end`);
    assert.ok(Math.abs(out.on - r3(Math.max(est.on, bid))) < 0.0011, `#${row.tokenId} high end`);
    if (bid > est.off) lifted++;
  }
  assert.ok(lifted > 50);
});

test('/offers names each bidder: ENS first, else OpenSea, else the address alone', () => {
  const row = (maker, makerEns = null) => ({ tokenId: 1, offer: { maker, makerEns, price: 1 } });
  const value = { parcels: [row('0xaa'), row('0xbb'), row('0xcc'), row('0xdd', 'held.eth')], floor: 0.2 };
  const asked = [];
  const names = (addrs) => {
    asked.push(...addrs);
    return {
      '0xaa': { ens: 'a.eth', openSea: null },
      '0xbb': { ens: null, openSea: 'bee' },
      '0xcc': { ens: null, openSea: null },
    };
  };
  const out = withMakerNames(value, names);
  assert.deepStrictEqual(out.parcels.map((p) => [p.offer.makerEns, p.offer.makerOpenSea]),
    [['a.eth', null], [null, 'bee'], [null, null], ['held.eth', null]]);
  assert.deepStrictEqual(asked, ['0xaa', '0xbb', '0xcc', '0xdd']);
  assert.strictEqual(value.parcels[1].offer.makerOpenSea, undefined, 'the memoised rows are not changed');
  assert.strictEqual(out.floor, 0.2);
});

test('/offers names each owner alongside the bidder: ENS first, else OpenSea, else address', () => {
  const value = {
    parcels: [
      { tokenId: 1, owner: '0x11', ownerEns: null, offer: { maker: '0xaa', makerEns: null, price: 1 } },
      { tokenId: 2, owner: '0x22', ownerEns: null, offer: { maker: '0xbb', makerEns: null, price: 1 } },
      { tokenId: 3, owner: null, ownerEns: null, offer: { maker: '0xcc', makerEns: null, price: 1 } },
    ],
    floor: 0.2,
  };
  const names = () => ({
    '0xaa': { ens: 'a.eth', openSea: null },
    '0x11': { ens: 'owner1.eth', openSea: 'os1' },
    '0x22': { ens: null, openSea: 'os2' },
  });
  const out = withMakerNames(value, names);
  assert.deepStrictEqual(out.parcels.map((p) => [p.ownerEns, p.ownerOpenSea]),
    [['owner1.eth', null], [null, 'os2'], [null, null]]);
  assert.strictEqual(value.parcels[0].ownerOpenSea, undefined, 'memoised rows are not mutated');
});
