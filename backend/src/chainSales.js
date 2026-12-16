// Terraforms sales read from the chain, by the sales bot's rules.
//
// 2026-12-16: the bot and the sales page must hold the same sales and say the same
// about them. The bot reads the chain. This site read OpenSea's sale events, which
// list a trade paid partly in parcels as a transfer (#1955 for 11.5 WETH + #2440 was
// missing) and split a bundle order's price evenly between its parcels. This follows
// the bot's decoder (seaportSalesFeed.ts in d347h/hypercastle-bot, AGPL-3.0); change
// the two together. "sales database/chain_sales.js --check" compares them.
//
//   - Only Seaport and Blur's exchange may report a sale; any contract can emit a copy
//     of their events.
//   - Whoever pays the currency is the buyer, and what they receive is what sold.
//     Parcels or other NFTs the buyer hands over as well are part of the price. A swap
//     with no currency has no price and is not a sale.
//   - One order for several parcels is a bundle: one price, the order's total.
//   - A parcel counts once per transaction: the gross price when one trade is written
//     as two orders, the owner's own sale when it is resold on the spot.

const { ethers } = require('ethers');

const TERRAFORMS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const ZERO = '0x0000000000000000000000000000000000000000';
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

const SEAPORT = new ethers.Interface([
  'event OrderFulfilled(bytes32 orderHash, address indexed offerer, address indexed zone, address recipient, (uint8 itemType, address token, uint256 identifier, uint256 amount)[] offer, (uint8 itemType, address token, uint256 identifier, uint256 amount, address recipient)[] consideration)',
]);
const ORDER_FULFILLED_TOPIC = SEAPORT.getEvent('OrderFulfilled').topicHash;
const SEAPORT_ADDRESSES = new Set([
  '0x0000000000000068f116a894984e2db1123eb395', // 1.6
  '0x00000000000000adc04c56bf30ac9d3c0aaf14dc', // 1.5
  '0x00000000000001ad428e4906ae43d8f9852d0dd6', // 1.4
  '0x00000000006c3852cbef3e08e8df289169ede581', // 1.1
]);
// Blur packs each field: word1 = tokenId << 168 | listing index << 160 | trader,
// word2 = side << 248 | price << 160 | collection.
const BLUR_TOPICS = new Set([
  '0x1d5e12b51dee5e4d34434576c3fb99714a85f57b0fd546ada4b0bddd736d12b2', // Execution721Packed
  '0x7dc5c0699ac8dd5250cbe368a2382418940bcd97927fe993cea908b183e0c8c9', // Execution721TakerFeePacked
  '0x0fcf17fac114131b10f37b183c6a733971a5cd2ef0d0b3f01e2f7b2a1e5e08b1', // Execution721MakerFeePacked
]);
const BLUR_EXCHANGE = '0xb2ecfe4e4d61f8790bbb9de2d1259b9e2410cea5';
const MASK_160 = (1n << 160n) - 1n;
const MASK_88 = (1n << 88n) - 1n;

const lower = (a) => String(a || '').toLowerCase();
const isNft = (i) => i.itemType === 2 || i.itemType === 3;
const isCurrency = (i) => i.itemType === 0 || i.itemType === 1;
const nftKey = (i) => `${i.token}:${i.id}`;
const symbolOf = (token) => (token === ZERO ? 'ETH' : token === WETH ? 'WETH' : '');
const topicAddress = (t) => (typeof t === 'string' && t.length >= 42 ? `0x${t.slice(-40)}`.toLowerCase() : null);

function decodeOrder(log) {
  let args;
  try { args = SEAPORT.parseLog({ topics: log.topics, data: log.data }).args; } catch { return []; }
  const item = (i) => ({ itemType: Number(i.itemType), token: lower(i.token), id: i.identifier.toString(), amount: i.amount });
  const offer = args.offer.map(item);
  const consideration = args.consideration.map(item);

  // matchAdvancedOrders writes what the maker gives twice: in the offer, and again in
  // the consideration, routed on to the taker. Only what is in the consideration and
  // not in the offer is something the maker receives.
  const given = offer.filter(isNft);
  const givenKeys = new Set(given.map(nftKey));
  const received = consideration.filter(isNft).filter((i) => !givenKeys.has(nftKey(i)));
  const offeredCurrency = offer.filter(isCurrency);
  const side = offeredCurrency.length > 0 ? 'bid' : 'ask';
  const sold = side === 'ask' ? given : received;
  const paidNfts = side === 'ask' ? received : given;
  const currencyItems = side === 'ask' ? consideration.filter(isCurrency) : offeredCurrency;
  const parcels = sold.filter((i) => i.token === TERRAFORMS);
  if (!parcels.length || !currencyItems.length) return [];

  // Split between seller, fees and royalties; the price is their sum.
  const priceWei = currencyItems.reduce((sum, i) => sum + i.amount, 0n);
  const paidParcels = paidNfts.filter((i) => i.token === TERRAFORMS);
  const parties = [lower(args.offerer), lower(args.recipient)];
  return parcels.map((p) => ({
    tokenId: Number(p.id),
    priceWei,
    currency: symbolOf(currencyItems[0].token),
    paymentToken: currencyItems[0].token,
    side,
    market: 'seaport',
    bundleTokenIds: parcels.map((x) => Number(x.id)),
    bundleOtherNfts: sold.length - parcels.length,
    paidTokenIds: paidParcels.map((x) => Number(x.id)),
    paidOtherNfts: paidNfts.length - paidParcels.length,
    parties,
  }));
}

