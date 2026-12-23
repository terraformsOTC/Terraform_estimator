'use strict';

// Terraforms-only activity timeline for a wallet (or multi-wallet group):
// merges buys & sells (from salesHistory — full history since mint + live chain
// feed), mints & transfers (from Alchemy alchemy_getAssetTransfers on the
// Terraforms contract, deduped against sales), and listings & offers (from
// OpenSea account events filtered to Terraforms + live in-memory listings and
// funded offers).

const TERRAFORMS_ADDRESS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_TOKEN_ID = 9911;

const CURRENCY_BY_ADDRESS = new Map([
  ['0x0000000000000000000000000000000000000000', 'ETH'],
  ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 'WETH'],
  ['0x0000000000a39bb272e79075ade125fd351887ac', 'ETH'],
]);

function parseTokenId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = s.startsWith('0x') || s.startsWith('0X') ? parseInt(s, 16) : parseInt(s, 10);
  return Number.isInteger(n) && n >= 1 && n <= MAX_TOKEN_ID ? n : null;
}

function toUnixSeconds(val) {
  if (val == null) return 0;
  if (typeof val === 'number' && Number.isFinite(val)) return Math.floor(val);
  const n = Number(val);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function parsePayment(payment, quantity = 1) {
  if (!payment?.quantity) return { price: null, currency: null };
  const decimals = payment.decimals ?? 18;
  const raw = Number(payment.quantity) / Math.pow(10, decimals);
  if (!Number.isFinite(raw) || !(raw > 0)) return { price: null, currency: null };
  const qty = Number(quantity) > 1 ? Number(quantity) : 1;
  const sym = (payment.symbol || '').toUpperCase()
    || CURRENCY_BY_ADDRESS.get(String(payment.token_address || '').toLowerCase())
    || 'ETH';
  return { price: Math.round((raw / qty) * 1e6) / 1e6, currency: sym === 'BETH' ? 'ETH' : sym };
}

function compactTraits(t) {
  if (!t) return null;
  return {
    zone: t.zone ?? null,
    biome: t.biome ?? null,
    level: t.level ?? null,
    chroma: t.chroma ?? null,
    mode: t.mode ?? null,
    specialType: t.specialType ?? null,
  };
}

// Fetch ERC-721 transfers on the Terraforms contract for one wallet (in + out).
async function fetchAlchemyTransfers(address, { alchemyApiKey, fetchWithRetry, maxCount = '0x64' }) {
  if (!alchemyApiKey) return [];
  const url = `https://eth-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
  const query = async (dirKey) => {
    const res = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'alchemy_getAssetTransfers',
        params: [{
          contractAddresses: [TERRAFORMS_ADDRESS],
          [dirKey]: address,
          category: ['erc721'],
          withMetadata: true,
          order: 'desc',
          maxCount,
        }],
      }),
    });
    if (!res.ok) throw new Error(`Alchemy transfers HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message || 'Alchemy RPC error');
    return body.result?.transfers || [];
  };
  const [incoming, outgoing] = await Promise.all([query('toAddress'), query('fromAddress')]);
  return [...incoming, ...outgoing];
}

