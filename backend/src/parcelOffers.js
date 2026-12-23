'use strict';

// ─── STANDING WETH OFFERS PER PARCEL ──────────────────────────────────────────
// The maintainer's rule (2026-12-08): the Estimator never values a parcel below a WETH bid
// that stands on it. If someone bids 0.8 WETH on a parcel and the model thinks it
// is worth 0.4, the model is wrong: the owner can take 0.8 today.
//
// This module turns OpenSea's offer book into "the best offer each parcel could be
// sold into right now". server.js applies it with applyOfferFloor (hedonicModel.js)
// on top of the collection-wide floor it already had.
//
// What counts:
//   * item offers on the parcel itself;
//   * trait offers whose token set covers it. OpenSea resolves each trait offer to
//     the parcels it can be filled with (`criteria.encoded_token_ids`: ids and
//     inclusive `a:b` ranges). The set is fixed when the offer is signed, so it is
//     what can actually fill, and it matched our own trait snapshot exactly on
//     every trait offer checked (2026-12-08);
//   * collection offers are left to server.js's existing top-collection-bid path.
// Only ACTIVE WETH offers through OpenSea's conduit, priced per item (a 1.25 WETH
// offer for 25 parcels is 0.05 each), and only while the bidder holds the WETH and
// has approved it to the conduit. That check is what keeps the floor honest: one
// wallet can sign 1 WETH bids on 500 parcels with 1 WETH; once a seller takes one,
// the balance is gone and the other 499 stop counting at the next refresh.

const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const OPENSEA_CONDUIT = '0x1e0049783f008a0085193e00003d00cd54003c71';
const OPENSEA_CONDUIT_KEY = '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000';
const TERRAFORMS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const MAX_TOKEN_ID = 9911;
const KEEP_PER_TOKEN = 3; // the best few, so an owner's own bid can be skipped at read time

// `encoded_token_ids` → Set of token ids, or null when it covers the whole
// collection ('*') or is missing.
function parseTokenSet(encoded) {
  if (typeof encoded !== 'string' || encoded === '' || encoded === '*') return null;
  const out = new Set();
  for (const part of encoded.split(',')) {
    const s = part.trim();
    if (!s) continue;
    const colon = s.indexOf(':');
    if (colon === -1) {
      const id = Number(s);
      if (Number.isInteger(id) && id >= 1 && id <= MAX_TOKEN_ID) out.add(id);
      continue;
    }
    const a = Number(s.slice(0, colon));
    const b = Number(s.slice(colon + 1));
    if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) continue;
    for (let id = Math.max(a, 1); id <= Math.min(b, MAX_TOKEN_ID); id++) out.add(id);
  }
  return out;
}

const wei = (v) => {
  try { return Number(BigInt(v)) / 1e18; } catch { return NaN; }
};

// One OpenSea offer → { price, maker, scope, tokens, expires } or null when it is
// not a WETH offer on specific Terraforms parcels we can account for.
function normaliseOffer(o) {
  if (!o || o.status !== 'ACTIVE') return null;
  if (o.price?.currency !== 'WETH') return null;
  const p = o.protocol_data?.parameters;
  if (!p) return null;
  if ((p.conduitKey || '').toLowerCase() !== OPENSEA_CONDUIT_KEY) return null;
  const offerToken = p.offer?.[0]?.token?.toLowerCase();
  if (offerToken && offerToken !== WETH) return null;

  const cons = p.consideration || [];
  const qty = Number(o.remaining_quantity) || 1;
  const price = o.price_per_item?.value != null
    ? wei(o.price_per_item.value)
    : wei(o.price.value) / (qty > 0 ? qty : 1);
  if (!(price > 0) || !Number.isFinite(price)) return null;

  const maker = String(p.offerer || '').toLowerCase();
  const expires = Number(p.endTime) || 0;
  // When the bidder signed it to start: /offers sorts by it (newest).
  const placed = Number(p.startTime) || 0;
  const c = o.criteria || {};

  const item = cons.find(x => x.itemType === 2 && x.token?.toLowerCase() === TERRAFORMS);
  if (item) {
    const id = Number(item.identifierOrCriteria);
    if (!Number.isInteger(id) || id < 1 || id > MAX_TOKEN_ID) return null;
    return { price, maker, scope: 'item', tokens: [id], expires, placed };
  }
  if (c.traits?.length || c.numeric_traits?.length) {
    const set = parseTokenSet(c.encoded_token_ids);
    if (!set || set.size === 0) return null; // unresolved: can't say which parcels
    const label = (c.traits || []).map(t => `${t.type}: ${t.value}`).join(', ');
    return { price, maker, scope: 'trait', traits: label, tokens: [...set], expires, placed };
  }
  // Collection-wide offers are handled by server.js's existing collection-bid path.
  return null;
}

