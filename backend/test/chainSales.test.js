// Sales read from the chain by the sales bot's rules. The fixtures are real receipts,
// cut to their sale events and parcel transfers; each expectation is what the bot posted.
const test = require('node:test');
const assert = require('node:assert');
const { ethers } = require('ethers');
const { salesInReceipt, createChainFeed, TERRAFORMS, TRANSFER_TOPIC } = require('../src/chainSales');
const { createSalesHistory } = require('../src/salesHistory');
const R = require('./fixtures/sale-receipts.json');

const line = (s) => `#${s.tokenId} ${s.price} ${s.currency}${s.paidTokenIds.map((id) => ` + #${id}`).join('')} (take-${s.side})`;
const lines = (r) => salesInReceipt(r).map(line);

test('an offer of WETH and a parcel: the parcel is part of the price', () => {
  assert.deepStrictEqual(lines(R.partExchange), ['#1955 11.5 WETH + #2440 (take-bid)']);
});

test('a listing that asked for WETH and a parcel is a taken listing', () => {
  assert.deepStrictEqual(lines(R.listingForCashAndParcel), ['#8858 3.69 WETH + #317 (take-ask)']);
});

test('a bundle carries the order total on every parcel', () => {
  assert.deepStrictEqual(lines(R.bundle), ['#4075 1.3 WETH (take-bid)', '#6268 1.3 WETH (take-bid)']);
  assert.deepStrictEqual(salesInReceipt(R.bundle)[0].bundleTokenIds, [4075, 6268]);
});

test('one trade written as two orders counts once, at the gross price', () => {
  assert.deepStrictEqual(lines(R.twoOrdersOneTrade), ['#4815 0.232 WETH (take-bid)']);
  assert.deepStrictEqual(lines(R.loanExit), ['#312 0.218 WETH (take-bid)']);
});

test('Blur: a taken listing and an accepted bid, both in ETH', () => {
  assert.deepStrictEqual(lines(R.blurAsk), ['#6762 0.31598 ETH (take-ask)']);
  assert.deepStrictEqual(lines(R.blurBid), ['#2021 0.2 ETH (take-bid)']);
});

test('a swap of parcels with no cash is not a sale', () => {
  assert.deepStrictEqual(lines(R.swapOnly), []);
});

test('a sale event from any other contract is ignored', () => {
  const forged = structuredClone(R.partExchange);
  for (const l of forged.logs) if (l.address.toLowerCase() !== TERRAFORMS) l.address = '0x1111111111111111111111111111111111111111';
  assert.deepStrictEqual(lines(forged), []);
});

// A parcel bought off a listing and sold into an offer in one transaction: the bot
// posts the owner's sale, not the arbitrage.
test('resold on the spot: only the first sale counts', () => {
  const SEAPORT = new ethers.Interface(['event OrderFulfilled(bytes32 orderHash, address indexed offerer, address indexed zone, address recipient, (uint8 itemType, address token, uint256 identifier, uint256 amount)[] offer, (uint8 itemType, address token, uint256 identifier, uint256 amount, address recipient)[] consideration)']);
  const [owner, arb, bidder] = ['0x' + 'a1'.repeat(20), '0x' + 'b2'.repeat(20), '0x' + 'c3'.repeat(20)];
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const tx = '0x' + '7'.repeat(64);
  const e = ethers.parseEther;
  const order = (offerer, recipient, offer, consideration, logIndex) => ({
    ...SEAPORT.encodeEventLog('OrderFulfilled', [ethers.ZeroHash, offerer, ethers.ZeroAddress, recipient, offer, consideration]),
    address: '0x0000000000000068f116a894984e2db1123eb395', transactionHash: tx, logIndex,
  });
  const move = (from, to, logIndex) => ({
    address: TERRAFORMS, topics: [TRANSFER_TOPIC, ethers.zeroPadValue(from, 32), ethers.zeroPadValue(to, 32), ethers.toBeHex(9652, 32)], data: '0x', transactionHash: tx, logIndex,
  });
  const receipt = { transactionHash: tx, from: arb, logs: [
    order(owner, arb, [[2, TERRAFORMS, 9652, 1]], [[0, ethers.ZeroAddress, 0, e('0.2'), owner]], 1), move(owner, arb, 2),
    order(bidder, arb, [[1, WETH, 0, e('0.21')]], [[2, TERRAFORMS, 9652, 1, bidder]], 3), move(arb, bidder, 4),
  ] };
  const [s, ...rest] = salesInReceipt(receipt);
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(line(s), '#9652 0.2 ETH (take-ask)');
  assert.deepStrictEqual([s.seller, s.buyer], [owner, arb]);
});