// Fetch recent OpenSea listing & offer events for one wallet, filtered strictly
// to Terraforms (contract address or collection slug).
async function fetchOpenSeaOrders(address, { apiKey, fetchWithRetry, maxPages = 2, targetPerKind = 30 }) {
  if (!apiKey) return [];
  const fetchKind = async (eventType) => {
    const kept = [];
    let next = null;
    for (let page = 0; page < maxPages; page++) {
      const url = new URL(`https://api.opensea.io/api/v2/events/accounts/${address}`);
      url.searchParams.set('event_type', eventType);
      url.searchParams.set('limit', '50');
      if (next) url.searchParams.set('next', next);
      const res = await fetchWithRetry(url.toString(), {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`OpenSea ${eventType} events HTTP ${res.status}`);
      const data = await res.json();
      for (const ev of data.asset_events || []) {
        const parsed = parseOpenSeaOrderEvent(ev, address);
        if (parsed) kept.push(parsed);
      }
      next = data.next;
      if (!next || kept.length >= targetPerKind) break;
    }
    return kept;
  };
  const [listings, offers] = await Promise.all([fetchKind('listing'), fetchKind('offer')]);
  return [...listings, ...offers];
}

function parseOpenSeaOrderEvent(ev, walletAddr) {
  if (!ev || ev.event_type !== 'order') return null;
  const orderType = String(ev.order_type || '').toLowerCase();
  const maker = String(ev.maker || '').toLowerCase();
  if (!maker) return null;

  const asset = ev.asset || ev.nft || null;
  const contract = String(asset?.contract || '').toLowerCase();
  const slug = String(ev.criteria?.collection?.slug || '').toLowerCase();
  const ts = toUnixSeconds(ev.event_timestamp ?? ev.start_date);
  const expires = toUnixSeconds(ev.expiration_date) || null;
  const { price, currency } = parsePayment(ev.payment, ev.quantity);

  if (orderType === 'listing') {
    if (contract !== TERRAFORMS_ADDRESS) return null;
    const tokenId = parseTokenId(asset?.identifier);
    if (!tokenId) return null;
    return {
      id: `os:list:${ev.order_hash || `${tokenId}:${ts}`}`,
      type: 'listing',
      tokenId,
      price,
      currency: currency || 'ETH',
      scope: 'item',
      scopeLabel: null,
      from: maker,
      to: null,
      wallet: walletAddr.toLowerCase(),
      timestamp: ts,
      expires,
      orderHash: ev.order_hash || null,
      txHash: null,
    };
  }

  if (orderType === 'item_offer') {
    if (contract !== TERRAFORMS_ADDRESS) return null;
    const tokenId = parseTokenId(asset?.identifier);
    if (!tokenId) return null;
    return {
      id: `os:offer:${ev.order_hash || `${tokenId}:${ts}`}`,
      type: 'offer',
      tokenId,
      price,
      currency: currency || 'WETH',
      scope: 'item',
      scopeLabel: null,
      from: maker,
      to: null,
      wallet: walletAddr.toLowerCase(),
      timestamp: ts,
      expires,
      orderHash: ev.order_hash || null,
      txHash: null,
    };
  }

  if (orderType === 'trait_offer' || orderType === 'collection_offer') {
    if (slug !== 'terraforms') return null;
    const tr = ev.criteria?.trait;
    const scope = orderType === 'trait_offer' ? 'trait' : 'collection';
    const scopeLabel = scope === 'trait' && tr?.type
      ? `${tr.type}: ${tr.value}`
      : (scope === 'collection' ? 'collection offer' : 'trait offer');
    return {
      id: `os:offer:${ev.order_hash || `${scope}:${ts}`}`,
      type: 'offer',
      tokenId: null,
      price,
      currency: currency || 'WETH',
      scope,
      scopeLabel,
      from: maker,
      to: null,
      wallet: walletAddr.toLowerCase(),
      timestamp: ts,
      expires,
      orderHash: ev.order_hash || null,
      txHash: null,
    };
  }

  return null;
}

/**
 * Pure merger: turns raw sales, Alchemy transfers, OpenSea order events, and
 * active live listings/offers into one deduplicated, newest-first TF timeline.
 */
function mergeWalletActivity({
  wallets,
  sales = [],
  transfers = [],
  orderEvents = [],
  activeListings = [],
  activeOffers = [],
  getTraits = () => null,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const addrSet = new Set(wallets.map((w) => String(w).toLowerCase()));
  const events = [];
  const saleKeys = new Set(); // txHash:tokenId — suppresses duplicate transfer rows

  // 1. Buys & sells from salesHistory (full history since mint + live chain feed).
  for (const s of sales) {
    const seller = s.seller ? s.seller.toLowerCase() : null;
    const winner = s.winner ? s.winner.toLowerCase() : null;
    const bought = !!(winner && addrSet.has(winner));
    const sold = !!(seller && addrSet.has(seller));
    if (!bought && !sold) continue;
    if (s.txHash) saleKeys.add(`${s.txHash.toLowerCase()}:${s.tokenId}`);
    const type = bought ? 'buy' : 'sell';
    events.push({
      id: `sale:${type}:${s.eventId || `${s.txHash}:${s.tokenId}`}`,
      type,
      direction: bought && sold ? 'internal' : (bought ? 'in' : 'out'),
      tokenId: s.tokenId,
      traits: compactTraits(s.traits || getTraits(s.tokenId)),
      price: s.displayPrice ?? s.salePrice ?? null,
      sharePrice: s.kind === 'bundle' ? s.salePrice : null,
      currency: s.currency || 'ETH',
      side: s.side || null,
      kind: s.kind || 'single',
      legs: s.legs || 1,
      bundleWith: s.bundleWith || null,
      paidWith: s.paidWith || null,
      from: seller,
      to: winner,
      wallet: bought ? winner : seller,
      timestamp: s.closingDate || 0,
      txHash: s.txHash ? s.txHash.toLowerCase() : null,
    });
  }

  // 2. Mints & transfers from Alchemy, deduplicated against sales and across in/out.
  const seenTransfers = new Set();
  for (const t of transfers) {
    const tokenId = parseTokenId(t.erc721TokenId ?? t.tokenId);
    const txHash = t.hash ? String(t.hash).toLowerCase() : null;
    if (!tokenId || !txHash) continue;
    const key = `${txHash}:${tokenId}`;
    if (saleKeys.has(key) || seenTransfers.has(key)) continue;
    seenTransfers.add(key);

    const from = t.from ? String(t.from).toLowerCase() : null;
    const to = t.to ? String(t.to).toLowerCase() : null;
    const isMint = from === ZERO_ADDRESS;
    const toIn = !!(to && addrSet.has(to));
    const fromIn = !!(from && addrSet.has(from));
    if (!toIn && !fromIn) continue;

    events.push({
      id: `tx:${key}`,
      type: isMint ? 'mint' : 'transfer',
      direction: isMint ? 'in' : (toIn && fromIn ? 'internal' : (toIn ? 'in' : 'out')),
      tokenId,
      traits: compactTraits(getTraits(tokenId)),
      price: null,
      currency: null,
      from,
      to,
      wallet: toIn ? to : from,
      timestamp: toUnixSeconds(t.metadata?.blockTimestamp ?? t.timestamp),
      txHash,
    });
  }

  // 3. OpenSea listings & offers made by any wallet in the group.
  const seenOrders = new Set();
  const listEvents = [];
  const offerEvents = [];
  for (const o of orderEvents) {
    if (!o || !addrSet.has(String(o.from || '').toLowerCase())) continue;
    const key = o.orderHash
      ? `hash:${o.orderHash.toLowerCase()}`
      : `${o.type}:${o.tokenId ?? o.scopeLabel}:${o.price}:${o.timestamp}`;
    if (seenOrders.has(key)) continue;
    seenOrders.add(key);
    const item = {
      ...o,
      traits: o.tokenId ? compactTraits(getTraits(o.tokenId)) : null,
      active: false,
    };
    if (o.type === 'listing') listEvents.push(item);
    else offerEvents.push(item);
  }

  // 4. Merge currently active listings from the live listings cache.
  for (const l of activeListings) {
    const owner = String(l.owner || '').toLowerCase();
    if (!addrSet.has(owner)) continue;
    const match = listEvents.find((e) =>
      e.tokenId === l.tokenId
      && e.price != null
      && Math.abs(e.price - l.listedPrice) < 1e-6
      && (!l.listedAt || !e.timestamp || Math.abs(e.timestamp - l.listedAt) < 120),
    );
    if (match) {
      match.active = true;
    } else {
      listEvents.push({
        id: `live:list:${l.tokenId}:${l.listedAt || 0}`,
        type: 'listing',
        tokenId: l.tokenId,
        traits: compactTraits(l.traits || getTraits(l.tokenId)),
        price: l.listedPrice,
        currency: 'ETH',
        scope: 'item',
        scopeLabel: null,
        from: owner,
        to: null,
        wallet: owner,
        timestamp: l.listedAt || nowSec,
        expires: null,
        active: true,
        txHash: null,
      });
    }
  }

  // 5. Merge currently active funded offers from the live offer book.
  for (const o of activeOffers) {
    const maker = String(o.maker || '').toLowerCase();
    if (!addrSet.has(maker)) continue;
    if (o.expires && o.expires <= nowSec) continue;
    const tokenId = o.scope === 'item' && Array.isArray(o.tokens) && o.tokens.length === 1 ? o.tokens[0] : null;
    const scopeLabel = o.scope === 'trait' ? (o.traits || 'trait offer') : (o.scope === 'collection' ? 'collection offer' : null);
    const match = offerEvents.find((e) =>
      e.scope === o.scope
      && e.tokenId === tokenId
      && (e.scopeLabel || null) === scopeLabel
      && e.price != null
      && Math.abs(e.price - o.price) < 1e-6
      && (!o.expires || !e.expires || Math.abs(e.expires - o.expires) < 120),
    );
    if (match) {
      match.active = true;
    } else {
      offerEvents.push({
        id: `live:offer:${o.scope}:${tokenId ?? scopeLabel}:${o.price}:${o.expires || 0}`,
        type: 'offer',
        tokenId,
        traits: tokenId ? compactTraits(getTraits(tokenId)) : null,
        price: o.price,
        currency: 'WETH',
        scope: o.scope,
        scopeLabel,
        from: maker,
        to: null,
        wallet: maker,
        timestamp: o.placed || nowSec,
        expires: o.expires || null,
        active: true,
        txHash: null,
      });
    }
  }

  const all = [...events, ...listEvents, ...offerEvents]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0) || String(b.id).localeCompare(String(a.id)));

  const counts = { all: all.length, buy: 0, sell: 0, listing: 0, offer: 0, mint: 0, transfer: 0 };
  for (const e of all) if (e.type in counts) counts[e.type]++;

  return { events: all, counts };
}

module.exports = {
  TERRAFORMS_ADDRESS,
  ZERO_ADDRESS,
  parseTokenId,
  parseOpenSeaOrderEvent,
  fetchAlchemyTransfers,
  fetchOpenSeaOrders,
  mergeWalletActivity,
};