function decodeBlur(log) {
  const words = String(log.data || '').slice(2).match(/.{64}/g);
  if (!words || words.length < 3) return [];
  const packedToken = BigInt(`0x${words[1]}`);
  const packedCollection = BigInt(`0x${words[2]}`);
  const address = (n) => `0x${(n & MASK_160).toString(16).padStart(40, '0')}`;
  if (address(packedCollection) !== TERRAFORMS) return [];
  const priceWei = (packedCollection >> 160n) & MASK_88;
  if (priceWei <= 0n) return [];
  const tokenId = Number(packedToken >> 168n);
  return [{
    tokenId,
    priceWei,
    // Blur pays listings in ETH and bids in Blur Pool ETH, 1:1 with it.
    currency: 'ETH',
    paymentToken: ZERO,
    side: packedCollection >> 248n === 1n ? 'bid' : 'ask',
    market: 'blur',
    bundleTokenIds: [tokenId],
    bundleOtherNfts: 0,
    paidTokenIds: [],
    paidOtherNfts: 0,
    parties: [address(packedToken)],
  }];
}

/**
 * The sales in one transaction receipt (ethers or raw JSON-RPC), in log order.
 * `price` is what the whole order cost, so a bundle's parcels all carry its total.
 */
function salesInReceipt(receipt) {
  const txHash = lower(receipt.hash || receipt.transactionHash);
  const logs = (receipt.logs || []).map((l) => ({
    address: lower(l.address),
    topics: [...l.topics],
    data: l.data,
    logIndex: Number(l.index ?? l.logIndex),
    txHash: lower(l.transactionHash),
  })).filter((l) => l.txHash === txHash);

  const found = [];
  for (const log of logs) {
    const topic = lower(log.topics[0]);
    const rows = topic === ORDER_FULFILLED_TOPIC && SEAPORT_ADDRESSES.has(log.address) ? decodeOrder(log)
      : BLUR_TOPICS.has(topic) && log.address === BLUR_EXCHANGE ? decodeBlur(log) : [];
    for (const r of rows) found.push({ ...r, txHash, logIndex: log.logIndex });
  }
  if (!found.length) return [];

  const moves = new Map();   // tokenId -> its Transfers, in order
  for (const log of logs) {
    if (log.address !== TERRAFORMS || lower(log.topics[0]) !== TRANSFER_TOPIC || log.topics.length < 4) continue;
    const tokenId = Number(BigInt(log.topics[3]));
    if (!moves.has(tokenId)) moves.set(tokenId, []);
    moves.get(tokenId).push({ from: topicAddress(log.topics[1]), to: topicAddress(log.topics[2]) });
  }

  const byToken = new Map();
  for (const s of found) {
    if (!byToken.has(s.tokenId)) byToken.set(s.tokenId, []);
    byToken.get(s.tokenId).push(s);
  }
  const keep = [];
  for (const [tokenId, group] of byToken) {
    const parties = new Set(group.flatMap((s) => s.parties).filter(Boolean));
    const path = moves.get(tokenId) || [];
    // Only a Transfer leaving a party to one of the orders is a trade: a Gondi loan
    // exit moves the parcel three times in one sale.
    const trades = path.filter((m) => parties.has(m.from));
    const first = (a, b) => (a.logIndex <= b.logIndex ? a : b);
    const resold = group.length > 1 && trades.length > 1;
    const sale = group.length === 1 ? group[0]
      : resold ? group.reduce(first)
        : group.reduce((a, b) => (a.priceWei === b.priceWei ? first(a, b) : a.priceWei > b.priceWei ? a : b));
    // Who sold and who ended up with it; in a resale, the first of the two trades.
    const seller = (trades[0] || path[0])?.from ?? null;
    // A purchase that a router or a loan contract forwards goes to whoever sent the
    // transaction, when the parcel passed through their hands.
    const bySender = sale.side === 'ask' && path.some((m) => m.to === lower(receipt.from)) ? lower(receipt.from) : null;
    const buyer = bySender ?? (resold ? trades[0] : path[path.length - 1])?.to ?? null;
    const { parties: _, priceWei, ...rest } = sale;
    keep.push({ ...rest, price: Number(ethers.formatEther(priceWei)), priceWei: priceWei.toString(), seller, buyer });
  }
  return keep.sort((a, b) => a.logIndex - b.logIndex || a.tokenId - b.tokenId);
}