const quiet = { log() {}, warn() {} };
const chain = (receipts, { failLogs = 0 } = {}) => {
  const byTx = new Map(receipts.map((r) => [r.transactionHash, r]));
  return {
    provider: () => ({
      getBlockNumber: async () => 1_000,
      getTransactionReceipt: async (tx) => byTx.get(tx) ?? null,
      getBlock: async () => ({ timestamp: 5_000 }),
    }),
    fetchLogs: async () => { if (failLogs-- > 0) throw new Error('refused'); return [...byTx.keys()].map((transactionHash) => ({ transactionHash })); },
    log: quiet,
  };
};

test('the feed is ready once every transaction since the export is read, and not before', async () => {
  const bad = createChainFeed(chain([R.partExchange], { failLogs: 1 }));
  await bad.start(900);
  assert.strictEqual(bad.sales().ready, false);
  await bad.start(900);
  assert.deepStrictEqual([bad.sales().ready, bad.sales().sales.length], [true, 1]);

  const none = createChainFeed(chain([]));
  await none.start(NaN);   // an export from before the chain block was recorded
  assert.strictEqual(none.sales().ready, false);
});

test('a transaction seen before its receipt exists is read on the next call', async () => {
  const receipts = [];
  const opts = chain(receipts);
  const feed = createChainFeed({ ...opts, provider: () => ({ ...opts.provider(), getTransactionReceipt: async (tx) => receipts.find((r) => r.transactionHash === tx) ?? null }) });
  await feed.start(900);
  await feed.add([R.partExchange.transactionHash]);
  assert.deepStrictEqual(feed.stats(), { ready: true, sales: 0, pending: 1 });
  receipts.push(R.partExchange);
  await feed.add([]);
  assert.deepStrictEqual(feed.stats(), { ready: true, sales: 1, pending: 0 });
});

// The page: what the bot says, plus our own grading.
const TRAITS = {
  1955: { tokenId: 1955, zone: 'Alto', level: 17, biome: 69, chroma: 'Flow', mode: 'Origin Daydream', specialType: 'X-Seed', isGodmode: true },
  2440: { tokenId: 2440, zone: 'Holo', level: 9, biome: 12, chroma: 'Flow', mode: 'Terrain' },
  4075: { tokenId: 4075, zone: 'Gemina', level: 15, biome: 60, chroma: 'Hyper', mode: 'Terrain' },
  6268: { tokenId: 6268, zone: '[DARK]', level: 11, biome: 8, chroma: 'Pulse', mode: 'Terrain' },
};
const page = (rows, chainSales) => createSalesHistory({
  history: { currencies: ['ETH', 'WETH', 'BETH'], kinds: ['single', 'sweep', 'bundle'], addresses: ['0xa', '0xb'], rows },
  floorIndex: { days: { '1970-01-01': 0.2 } },
  getSnapshotTraits: (id) => TRAITS[id] ?? null,
  floorHistory: () => [],
  chainSales,
});
const fed = (...receipts) => () => ({ ready: true, version: 1, sales: receipts.flatMap((r) => salesInReceipt(r)).map((s) => ({ ...s, unix: 5_000 })) });