// Makers whose WETH balance and conduit allowance cover `price`.
function canFill(funds, maker, price) {
  const f = funds.get(maker);
  return !!f && f.weth + 1e-12 >= price && f.allowance + 1e-12 >= price;
}

/**
 * Build the per-parcel index from raw OpenSea offers.
 * @param offers raw offers from /offers/collection/terraforms/all
 * @param funds  Map maker -> { weth, allowance } in WETH
 * @param now    unix seconds
 * @returns { byToken: Map<id, offer[] best first>, counts, used: [{ price, maker, scope, expires, tokens }] }
 */
function buildOfferIndex(offers, funds, now) {
  const byToken = new Map();
  const counts = { offers: 0, used: 0, unfunded: 0, expired: 0, skipped: 0 };
  const used = []; // every offer that counts, with all its parcels (saleBids.js records these)
  for (const raw of offers || []) {
    counts.offers++;
    const o = normaliseOffer(raw);
    if (!o) { counts.skipped++; continue; }
    if (o.expires && o.expires <= now) { counts.expired++; continue; }
    if (!canFill(funds, o.maker, o.price)) { counts.unfunded++; continue; }
    counts.used++;
    used.push({ price: o.price, maker: o.maker, scope: o.scope, expires: o.expires, placed: o.placed, ...(o.traits ? { traits: o.traits } : {}), tokens: o.tokens });
    const entry = { price: o.price, maker: o.maker, scope: o.scope, expires: o.expires, placed: o.placed };
    if (o.traits) entry.traits = o.traits;
    for (const id of o.tokens) {
      const list = byToken.get(id);
      if (!list) { byToken.set(id, [entry]); continue; }
      list.push(entry);
      list.sort((a, b) => b.price - a.price);
      if (list.length > KEEP_PER_TOKEN) list.length = KEEP_PER_TOKEN;
    }
  }
  return { byToken, counts, used };
}

// Best offer on one parcel that is still live and isn't the owner's own.
function bestOfferFor(index, tokenId, { now, owner } = {}) {
  const list = index?.byToken?.get(Number(tokenId));
  if (!list) return null;
  const own = owner ? String(owner).toLowerCase() : null;
  for (const o of list) {
    if (now && o.expires && o.expires <= now) continue;
    if (own && o.maker === own) continue;
    return o;
  }
  return null;
}

// The /offers page: every parcel's best live offer that isn't its owner's own,
// ranked three ways (highest offer, highest against the model, newest), the top
// `limit` of each. A trait offer that covers 40 parcels is each of those parcels'
// best offer, so it can fill many rows; that is what the owners could sell into.
// `modelFor(id)` -> the parcel's model value without any offer under it, or null.
// Returns [{ tokenId, offer, model, vsModel }], each parcel once, highest offer first.
function rankParcelOffers(index, { now, ownerOf = () => null, modelFor = () => null, limit = 100 } = {}) {
  const rows = [];
  for (const id of index?.byToken?.keys() || []) {
    const offer = bestOfferFor(index, id, { now, owner: ownerOf(id) });
    if (!offer) continue;
    const model = modelFor(id);
    const vsModel = model > 0 ? (offer.price - model) / model : null;
    rows.push({ tokenId: id, offer, model: model > 0 ? model : null, vsModel });
  }
  const top = (cmp) => [...rows].sort(cmp).slice(0, limit);
  const byPrice = (a, b) => b.offer.price - a.offer.price || a.tokenId - b.tokenId;
  const keep = new Map();
  for (const r of [
    ...top(byPrice),
    ...top((a, b) => (b.vsModel ?? -Infinity) - (a.vsModel ?? -Infinity) || byPrice(a, b)),
    ...top((a, b) => (b.offer.placed || 0) - (a.offer.placed || 0) || byPrice(a, b)),
  ]) keep.set(r.tokenId, r);
  return { rows: [...keep.values()].sort(byPrice), parcels: rows.length };
}

// Makers that need a balance check: everyone with an item or trait offer.
function makersOf(offers) {
  const out = new Set();
  for (const raw of offers || []) {
    const o = normaliseOffer(raw);
    if (o) out.add(o.maker);
  }
  return [...out];
}

