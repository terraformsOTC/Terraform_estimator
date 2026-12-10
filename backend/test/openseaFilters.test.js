'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WETH,
  OPENSEA_CONDUIT_KEY,
  normaliseCollectionOffer,
  collectionMakersOf,
  bestCollectionOffer,
  parseOpenSeaListing,
} = require('../src/parcelOffers');
const { isRateLimitError, isRangeTooWideError } = require('../../sales database/build_dream_history');

const TERRAFORMS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const MAKER_A = '0x1111111111111111111111111111111111111111';
const MAKER_B = '0x2222222222222222222222222222222222222222';
const NOW = 1_800_000_000;

function mkCollectionOffer({
  priceEth = 0.25,
  qty = 1,
  remainingQty = qty,
  maker = MAKER_A,
  conduitKey = OPENSEA_CONDUIT_KEY,
  endTime = NOW + 3600,
  currency = 'WETH',
  status = 'ACTIVE',
  criteria = {},
  pricePerItem = null,
} = {}) {
  const totalWei = BigInt(Math.round(priceEth * qty * 1e6)) * 1_000_000_000_000n;
  return {
    status,
    remaining_quantity: remainingQty,
    price: { currency, value: totalWei.toString() },
    ...(pricePerItem != null ? { price_per_item: { value: (BigInt(Math.round(pricePerItem * 1e6)) * 1_000_000_000_000n).toString() } } : {}),
    criteria,
    protocol_data: {
      parameters: {
        offerer: maker,
        conduitKey,
        endTime: String(endTime),
        offer: [{ token: WETH }],
        consideration: [{ itemType: 4, token: TERRAFORMS, startAmount: String(qty) }],
      },
    },
  };
}

test('collection offers: normalises per-item price and rejects trait/token/wrong-conduit/expired/unfunded', () => {
  const good = mkCollectionOffer({ priceEth: 0.2, qty: 5, maker: MAKER_A });
  assert.equal(normaliseCollectionOffer(good).price, 0.2);

  // Wrong conduit, trait-scoped, token-scoped, non-WETH are all rejected.
  assert.equal(normaliseCollectionOffer(mkCollectionOffer({ conduitKey: '0x' + '00'.repeat(32) })), null);
  assert.equal(normaliseCollectionOffer(mkCollectionOffer({ criteria: { traits: [{ type: 'Zone', value: 'Alto' }] } })), null);
  assert.equal(normaliseCollectionOffer(mkCollectionOffer({ criteria: { encoded_token_ids: '1,2,3' } })), null);
  assert.equal(normaliseCollectionOffer(mkCollectionOffer({ currency: 'USDC' })), null);

  // Solvency and expiry filtering
  const unfundedHigh = mkCollectionOffer({ priceEth: 0.9, maker: MAKER_B });
  const expiredHigh = mkCollectionOffer({ priceEth: 0.8, maker: MAKER_A, endTime: NOW - 10 });
  const offers = [unfundedHigh, expiredHigh, good];

  assert.deepEqual(collectionMakersOf(offers, NOW).sort(), [MAKER_A, MAKER_B]);
  const funds = new Map([
    [MAKER_A, { weth: 0.5, allowance: 0.5 }],
    [MAKER_B, { weth: 0.1, allowance: 1.0 }], // cannot cover 0.9 WETH
  ]);
  assert.equal(bestCollectionOffer(offers, funds, NOW), 0.2);
});

test('parseOpenSeaListing: accepts single ETH/WETH Terraforms and rejects bundles, USDC, wrong contracts', () => {
  const mkListing = ({ tokenId = 123, currency = 'ETH', decimals = 18, value = '300000000000000000', offerCount = 1, token = TERRAFORMS } = {}) => ({
    price: { current: { currency, decimals, value } },
    protocol_data: {
      parameters: {
        offerer: MAKER_A,
        startTime: '1700000000',
        offer: Array.from({ length: offerCount }, (_, i) => ({ token, identifierOrCriteria: String(tokenId + i) })),
      },
    },
  });

  const eth = parseOpenSeaListing(mkListing());
  assert.equal(eth.tokenId, 123);
  assert.equal(eth.listedPrice, 0.3);

  const weth = parseOpenSeaListing(mkListing({ currency: 'WETH' }));
  assert.equal(weth.listedPrice, 0.3);

  // Must reject stablecoin listings, bundles, unminted IDs, and other contracts.
  assert.equal(parseOpenSeaListing(mkListing({ currency: 'USDC', decimals: 6, value: '500000000' })), null);
  assert.equal(parseOpenSeaListing(mkListing({ offerCount: 2 })), null);
  assert.equal(parseOpenSeaListing(mkListing({ tokenId: 9912 })), null);
  assert.equal(parseOpenSeaListing(mkListing({ token: '0x000000000000000000000000000000000000dead' })), null);
});

test('build_dream_history error classifiers separate rate limits from block-range refusals', () => {
  const rateLimits = [
    Object.assign(new Error('HTTP 429: too many requests from this address'), { status: 429 }),
    new Error('too many requests from this address'),
    new Error('rate limit exceeded'),
    Object.assign(new Error('limit'), { rpc: { code: -32005 } }),
  ];
  for (const e of rateLimits) {
    assert.equal(isRateLimitError(e), true, `expected rate limit: ${e.message}`);
    assert.equal(isRangeTooWideError(e), false, `rate limit must never trigger tooWide: ${e.message}`);
  }

  const tooWide = [
    new Error('query returned more than 10000 results'),
    new Error('eth_getLogs block range exceeds 50000'),
    new Error('Log response size exceeded'),
  ];
  for (const e of tooWide) {
    assert.equal(isRateLimitError(e), false, `range error is not rate limit: ${e.message}`);
    assert.equal(isRangeTooWideError(e), true, `expected tooWide: ${e.message}`);
  }
});
