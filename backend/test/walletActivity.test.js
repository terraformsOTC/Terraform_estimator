'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TERRAFORMS_ADDRESS,
  ZERO_ADDRESS,
  parseTokenId,
  parseOpenSeaOrderEvent,
  mergeWalletActivity,
} = require('../src/walletActivity');

const ME = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test('parseTokenId accepts decimal and hex minted Terraforms ids (1..9911)', () => {
  assert.equal(parseTokenId('4768'), 4768);
  assert.equal(parseTokenId('0x00000000000000000000000000000000000000000000000000000000000012a0'), 4768);
  assert.equal(parseTokenId('0'), null);
  assert.equal(parseTokenId('9912'), null);
  assert.equal(parseTokenId(null), null);
});

test('parseOpenSeaOrderEvent keeps Terraforms listings and offers, drops other contracts', () => {
  const tfListing = parseOpenSeaOrderEvent({
    event_type: 'order',
    order_type: 'listing',
    order_hash: '0xlist1',
    event_timestamp: 1700000100,
    expiration_date: 1700100000,
    maker: ME,
    asset: { contract: TERRAFORMS_ADDRESS, identifier: '4768' },
    payment: { quantity: '500000000000000000', decimals: 18, symbol: 'ETH' },
  }, ME);
  assert.equal(tfListing.type, 'listing');
  assert.equal(tfListing.tokenId, 4768);
  assert.equal(tfListing.price, 0.5);
  assert.equal(tfListing.currency, 'ETH');

  // Another collection's listing is ignored.
  assert.equal(parseOpenSeaOrderEvent({
    event_type: 'order',
    order_type: 'listing',
    maker: ME,
    asset: { contract: '0x1111111111111111111111111111111111111111', identifier: '1' },
    payment: { quantity: '1000000000000000000', decimals: 18, symbol: 'ETH' },
  }, ME), null);

  // Terraforms trait offer parses per-item WETH price and trait label.
  const traitOffer = parseOpenSeaOrderEvent({
    event_type: 'order',
    order_type: 'trait_offer',
    order_hash: '0xtrait1',
    event_timestamp: 1700000200,
    maker: ME,
    quantity: 2,
    criteria: { collection: { slug: 'terraforms' }, trait: { type: 'Zone', value: 'Alto' } },
    payment: { quantity: '1000000000000000000', decimals: 18, symbol: 'WETH' },
  }, ME);
  assert.equal(traitOffer.type, 'offer');
  assert.equal(traitOffer.scope, 'trait');
  assert.equal(traitOffer.scopeLabel, 'Zone: Alto');
  assert.equal(traitOffer.price, 0.5);
  assert.equal(traitOffer.tokenId, null);

  // Non-Terraforms trait offer is ignored.
  assert.equal(parseOpenSeaOrderEvent({
    event_type: 'order',
    order_type: 'trait_offer',
    maker: ME,
    criteria: { collection: { slug: 'cryptopunks' }, trait: { type: 'Type', value: 'Alien' } },
    payment: { quantity: '1000000000000000000', decimals: 18, symbol: 'WETH' },
  }, ME), null);
});

test('mergeWalletActivity merges all 6 event types, dedupes sales vs transfers, and marks active orders', () => {
  const traitsById = {
    10: { zone: 'Alto', biome: 12, level: 19, chroma: 'Flow', mode: 'Terrain' },
    20: { zone: 'Holo', biome: 44, level: 14, chroma: 'Pulse', mode: 'Terrain' },
    30: { zone: 'Warp', biome: 56, level: 8, chroma: 'Flow', mode: 'Daydream' },
  };
  const { events, counts } = mergeWalletActivity({
    wallets: [ME],
    sales: [
      { eventId: '0xbuy1:10', txHash: '0xbuy1', tokenId: 10, salePrice: 0.85, displayPrice: 0.85, currency: 'WETH', side: 'bid', closingDate: 5000, seller: OTHER, winner: ME },
      { eventId: '0xsell1:20', txHash: '0xsell1', tokenId: 20, salePrice: 0.30, displayPrice: 0.30, currency: 'ETH', side: 'ask', closingDate: 4000, seller: ME, winner: OTHER },
    ],
    transfers: [
      // Same txHash:tokenId as buy1 -> must NOT appear as a duplicate transfer.
      { hash: '0xBUY1', from: OTHER, to: ME, erc721TokenId: '0xa', metadata: { blockTimestamp: '1970-01-01T01:23:20.000Z' } },
      // Mint from 0x0.
      { hash: '0xmint1', from: ZERO_ADDRESS, to: ME, erc721TokenId: '0x1e', metadata: { blockTimestamp: '1970-01-01T00:16:40.000Z' } },
      // Outgoing wallet-to-wallet transfer (not a sale).
      { hash: '0xxfer1', from: ME, to: OTHER, erc721TokenId: '0x1e', metadata: { blockTimestamp: '1970-01-01T00:50:00.000Z' } },
    ],
    orderEvents: [
      { id: 'os:list:1', type: 'listing', tokenId: 10, price: 1.2, currency: 'ETH', scope: 'item', scopeLabel: null, from: ME, to: null, wallet: ME, timestamp: 6000, orderHash: '0xlist1' },
      // An order from someone else must be ignored.
      { id: 'os:offer:other', type: 'offer', tokenId: 10, price: 0.9, currency: 'WETH', scope: 'item', scopeLabel: null, from: OTHER, to: null, wallet: ME, timestamp: 5500, orderHash: '0xother' },
    ],
    activeListings: [
      { tokenId: 10, listedPrice: 1.2, listedAt: 6000, owner: ME },
    ],
    activeOffers: [
      { price: 0.45, maker: ME, scope: 'trait', traits: 'Zone: Alto', tokens: [10, 20, 30], expires: 9999999999, placed: 7000 },
    ],
    getTraits: (id) => traitsById[id] || null,
    nowSec: 8000,
  });

  assert.deepEqual(counts, { all: 6, buy: 1, sell: 1, listing: 1, offer: 1, mint: 1, transfer: 1 });
  assert.deepEqual(events.map((e) => e.type), ['offer', 'listing', 'buy', 'sell', 'transfer', 'mint']);
  assert.equal(events.find((e) => e.type === 'listing').active, true);
  assert.equal(events.find((e) => e.type === 'offer').active, true);
  assert.equal(events.find((e) => e.type === 'offer').scopeLabel, 'Zone: Alto');
  assert.equal(events.find((e) => e.type === 'transfer').direction, 'out');
  assert.equal(events.find((e) => e.type === 'mint').tokenId, 30);
});