test('a sale reads the same from the live feed and from the next export', () => {
  const tx = R.partExchange.transactionHash;
  const live = page([[1_000, 4075, 0.2, 0, 1, 0, 0, 1, '0x01']], fed(R.partExchange)).query({}).sales[0];
  const exported = page([[5_000, 1955, 11.5, 1, 1, 0, 0, 1, tx, null, { paid: [2440] }]]).query({}).sales[0];
  for (const s of [live, exported]) {
    assert.deepStrictEqual([s.tokenId, s.displayPrice, s.currency, s.side, s.paidWith], [1955, 11.5, 'WETH', 'bid', { tokenIds: [2440], otherNfts: 0 }]);
  }
  assert.strictEqual(live.vsReference, exported.vsReference);
  // Graded on the cash and the parcel together.
  assert.ok(live.paidValue > 0);
  assert.ok(Math.abs(live.vsReference - ((11.5 + live.paidValue) / live.reference - 1)) < 1e-9);
});

test('a bundle shows the order total on each parcel and our share beside it', () => {
  const { sales, summary } = page([[1_000, 4075, 0.2, 0, 1, 0, 0, 1, '0x01']], fed(R.bundle)).query({ limit: 2 });
  assert.deepStrictEqual(sales.map((s) => [s.tokenId, s.displayPrice, s.legs, s.bundleWith]), [[6268, 1.3, 2, [4075]], [4075, 1.3, 2, [6268]]]);
  assert.ok(Math.abs(sales[0].salePrice + sales[1].salePrice - 1.3) < 1e-5);
  assert.ok(Math.abs(summary.volume - 1.5) < 1e-9, 'the order counts once');
});

test('once the chain has been read, OpenSea’s feed is not used', () => {
  const opensea = { fetchedAt: 1, sales: [{ txHash: '0x09', tokenId: 4075, salePrice: 9, currency: 'ETH', closingDate: 6_000, traits: TRAITS[4075] }] };
  const rows = [[1_000, 4075, 0.2, 0, 1, 0, 0, 1, '0x01']];
  assert.strictEqual(page(rows, fed(R.partExchange)).query({}, opensea).sales[0].tokenId, 1955);
  assert.strictEqual(page(rows, () => ({ ready: false, version: 0, sales: [] })).query({}, opensea).sales[0].salePrice, 9);
});

test('a listing priced in WETH stays a taken listing, and Blur ETH reads as ETH', () => {
  const sales = page([
    [1_000, 4075, 3.69, 1, 1, 0, 0, 1, '0x01', null, { side: 'ask', paid: [6268] }],
    [2_000, 6268, 0.2, 2, 1, 0, 0, 1, '0x02'],
  ]).query({}).sales;
  assert.deepStrictEqual(sales.map((s) => [s.currency, s.side]), [['ETH', 'bid'], ['WETH', 'ask']]);
});

test('a provider that caps its batches is answered in slices, not read as a block-range refusal', async () => {
  const { rpcOnce, isRangeTooWideError } = require('../../sales database/build_dream_history');
  const refusal = 'Batch of more than 3 requests are not allowed on free plan';
  const sizes = [];
  const real = global.fetch;
  global.fetch = async (url, { body }) => {
    const batch = JSON.parse(body);
    sizes.push(batch.length);
    if (batch.length > 3) return new Response(JSON.stringify([{ id: 0, error: { message: refusal, code: 31 } }]), { status: 400 });
    return new Response(JSON.stringify(batch.map(({ id }) => ({ id, result: id * 10 }))));
  };
  try {
    const batch = Array.from({ length: 7 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'm', params: [] }));
    const out = await rpcOnce('https://capped.invalid', batch);
    assert.deepEqual(out.map((r) => r.result), [0, 10, 20, 30, 40, 50, 60]);
    assert.deepEqual(sizes, [7, 3, 3, 1]);
  } finally {
    global.fetch = real;
  }
  // an answer that is not a list, or holds a refusal, goes to the next provider
  for (const answer of [{ message: 'busy' }, [{ id: 0, result: 1 }], [{ id: 0, result: 1 }, { id: 1, error: { message: 'busy' } }]]) {
    global.fetch = async () => new Response(JSON.stringify(answer));
    await assert.rejects(rpcOnce('https://odd.invalid', [{ id: 0 }, { id: 1 }]), /busy|answered with/);
  }
  global.fetch = real;
  assert.equal(isRangeTooWideError(new Error(refusal)), false);
  assert.equal(isRangeTooWideError(new Error('query returned more than 10000 results')), true);
});