const keyOf = (s) => `${s.txHash}:${s.tokenId}`;
// Asked in turn when the main RPC refuses a range: publicnode, the default, keeps
// about a day of logs.
const LOG_RPCS = ['https://eth.api.pocket.network', 'https://rpc.mevblocker.io'];
const LOG_SPAN = 5_000;           // blocks per getLogs: every one of them takes this many
const MAX_CATCH_UP = 100_000;     // about two weeks: more is the nightly export's job
const RETRY_MS = 2 * 60_000;
const RECHECK_MS = 60 * 60_000;   // the whole range again: finds a transfer the poller or an RPC missed

/**
 * Sales since the nightly export, kept current from the parcel event poller.
 *
 * start(fromBlock) reads every Transfer since the block the export was scanned to
 * (again each hour), and add() takes the transactions the poller sees each minute.
 * Until the first read succeeds `sales()` says ready: false and the caller uses
 * OpenSea's feed.
 */
function createChainFeed({ provider, fetchLogs = null, log = console }) {
  const sales = new Map();       // "tx:tokenId" -> sale
  const pending = new Set();     // transactions still to read
  const read = new Set();
  const queue = (txs) => { for (const tx of txs) if (!read.has(lower(tx))) pending.add(lower(tx)); };
  let ready = false;
  let version = 0;
  let reading = null;
  let timer = null;

  async function logsBetween(fromBlock, toBlock) {
    const filter = { address: TERRAFORMS, topics: [TRANSFER_TOPIC], fromBlock, toBlock };
    if (fetchLogs) return fetchLogs(filter);
    let lastErr;
    try { return await provider().getLogs(filter); } catch (err) { lastErr = err; }
    const hex = (n) => `0x${n.toString(16)}`;
    const params = [{ ...filter, fromBlock: hex(fromBlock), toBlock: hex(toBlock) }];
    for (const url of LOG_RPCS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params }),
          signal: AbortSignal.timeout(30_000),
        });
        const json = await res.json();
        if (!Array.isArray(json.result)) throw new Error(json.error?.message || `HTTP ${res.status}`);
        return json.result;
      } catch (err) { lastErr = err; }
    }
    throw lastErr;
  }

  async function readPending() {
    for (const tx of [...pending]) {
      const receipt = await provider().getTransactionReceipt(tx);
      if (!receipt) continue;    // not there yet (or dropped by a reorg): next time
      const found = salesInReceipt(receipt).filter((s) => s.seller !== s.buyer);
      if (found.length) {
        const block = await provider().getBlock(receipt.blockNumber);
        for (const s of found) sales.set(keyOf(s), { ...s, unix: Number(block.timestamp) });
        version += 1;
        log.log(`[sales] on chain: ${found.map((s) => `#${s.tokenId} ${s.price} ${s.currency}`).join(', ')}`);
      }
      pending.delete(tx);
      read.add(tx);
    }
  }
  // One reader at a time; a call made while one runs shares it.
  const drain = () => {
    reading ??= readPending()
      .catch((err) => log.warn(`[sales] chain read failed, will retry: ${err.message}`))
      .finally(() => { reading = null; });
    return reading;
  };

  async function start(fromBlock) {
    clearTimeout(timer);
    if (!(fromBlock > 0)) { log.warn("[sales] the export has no chain block: using OpenSea's feed"); return; }
    try {
      const head = await provider().getBlockNumber();
      if (head - fromBlock > MAX_CATCH_UP) throw new Error(`the export stops too far back (block ${fromBlock})`);
      for (let a = fromBlock; a <= head; a += LOG_SPAN) {
        queue((await logsBetween(a, Math.min(a + LOG_SPAN - 1, head))).map((l) => l.transactionHash));
      }
      await drain();
      if (pending.size && !ready) throw new Error(`${pending.size} transactions unread`);
      if (!ready) {
        ready = true; version += 1;
        log.log(`[sales] chain feed ready: ${sales.size} sales in blocks ${fromBlock}-${head}`);
      }
      timer = setTimeout(() => start(fromBlock), RECHECK_MS);
    } catch (err) {
      log.warn(`[sales] chain read failed${ready ? '' : ", using OpenSea's feed"}: ${err.message}`);
      timer = setTimeout(() => start(fromBlock), RETRY_MS);
    }
    timer.unref?.();
  }

  return {
    start,
    /** Transactions that moved a parcel, as the event poller sees them. */
    add(txHashes) { queue(txHashes); return pending.size ? drain() : Promise.resolve(); },
    sales: () => ({ ready, version, sales: [...sales.values()] }),
    stats: () => ({ ready, sales: sales.size, pending: pending.size }),
  };
}

module.exports = { salesInReceipt, createChainFeed, TERRAFORMS, TRANSFER_TOPIC };