// One OpenSea collection-wide offer → { price, maker, scope: 'collection', expires }
// or null. Uses the same conduit, WETH, per-item and expiry rules as item/trait offers
// so an unfunded, expired, or non-conduit collection bid cannot lift every estimate.
function normaliseCollectionOffer(o) {
  if (!o || o.status !== 'ACTIVE') return null;
  if (o.price?.currency !== 'WETH') return null;
  const c = o.criteria || {};
  if (c.traits?.length || c.numeric_traits?.length) return null;
  if (c.encoded_token_ids && c.encoded_token_ids !== '*') return null;

  const p = o.protocol_data?.parameters;
  if (!p) return null;
  if ((p.conduitKey || '').toLowerCase() !== OPENSEA_CONDUIT_KEY) return null;
  const offerToken = p.offer?.[0]?.token?.toLowerCase();
  if (offerToken && offerToken !== WETH) return null;

  const cons = p.consideration || [];
  const nft = cons.find(x => x.itemType === 4 && (!x.token || x.token.toLowerCase() === TERRAFORMS));
  const qty = Number(o.remaining_quantity) || (nft ? Number(nft.startAmount) : 1);
  if (!(qty > 0)) return null;
  const price = o.price_per_item?.value != null
    ? wei(o.price_per_item.value)
    : wei(o.price.value) / qty;
  if (!(price > 0) || !Number.isFinite(price)) return null;

  const maker = String(p.offerer || '').toLowerCase();
  if (!maker) return null;
  const expires = Number(p.endTime) || 0;
  return { price, maker, scope: 'collection', expires };
}

function collectionMakersOf(offers, now = 0) {
  const out = new Set();
  for (const raw of offers || []) {
    const o = normaliseCollectionOffer(raw);
    if (!o) continue;
    if (now && o.expires && o.expires <= now) continue;
    out.add(o.maker);
  }
  return [...out];
}

// Best fillable collection-wide WETH offer (when `funds` is provided, checks WETH
// balance and conduit allowance just like item/trait offers).
function bestCollectionOffer(offers, funds, now = 0) {
  let best = 0;
  for (const raw of offers || []) {
    const o = normaliseCollectionOffer(raw);
    if (!o) continue;
    if (now && o.expires && o.expires <= now) continue;
    if (funds && !canFill(funds, o.maker, o.price)) continue;
    if (o.price > best) best = o.price;
  }
  return best > 0 ? best : null;
}

// One OpenSea listing → { tokenId, listedPrice, listedAt, owner } or null.
// Only single-parcel minted Terraforms (1–9911) priced in ETH or WETH; skips
// multi-item bundles, other contracts, and stablecoin listings.
function parseOpenSeaListing(listing) {
  const offerArr = listing?.protocol_data?.parameters?.offer;
  if (!Array.isArray(offerArr) || offerArr.length !== 1) return null;
  const offer = offerArr[0];
  if (offer.token && offer.token.toLowerCase() !== TERRAFORMS) return null;
  const tokenId = Number(offer.identifierOrCriteria);
  if (!Number.isInteger(tokenId) || tokenId < 1 || tokenId > MAX_TOKEN_ID) return null;

  const currency = String(listing?.price?.current?.currency || '').toUpperCase();
  if (currency !== 'ETH' && currency !== 'WETH') return null;
  const priceVal = listing?.price?.current?.value;
  if (priceVal == null) return null;
  const decimals = listing.price.current.decimals ?? 18;
  const listedPrice = Number(priceVal) / Math.pow(10, decimals);
  if (!(listedPrice > 0) || !Number.isFinite(listedPrice)) return null;

  const listedAt = parseInt(listing.protocol_data?.parameters?.startTime, 10) || null;
  const owner = listing.protocol_data?.parameters?.offerer || null;
  return { tokenId, listedPrice, listedAt, owner };
}

/**
 * The /offers rows with each bidder's and owner's name, from walletNames.names
 * (memory only, never waits): ENS first, else OpenSea username. The ranking is
 * memoised and names arrive behind it, so they are put on per request, on copies.
 */
function withMakerNames(value, names) {
  const addrs = [];
  for (const p of value.parcels) {
    if (p.offer?.maker) addrs.push(p.offer.maker);
    if (p.owner) addrs.push(p.owner);
  }
  const held = names(addrs);
  return {
    ...value,
    parcels: value.parcels.map((p) => {
      const m = p.offer?.maker ? held[p.offer.maker.toLowerCase()] : null;
      const mEns = m?.ens ?? p.offer.makerEns ?? null;
      const o = p.owner ? held[p.owner.toLowerCase()] : null;
      const oEns = o?.ens ?? p.ownerEns ?? null;
      return {
        ...p,
        ...(p.owner !== undefined ? { ownerEns: oEns, ownerOpenSea: oEns ? null : o?.openSea ?? null } : {}),
        offer: { ...p.offer, makerEns: mEns, makerOpenSea: mEns ? null : m?.openSea ?? null },
      };
    }),
  };
}

module.exports = {
  withMakerNames,
  WETH,
  OPENSEA_CONDUIT,
  OPENSEA_CONDUIT_KEY,
  parseTokenSet,
  normaliseOffer,
  buildOfferIndex,
  bestOfferFor,
  rankParcelOffers,
  makersOf,
  normaliseCollectionOffer,
  collectionMakersOf,
  bestCollectionOffer,
  parseOpenSeaListing,
};
