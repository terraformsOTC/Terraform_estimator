const express = require('express');
const zlib = require('zlib');
const v8 = require('v8');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { ethers } = require('ethers');
const { estimatePrice, detectSets, SETS, FLOOR_PRICE_ETH } = require('./pricingModel');
// A parcel's blade, for the zone/biome/blade filters (see bladeIndexOf).
const { bladeOf } = require('./collectionHelper');
// Shadow model: computed alongside v1 and returned, but not what the UI shows.
// See hedonicModel.js and "sales database/MODELING.md".
const { estimateHedonic, applyOfferFloor, evidenceFor, lowConfidenceFor, HEDONIC_MODEL_VERSION } = require('./hedonicModel');
const { desirableFor } = require('./desirableParcels');
const parcelOffers = require('./parcelOffers');
const { fetchAlchemyTransfers, fetchOpenSeaOrders, mergeWalletActivity } = require('./walletActivity');
// The best bid on a parcel when it sold, for grading sales (saleBids.js): the
// nightly export from the intel collector, then this server's own offer reads.
const { loadSaleBids, createLiveBidHistory, createSaleBidLookup } = require('./saleBids');
const LIVE_BIDS = createLiveBidHistory();
const saleBidFor = createSaleBidLookup(loadSaleBids(), LIVE_BIDS);

const app = express();

// ─── PROXY TRUST ───────────────────────────────────────────────────────────────
// Render (and most PaaS hosts) sit behind a reverse proxy. Without this,
// req.ip resolves to the proxy's IP — rate limiters would bucket all clients
// together instead of by real client IP.
app.set('trust proxy', 1);

// ─── SECURITY HEADERS ──────────────────────────────────────────────────────────
// contentSecurityPolicy disabled — this server only serves JSON and SVG, not HTML pages
app.use(helmet({
  contentSecurityPolicy: false,
  // Allow cross-origin <img> loading — frontend (different origin) fetches SVGs from this API
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// ─── CORS ──────────────────────────────────────────────────────────────────────
// Hardcoded production origins + optional extras via ALLOWED_ORIGINS env var
const ALLOWED_ORIGINS = [
  'https://terraformestimator.xyz',
  'https://www.terraformestimator.xyz',
  'https://terraform-estimator.vercel.app',
  'http://localhost:3000',
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
];

app.use(cors({
  origin: (origin, callback) => {
    // No-origin requests (curl, Postman, server-side fetches) are allowed through
    // intentionally — this is a public read-only API with no auth, so there's
    // nothing to protect from direct access. CORS only gates browser cross-origin
    // requests; it does not prevent API scraping.
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error('CORS: origin not allowed'));
  },
}));

// ─── RATE LIMITING ─────────────────────────────────────────────────────────────
// Standard: 200 req/min
const standardLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — please slow down.' },
});

// Wallet limiter: 20 req/min (each /wallet call triggers many RPC calls)
const walletLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many wallet requests — please wait a moment.' },
});

// Feed limiter: 60 req/min, for /listings, /listings-slim and /sales.
//
// It was 5, from when each call could start an OpenSea + RPC fan-out. That cost
// is now bounded inside createCachedResource — a request is served from memory,
// at most one recompute runs at a time, and a forced refresh recomputes at most
// once a minute — so the limiter no longer protects the upstreams. What 5 did do
// was starve the site: the frontend reaches these through its Vercel edge proxy
// (src/app/api/feed), so every visitor arrives from the same few Vercel egress
// IPs and shares ONE bucket. Two edge revalidations and a couple of [refresh]
// clicks in a minute and the feeds answered 429 for everyone.
const feedLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — please wait a moment.' },
});

// Image limiter: 1000 req/min. /image serves immutable, browser-cacheable SVGs
// and one listings page is ~145 of them, so sharing the 200/min API bucket meant
// a single cache-bypassing reload (shift-refresh) 429'd most of a page's
// thumbnails. Still bounded — an image is one cached RPC read at worst.
const imageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image requests — please slow down.' },
});

app.use('/estimate',    standardLimiter);
app.use('/image',       imageLimiter);
app.use('/wallet',      walletLimiter);
app.use('/floor',       standardLimiter);
app.use('/collectors',  standardLimiter);
app.use('/sales',       feedLimiter);

const TERRAFORMS_ADDRESS = '0x4E1f41613c9084FdB9E34E11fAE9412427480e56';
const RPC_URL = process.env.RPC_URL;
if (!RPC_URL) throw new Error('[startup] RPC_URL environment variable is required — set it in backend/.env');

const TERRAFORMS_ABI = [
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function tokenHTML(uint256 tokenId) view returns (string)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
];

// Separate Antenna contract (V2 upgrade). getFirstAntennaModification reverts
// on a tokenId that has never had its antenna modified, so guard with
// getAntennaStatus first.
const ANTENNA_ADDRESS = '0x331512A28A4cF80221aF949B5d43041fF0FC7f01';
const ANTENNA_ABI = [
  'function getAntennaStatus(uint256 tokenId) view returns (uint8)',
  'function getFirstAntennaModification(uint256 tokenId) view returns (tuple(uint8 modification, address satellite, uint256 timestamp))',
];

let provider, contract, antennaContract;

// One cap on every RPC request the API makes, whichever route, store or poller
// asks: 8 at a time, up to 400 waiting, then "RPC busy" (security scan finding
// 4, 2026-11-10 — see rpcLimiter.js). /health reports its counters.
const { RpcLimiter, CappedJsonRpcProvider } = require('./rpcLimiter');
const rpcLimiter = new RpcLimiter({ maxInFlight: 8, maxQueued: 400 });

function getProvider() {
  if (!provider) {
    provider = new CappedJsonRpcProvider(RPC_URL, rpcLimiter);
    // No CCIP-read: an ENS resolver could otherwise make this server fetch any URL
    // it names, with no size limit (a 200 MB reply took a local test to 3.2 GB).
    // Names on offchain resolvers therefore don't resolve in wallet search.
    provider.disableCcipRead = true;
    contract = new ethers.Contract(TERRAFORMS_ADDRESS, TERRAFORMS_ABI, provider);
    antennaContract = new ethers.Contract(ANTENNA_ADDRESS, ANTENNA_ABI, provider);
  }
  return { provider, contract, antennaContract };
}

const RPC_TIMEOUT_MS = 15_000; // 15s timeout for contract calls

function withTimeout(promise, ms = RPC_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('RPC call timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ─── PARCEL STORE ─────────────────────────────────────────────────────────────
// Every minted parcel's tokenURI document (name, attributes, gzipped SVG) held
// in memory, warmed at boot and refreshed by on-chain change events — see
// parcelStore.js. It replaces the old 500-entry tokenURI/tokenHTML LRUs, which
// a walk over the collection could thrash into one publicnode read per request.
const { ParcelStore, startParcelEventPoller } = require('./parcelStore');
const parcelStore = new ParcelStore({
  fetchTokenURI: id => withTimeout(getProvider().contract.tokenURI(id)),
});

// ─── PARCEL STORE HANDOFF ─────────────────────────────────────────────────────
// A new instance takes the store from the one it replaces before it opens its
// port (parcelHandoff.js): Render keeps all traffic on the old instance until
// then, so a deploy no longer starts cold (it was ~51 min of on-demand RPC reads
// after every nightly refit). The endpoint answers only the shared token.
const { handoffToken, handoffHandler, receiveHandoff } = require('./parcelHandoff');
const HANDOFF_TOKEN = handoffToken();
let parcelPoller = null;
let parcelHandoff = { ok: false, reason: 'not tried' };
app.get('/internal/parcel-handoff', handoffHandler({
  store: parcelStore,
  token: HANDOFF_TOKEN,
  asOfBlock: () => parcelPoller?.lastBlock() ?? null,
  instance: process.env.RENDER_INSTANCE_ID || null,
}));

// Seed and x/y coordinates are fixed at mint, so they are baked once
// (scripts/bake-parcel-constants.js) instead of costing a tokenHTML read (~50KB)
// and a tokenSupplementalData call per /estimate. { "<id>": [seed, x, y] }.
let PARCEL_CONSTANTS = {};
try {
  PARCEL_CONSTANTS = require('./parcel-constants.json');
  console.log(`[snapshot] Loaded seed/x/y for ${Object.keys(PARCEL_CONSTANTS).length} parcels`);
} catch {
  console.warn('[snapshot] parcel-constants.json not found — seed and x/y fall back to RPC');
}

// A parcel's blade, 0-26 (collectionHelper.bladeOf: (biome + seed) % 27 on a
// non-origin parcel with seed <= 9950, else null). Biome, seed and origin status
// are all fixed at mint, so it is a lookup, never an RPC call; it rides on every
// trait record so the wallet, listings and sales filters can offer it.
function bladeIndexOf(tokenId, t) {
  const seed = PARCEL_CONSTANTS[Number(tokenId)]?.[0];
  return bladeOf({ mode: t.mode, biome: t.biome, seed: Number.isInteger(seed) ? seed : t.seed });
}

// Detect special type from metadata attributes
function detectSpecialType(attributes) {
  if (!attributes) return null;

  const chroma = attributes.find(a => a.trait_type === 'Chroma')?.value;
  if (chroma === 'Plague') return 'Plague';

  const resource = attributes.find(a => a.trait_type === 'Resource')?.value || '';
  if (resource.includes('X-Seed') || resource === 'X Seed') return 'X-Seed';
  if (resource.includes('Y-Seed') || resource === 'Y Seed') return 'Y-Seed';
  if (resource.includes('Lith0')) return 'Lith0';

  const edition = attributes.find(a => a.trait_type === 'Edition')?.value || '';
  if (edition === '1 of 1' || edition === '1of1') return '1of1';

  return null;
}

// ─── LOOKUP-DERIVED TRAITS ────────────────────────────────────────────────────
// Special-token lists, the 1of1 set, the S0 window and the ??? thresholds live in
// snapshotTraits.js, shared with the offline pricing scripts so they cannot drift.
const {
  SPECIAL_TOKEN_LOOKUP, ONE_OF_ONE_IDS, GODMODE_IDS, GM_IDS, LITH0LIKE_IDS, SYNCHRO_IDS,
  MYSTERY_P5, mysteryOutlierFlag, computeIsS0, snapshotTraits,
} = require('./snapshotTraits');

// ─── MINTED TRAITS SNAPSHOT ───────────────────────────────────────────────────
// Pre-baked attribute-derived traits for all 9911 minted parcels.
// Source: backend/scripts/bake-minted-traits.js (one-shot scan, committed to repo).
// Used by /listings and the weekly report to skip ~9911 RPC trait fetches.
//
// We store only attribute-derived fields. Lookup-derived fields (specialType,
// isOneOfOne, isGodmode, isLith0like, isGm, isSynchro) are applied at query time so
// changes to special-tokens.json / one-of-one-ids.json / synchro-ids.json take effect immediately.
let MINTED_TRAITS_SNAPSHOT = null;
try {
  const snapshot = require('./minted-traits.json');
  MINTED_TRAITS_SNAPSHOT = new Map(snapshot.map(r => [r.tokenId, r]));
  console.log(`[snapshot] Loaded minted traits for ${MINTED_TRAITS_SNAPSHOT.size} tokens`);
} catch {
  console.warn('[snapshot] minted-traits.json not found — listings will fall back to RPC for every token');
}

// Full trait object for a minted parcel from the snapshot, or null if absent.
function getSnapshotTraits(tokenId) {
  const rec = MINTED_TRAITS_SNAPSHOT?.get(Number(tokenId));
  if (!rec) return null;
  const t = snapshotTraits(rec);
  return { ...t, blade: bladeIndexOf(tokenId, t) };
}

// ─── TOP COLLECTION-WIDE BID ──────────────────────────────────────────────────
// A standing collection offer is fillable against any parcel in the collection,
// so while one is live no parcel is worth less than it — it is a hard floor under
// every estimate. See applyOfferFloor in hedonicModel.js.
//
// Two things make reading this endpoint error-prone, both handled below:
//   * `price.value` is the total for the WHOLE quantity, not per item. A 1.25
//     WETH offer for 25 parcels is 0.05 each. Taking it at face value would put a
//     1.25 floor under all 9,911 parcels — roughly 5x the real floor.
//   * Trait- and token-scoped offers come back from the same endpoint. Those bid
//     on a subset, so they are not a floor for everything and are skipped.
const TOP_OFFER_TTL_MS = 3 * 60 * 1000;   // these expire fast — half within the hour
let topOfferCache = { value: null, at: 0 };
let topOfferInFlight = null;

async function fetchTopCollectionOffer() {
  if (!OPENSEA_API_KEY) return null;
  const res = await fetchWithRetry('https://api.opensea.io/api/v2/offers/collection/terraforms', {
    headers: { 'X-API-KEY': OPENSEA_API_KEY, 'accept': 'application/json' },
  });
  if (!res.ok) throw new Error(`OpenSea offers ${res.status}`);
  const { offers = [] } = await res.json();

  const now = Math.floor(Date.now() / 1000);
  const makers = parcelOffers.collectionMakersOf(offers, now);
  if (makers.length === 0) return null;
  const funds = await fetchMakerFunds(makers);
  return parcelOffers.bestCollectionOffer(offers, funds, now);
}

// Synchronous read of the last known bid, refreshing in the background when stale.
// Never awaited on the request path and never throws: a failed or slow lookup
// means no floor for that request, which leaves the raw model estimate standing.
// Failing open matters more than usual here — a stale bid would silently lift
// every estimate on the site.
function currentTopOffer() {
  const age = Date.now() - topOfferCache.at;
  if (age > TOP_OFFER_TTL_MS && !topOfferInFlight) {
    topOfferInFlight = fetchTopCollectionOffer()
      .then(v => { topOfferCache = { value: v, at: Date.now() }; })
      .catch(err => {
        console.warn(`[offer] top collection bid lookup failed: ${err.message}`);
        // Expire the cached value rather than serving a bid we can no longer confirm.
        topOfferCache = { value: null, at: Date.now() };
      })
      .finally(() => { topOfferInFlight = null; });
  }
  return topOfferCache.value;
}

// ─── STANDING OFFERS ON EACH PARCEL ───────────────────────────────────────────
// The maintainer's rule (2026-12-08): no parcel is valued below a WETH bid standing on it.
// The collection bid above covers every parcel; this adds offers on the parcel
// itself and trait offers that cover it (parcelOffers.js has the details). The
// whole offer book is one paged OpenSea read (~14 pages, ~7 s in Dec 2026) every
// 5 minutes, plus one Multicall3 eth_call for every bidder's WETH balance and
// allowance, so an offer only counts while the bidder can pay it.
const PARCEL_OFFERS_REFRESH_MS = 5 * 60 * 1000;
// Older than this (OpenSea failing for half an hour), the index is dropped rather
// than holding up estimates on bids that may have been cancelled since.
const PARCEL_OFFERS_MAX_AGE_MS = 30 * 60 * 1000;
const PARCEL_OFFERS_MAX_PAGES = 60;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const multicallIface = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
]);
const wethIface = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
let parcelOffersState = { index: null, at: 0, version: 0, counts: null, makers: 0, error: null };
let parcelOffersInFlight = null;

async function fetchAllOpenSeaOffers() {
  const offers = [];
  let next = null;
  for (let page = 0; page < PARCEL_OFFERS_MAX_PAGES; page++) {
    const url = new URL('https://api.opensea.io/api/v2/offers/collection/terraforms/all');
    url.searchParams.set('limit', '100');
    if (next) url.searchParams.set('next', next);
    const res = await fetchWithRetry(url, {
      headers: { 'X-API-KEY': OPENSEA_API_KEY, 'accept': 'application/json' },
    });
    if (!res.ok) throw new Error(`OpenSea offers ${res.status}`);
    const body = await res.json();
    offers.push(...(body.offers || []));
    next = body.next;
    if (!next) return offers;
    await new Promise(r => setTimeout(r, 300));
  }
  // A partial book would quietly drop real bids; better to keep the last full one.
  throw new Error(`offer book longer than ${PARCEL_OFFERS_MAX_PAGES} pages`);
}

// maker -> { weth, allowance } in WETH, read in Multicall3 batches.
async function fetchMakerFunds(makers) {
  const { provider } = getProvider();
  const funds = new Map();
  const BATCH = 100; // makers per eth_call (two calls each)
  for (let i = 0; i < makers.length; i += BATCH) {
    const chunk = makers.slice(i, i + BATCH);
    const calls = chunk.flatMap(m => [
      { target: parcelOffers.WETH, allowFailure: true, callData: wethIface.encodeFunctionData('balanceOf', [m]) },
      { target: parcelOffers.WETH, allowFailure: true, callData: wethIface.encodeFunctionData('allowance', [m, parcelOffers.OPENSEA_CONDUIT]) },
    ]);
    const data = multicallIface.encodeFunctionData('aggregate3', [calls]);
    const raw = await withTimeout(provider.call({ to: MULTICALL3, data }));
    const [results] = multicallIface.decodeFunctionResult('aggregate3', raw);
    chunk.forEach((m, k) => {
      const [b, a] = [results[2 * k], results[2 * k + 1]];
      if (!b.success || !a.success) return; // unknown funds: the maker's offers don't count
      const weth = Number(wethIface.decodeFunctionResult('balanceOf', b.returnData)[0]) / 1e18;
      const allowance = Number(wethIface.decodeFunctionResult('allowance', a.returnData)[0]) / 1e18;
      funds.set(m, { weth, allowance });
    });
  }
  return funds;
}

async function refreshParcelOffers() {
  if (!OPENSEA_API_KEY) return;
  if (parcelOffersInFlight) return parcelOffersInFlight;
  parcelOffersInFlight = (async () => {
    try {
      const offers = await fetchAllOpenSeaOffers();
      const makers = parcelOffers.makersOf(offers);
      const funds = await fetchMakerFunds(makers);
      const { byToken, counts, used } = parcelOffers.buildOfferIndex(offers, funds, Math.floor(Date.now() / 1000));
      LIVE_BIDS.record({ offers: used }, Math.floor(Date.now() / 1000));
      parcelOffersState = {
        index: { byToken },
        used,
        at: Date.now(),
        version: parcelOffersState.version + 1,
        counts,
        makers: makers.length,
        error: null,
      };
      console.log(`[offers] ${counts.used} live item/trait offers on ${byToken.size} parcels (${counts.unfunded} unfunded, ${counts.expired} expired skipped)`);
      // Rank the new book for /offers now, so no visitor waits for it.
      computeOffers();
    } catch (err) {
      parcelOffersState = { ...parcelOffersState, error: err.message };
      console.warn(`[offers] per-parcel offer refresh failed: ${err.message}`);
    } finally {
      parcelOffersInFlight = null;
    }
  })();
  return parcelOffersInFlight;
}

// The best fillable offer standing on one parcel (item or covering trait offer),
// or null. Synchronous: reads the last index and refreshes it in the background.
function parcelOfferFor(tokenId) {
  const id = Number(tokenId);
  if (!Number.isInteger(id) || id < 1 || id > 9911) return null;
  const age = Date.now() - parcelOffersState.at;
  if (age > PARCEL_OFFERS_REFRESH_MS && !parcelOffersInFlight) refreshParcelOffers();
  if (!parcelOffersState.index || age > PARCEL_OFFERS_MAX_AGE_MS) return null;
  return parcelOffers.bestOfferFor(parcelOffersState.index, id, {
    now: Math.floor(Date.now() / 1000),
    owner: ownerIndex.byToken.get(id),
  });
}

// The floor under one parcel's estimate: the better of the collection bid and the
// best offer on the parcel itself. Unminted parcels (no tokenId) get the
// collection bid only.
function offerFloorFor(traits) {
  const top = currentTopOffer();
  const own = traits?.tokenId != null ? parcelOfferFor(traits.tokenId) : null;
  if (own && !(top > 0 && top >= own.price)) {
    const source = { scope: own.scope, maker: own.maker, expires: own.expires };
    if (own.traits) source.traits = own.traits;
    return { price: own.price, source };
  }
  return top > 0 ? { price: top, source: { scope: 'collection' } } : null;
}

// Cache key part for anything computed from estimates of many parcels.
function offersKey() {
  return `${currentTopOffer()}:${parcelOffersState.version}`;
}

// ─── PER-PARCEL LISTING ───────────────────────────────────────────────────────
// Whether this specific parcel is for sale right now, and at what. Deliberately
// the per-NFT endpoint rather than a lookup into the cached full-listings feed:
// that feed is only warm once someone has loaded /listings, and answering "not
// listed" for a parcel that IS listed is worse than one small request. 404 is
// OpenSea's not-listed answer, not an error.
const LISTING_TTL_MS = 2 * 60 * 1000;
const listingCache = new Map();   // tokenId -> { value, at }

// Each lookup spends the OpenSea API key that the listings and sales feeds also
// use, so a walk over every parcel page could rate-limit the key and break the
// feeds for everyone. Lookups are capped across all visitors; past the cap a
// parcel's listing is read from the cached listings feed instead (up to its
// refresh interval old), and not cached here, so the next lookup goes direct.
const LISTING_LOOKUPS_PER_MIN = 60;
let listingLookups = { windowStart: 0, count: 0 };

function listingLookupAllowed() {
  const now = Date.now();
  if (now - listingLookups.windowStart >= 60_000) listingLookups = { windowStart: now, count: 0 };
  if (listingLookups.count >= LISTING_LOOKUPS_PER_MIN) return false;
  listingLookups.count += 1;
  return true;
}

function listingFromFeed(tokenId) {
  const feed = rawListingsResource.peek();
  const p = feed?.resolved?.find(x => x.item?.tokenId === tokenId)?.item;
  if (!p) return null;
  return {
    price: p.listedPrice,
    currency: 'ETH',
    seller: p.owner,
    expiresAt: null,
    url: `https://opensea.io/assets/ethereum/${TERRAFORMS_ADDRESS}/${tokenId}`,
  };
}

async function getBestListing(tokenId) {
  if (!OPENSEA_API_KEY) return null;
  const hit = listingCache.get(tokenId);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.value;
  if (!listingLookupAllowed()) return listingFromFeed(tokenId);

  let value = null;
  try {
    const res = await fetchWithRetry(
      `https://api.opensea.io/api/v2/listings/collection/terraforms/nfts/${tokenId}/best`,
      { headers: { 'X-API-KEY': OPENSEA_API_KEY, 'accept': 'application/json' } },
    );
    if (res.ok) {
      const j = await res.json();
      const cur = j?.price?.current;
      if (cur?.value != null) {
        value = {
          price: Number(cur.value) / 10 ** (cur.decimals ?? 18),
          currency: cur.currency || 'ETH',
          seller: j.protocol_data?.parameters?.offerer || null,
          expiresAt: j.protocol_data?.parameters?.endTime
            ? Number(j.protocol_data.parameters.endTime) * 1000 : null,
          url: `https://opensea.io/assets/ethereum/${TERRAFORMS_ADDRESS}/${tokenId}`,
        };
      }
    } else if (res.status !== 404) {
      throw new Error(`OpenSea best listing ${res.status}`);
    }
  } catch (err) {
    // Never let a listing lookup take down an estimate — the price is the point
    // of the page, the listing is context. Not cached, so the next view retries.
    console.warn(`[listing] ${tokenId}: ${err.message}`);
    return null;
  }
  listingCache.set(tokenId, { value, at: Date.now() });
  // Bounded, but large enough for the whole collection.
  if (listingCache.size > 12000) {
    for (const k of listingCache.keys()) { listingCache.delete(k); if (listingCache.size <= 10000) break; }
  }
  return value;
}

// Hedonic wrapper. A bug or a malformed coefficients file must never break a live
// estimate — it degrades to null and the v1 price is served as normal.
function safeHedonic(traits, floor, opts) {
  try {
    const estimate = estimateHedonic(traits, floor, opts);
    // Tier-2 parcels price at their type's sales multiple and sit far above any
    // collection bid, but the floor is applied uniformly rather than
    // special-cased — max() leaves anything already above it untouched. The floor
    // is the best bid this parcel could be sold into: collection, trait or item.
    const floorOffer = offerFloorFor(traits);
    const out = applyOfferFloor(estimate, floorOffer?.price, floorOffer?.source);
    const lowConfidence = lowConfidenceFor(traits, out);
    const desirable = traits?.tokenId != null ? desirableFor(traits.tokenId) : null;
    if (!lowConfidence && !desirable) return out;
    return {
      ...out,
      ...(lowConfidence ? { lowConfidence } : {}),
      ...(desirable ? { desirable } : {}),
    };
  } catch (err) {
    console.warn(`[hedonic] estimate failed for ${traits?.tokenId}: ${err.message}`);
    return null;
  }
}

// ─── FLOOR PRICE HISTORY ──────────────────────────────────────────────────────
// Time-series of floor samples written by .githooks/pre-push (one entry per
// push to main). Used by /sales to anchor each sale's estimate to the floor
// in effect at the time of sale, rather than the current floor.
//
// Format: [{ ts: <unix seconds>, floor: <ETH>, bid?: <ETH> }] sorted ascending
// by ts. `bid` is the standing collection-wide offer, recorded since 2026-09-23;
// the sales feeds grade each sale with the bid standing then (bidAt in sales.js).
let FLOOR_HISTORY = [];
try {
  FLOOR_HISTORY = require('./floor-history.json');
  if (!Array.isArray(FLOOR_HISTORY)) FLOOR_HISTORY = [];
  // Defensive sort — the hook writes in chronological order but a manual
  // edit could leave the file unsorted, which would break floorAt's bsearch.
  FLOOR_HISTORY = FLOOR_HISTORY.filter(e => typeof e?.ts === 'number' && typeof e?.floor === 'number')
    .sort((a, b) => a.ts - b.ts);
  console.log(`[floor-history] Loaded ${FLOOR_HISTORY.length} floor samples`);
} catch {
  console.warn('[floor-history] floor-history.json not found — /sales will use current floor for all sales');
}

// Every live floor this process reads is also a history sample. The committed
// file only reaches production when something is pushed (the daily refit, at
// best once a day), so without these a sale from this afternoon resolves to
// yesterday's floor. In memory only: a restart falls back to the file.
const FLOOR_SAMPLE_MIN_GAP_S = 10 * 60;
const FLOOR_HISTORY_MAX = 20_000;
function recordFloorSample(nowMs, floor) {
  const ts = Math.floor(nowMs / 1000);
  const last = FLOOR_HISTORY[FLOOR_HISTORY.length - 1];
  if (last && ts - last.ts < FLOOR_SAMPLE_MIN_GAP_S) return;
  // The bid too, as the hourly sampler records it, or a sale since the last
  // push would be graded without the offer floor the site was showing.
  const bid = topOfferCache.value;
  FLOOR_HISTORY.push(bid > 0 ? { ts, floor, bid } : { ts, floor });
  if (FLOOR_HISTORY.length > FLOOR_HISTORY_MAX) FLOOR_HISTORY.shift();
}

// Resolve the floor price at a given Unix-seconds timestamp using nearest-prior
// matching against FLOOR_HISTORY. Returns null if no prior sample exists; caller
// should fall back to the current live floor in that case.
function floorAt(tsSeconds) {
  if (!Number.isFinite(tsSeconds) || FLOOR_HISTORY.length === 0) return null;
  // Binary search for the largest entry with ts <= tsSeconds.
  let lo = 0, hi = FLOOR_HISTORY.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (FLOOR_HISTORY[mid].ts <= tsSeconds) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found === -1 ? null : FLOOR_HISTORY[found].floor;
}

// ─── LIVE FLOOR PRICE ─────────────────────────────────────────────────────────
// Alchemy's OpenSea floor, else OpenSea's own (collection stats), with a minute's
// backoff when both fail and isLive false once the floor is 2 h old — floorPrice.js
// (security scan F3, 2026-11-12). Refreshed at most every 5 min.
const FLOOR_CACHE_TTL_MS = 5 * 60 * 1000;
const { createFloorSource } = require('./floorPrice');

// Browser cache for price endpoints. Safe because the live floor only refreshes every
// FLOOR_CACHE_TTL_MS server-side, so a 2-min client cache never serves anything staler than
// the origin would — and it makes /?token= deep-link revisits instant, cutting Render load.
const PRICE_CACHE_CONTROL = 'public, max-age=120, stale-while-revalidate=300';
// Feeds behind a 30-minute server cache. A browser revalidating every one of
// those requests costs a ~250ms round trip to Render's single region for a body
// the server was going to serve from memory anyway — and the landing page, the
// listings page and the deals rail all want the same payload. 60s of browser
// cache collapses that to zero for a session, and stale-while-revalidate keeps a
// navigation instant while the refresh happens behind it.
// `?refresh=1` is answered with no-store so the button always reaches the origin.
const FEED_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=1800';

async function fetchAlchemyFloor() {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY not set');
  const res = await fetch(
    `https://eth-mainnet.g.alchemy.com/nft/v3/${apiKey}/getFloorPrice?contractAddress=0x4E1f41613c9084FdB9E34E11fAE9412427480e56`,
    { signal: AbortSignal.timeout(5000) }
  );
  if (!res.ok) throw new Error(`Alchemy HTTP ${res.status}`);
  const data = await res.json();
  // OpenSea's floor only. The LooksRare figure was a fallback here until 2026-11-12;
  // it read 1 ETH against a 0.2 floor that day (a stale listing), so OpenSea's own
  // stats replace it as the second source.
  return data?.openSea?.floorPrice;
}

async function fetchOpenSeaFloor() {
  if (!OPENSEA_API_KEY) throw new Error('OPENSEA_API_KEY not set');
  const res = await fetch('https://api.opensea.io/api/v2/collections/terraforms/stats', {
    headers: { 'X-API-KEY': OPENSEA_API_KEY, Accept: 'application/json' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`OpenSea HTTP ${res.status}`);
  const data = await res.json();
  return data?.total?.floor_price;
}

const floorSource = createFloorSource({
  sources: [
    { name: 'alchemy', fetch: fetchAlchemyFloor },
    { name: 'opensea', fetch: fetchOpenSeaFloor },
  ],
  fallbackPrice: FLOOR_PRICE_ETH,
  ttlMs: FLOOR_CACHE_TTL_MS,
  onLive: (t, floor, source) => {
    recordFloorSample(t, floor);
    console.log(`[floor] Live floor updated: ${floor} ETH (${source})`);
  },
});

// { price, isLive, fetchedAt, ageMs, source, refreshFailing }
async function getFloorPrice() {
  return floorSource.get();
}

// ─── OPENSEA LISTINGS ─────────────────────────────────────────────────────────
const OPENSEA_API_KEY = process.env.OPENSEA_API_KEY;

// Fetch a single URL with exponential backoff on 429 / 5xx responses.
async function fetchWithRetry(url, options, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000) });
    if (res.status === 429 || res.status >= 500) {
      if (attempt === maxRetries) throw new Error(`OpenSea API error: HTTP ${res.status}`);
      const delay = Math.min(1000 * 2 ** attempt, 8_000);
      console.warn(`[opensea] HTTP ${res.status} on attempt ${attempt + 1}, retrying in ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
      continue;
    }
    return res;
  }
}

// Fetch active listings from OpenSea for the Terraforms collection.
// Returns array of { tokenId, listedPrice, listedAt } sorted cheapest first.
// Paginates until cursor is exhausted, capped at SAFETY_MAX_PAGES.
// Pass maxPages to limit depth.
async function fetchOpenSeaListings(maxPages = Infinity) {
  const SAFETY_MAX_PAGES = 50;
  const listings = [];
  let next = null;

  for (let page = 0; page < maxPages && page < SAFETY_MAX_PAGES; page++) {
    const url = new URL('https://api.opensea.io/api/v2/listings/collection/terraforms/all');
    url.searchParams.set('limit', '100');
    if (next) url.searchParams.set('next', next);

    const res = await fetchWithRetry(url.toString(), {
      headers: { 'X-API-KEY': OPENSEA_API_KEY, 'accept': 'application/json' },
    });
    if (!res.ok) throw new Error(`OpenSea API error: HTTP ${res.status}`);
    const data = await res.json();

    for (const listing of data.listings || []) {
      const parsed = parcelOffers.parseOpenSeaListing(listing);
      if (parsed) listings.push(parsed);
    }

    next = data.next;
    if (!next) break;
  }

  listings.sort((a, b) => a.listedPrice - b.listedPrice);
  // Deduplicate by tokenId — keep cheapest listing per token
  const seen = new Set();
  return listings.filter(l => seen.has(l.tokenId) ? false : seen.add(l.tokenId));
}

// ─── SHARED: cached-resource wrapper + snapshot-first trait resolver ──────────
class ResourceUnavailableError extends Error {}

// Wrap an async compute() in TTL cache + in-flight dedup + post-failure backoff,
// with optional stale-while-revalidate. Used by /listings, /listings-slim, /sales
// and /api/weekly-report-data, which each previously hand-rolled this.
//   ttlMs      freshness window
//   backoffMs  after a failure, refuse to recompute for this long (0 = retry next call)
//   swr        true  → serve stale immediately + refresh in background
//              false → block callers on a stale/cold recompute
//   ready()    precondition; when false with no fresh cache, get() throws ResourceUnavailableError
//   minForceAgeMs  floor on how often get({ force: true }) may recompute
// get() resolves to data, or throws ResourceUnavailableError (→503) / the compute error (→500).
//
// get({ force: true }) ignores ttlMs and recomputes — this is what a user-facing
// [refresh] button needs, since a plain get() inside the TTL hands back the exact
// same payload and the page looks frozen. A forced get still shares an in-flight
// compute, still honours backoffMs, and still refuses to recompute a cache younger
// than minForceAgeMs (returning what it has), so a held-down button can't multiply
// the cold-path OpenSea + RPC fan-out.
function createCachedResource({ compute, ttlMs, backoffMs = 60_000, swr = false, ready = () => true, minForceAgeMs = 60_000 }) {
  let cache = { data: null, fetchedAt: 0 };
  let inFlight = null;
  let failedAt = 0;
  function start() {
    inFlight = Promise.resolve().then(compute)
      .then(data => { cache = { data, fetchedAt: Date.now() }; return data; })
      .catch(err => { failedAt = Date.now(); throw err; })
      .finally(() => { inFlight = null; });
    return inFlight;
  }
  function triggerBackground() {
    if (inFlight || !ready() || Date.now() - failedAt < backoffMs) return;
    start().catch(err => console.error('[cache] background refresh failed:', err.message));
  }
  function stats() {
    return {
      fetchedAt: cache.fetchedAt || null,
      ageSeconds: cache.fetchedAt ? Math.round((Date.now() - cache.fetchedAt) / 1000) : null,
      warm: !!cache.data,
      refreshing: !!inFlight,
      lastFailureAt: failedAt || null,
    };
  }
  async function get({ force = false } = {}) {
    const now = Date.now();
    const age = now - cache.fetchedAt;
    if (cache.data && age < (force ? minForceAgeMs : ttlMs)) return cache.data;
    if (!force && swr && cache.data) { triggerBackground(); return cache.data; }
    if (!ready()) throw new ResourceUnavailableError();
    if (!inFlight && now - failedAt < backoffMs) {
      // Inside the failure backoff: a forced refresh keeps the stale view rather
      // than replacing a working page with an error.
      if (force && cache.data) return cache.data;
      throw new ResourceUnavailableError();
    }
    return inFlight || start();
  }
  // The held data, however old, without ever starting a compute (null when cold).
  function peek() {
    return cache.data;
  }
  return { get, stats, peek };
}

// Resolve traits for items that each carry a numeric `tokenId`: snapshot first
// (covers all 9911 minted parcels, zero RPC), then batched RPC for misses.
// Returns [{ item, traits }]; items whose RPC fetch rejects are dropped.
const RPC_BATCH_SIZE = 8;
async function resolveListingTraits(items, logTag = '[traits]') {
  const resolved = [];
  const needRpc = [];
  for (const item of items) {
    const traits = getSnapshotTraits(item.tokenId);
    if (traits) resolved.push({ item, traits });
    else needRpc.push(item);
  }
  if (needRpc.length > 0) {
    console.log(`${logTag} ${resolved.length} from snapshot, ${needRpc.length} via RPC fallback`);
    for (let i = 0; i < needRpc.length; i += RPC_BATCH_SIZE) {
      const batch = needRpc.slice(i, i + RPC_BATCH_SIZE);
      const settled = await Promise.allSettled(batch.map(it => getParcelTraits(it.tokenId)));
      for (let j = 0; j < settled.length; j++) {
        if (settled[j].status === 'fulfilled') resolved.push({ item: batch[j], traits: settled[j].value });
      }
    }
  }
  return resolved;
}

// ─── Wallet names (address → ENS name, else OpenSea username) ─────────────────
// Labels the From/To (sales) and Owner (listings) columns: walletNames.js.
// lookupAddress forward-verifies — the resolved name must itself resolve back to
// the address — so ENS names are spoof-safe. /sales and /offers show both kinds;
// the other pages show ENS only, through resolveEnsNames.
const { createWalletNames, openSeaNameFetcher, namesHandoffHandler, receiveNames } = require('./walletNames');
const walletNames = createWalletNames({
  lookupEns: (a) => withTimeout(getProvider().provider.lookupAddress(a), 8_000),
  fetchOpenSeaName: openSeaNameFetcher(OPENSEA_API_KEY),
});
const resolveEnsNames = walletNames.resolveEns;
app.get('/internal/names-handoff', namesHandoffHandler({ walletNames, token: HANDOFF_TOKEN }));

// ─── ALL LISTINGS ─────────────────────────────────────────────────────────────
// Fetches every active listing (paginate until exhausted), scores each against
// the pricing model, and returns the full dataset so the frontend can sort/filter.
//
// Two layers (2026-12-09: #2896 read "listed at 0.202, -7.3%" on /listings
// while its page said listed at 0.216 against 0.183-0.214). The OpenSea fetch is
// cached 5 minutes: some sellers reprice every minute (#2896's lowered 0.0003 a
// minute, then jumped 0.2012 -> 0.2162), and at 30 minutes the feed showed prices
// long gone. The estimates are NOT cached with it: they are priced on each read at
// the live floor and the live offer book (memoised until either moves), exactly
// as the parcel page prices, so the two always show the same estimate. Before,
// the feed kept the estimate from when it fetched, through floor moves and the
// value-rule deploy.
const LISTINGS_CACHE_TTL_MS = 5 * 60 * 1000;
// Browsers may show a listings payload while they refetch it, but not for long.
const LISTINGS_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
const LISTINGS_BACKOFF_MS = 60_000;
// Floor on the [refresh listings] button — same bound and reasoning as
// SALES_MIN_REFRESH_MS below.
const LISTINGS_MIN_REFRESH_MS = 60_000;

// The OpenSea side: every listing, its parcel's traits and the owner's ENS.
async function fetchAllListings() {
  const now = Date.now();
  const allListings = await fetchOpenSeaListings(); // paginate until cursor exhausted
  const resolved = await resolveListingTraits(allListings, '[listings]');
  const ensMap = await resolveEnsNames(resolved.map(({ item }) => item.owner));
  return { resolved, ensMap, totalListings: allListings.length, fetchedAt: now };
}

// The pricing side, on read. Same figures as /estimate: safeHedonic at the live
// floor, with the offer floor from the live offer book.
let pricedListingsMemo = { key: null, value: null };
function priceListings(raw, floor, floorIsLive) {
  const key = `${raw.fetchedAt}:${floor}:${offersKey()}`;
  if (pricedListingsMemo.key === key) return pricedListingsMemo.value;
  const { resolved, ensMap } = raw;
  const parcels = resolved.map(({ item, traits }) => {
    const pricing = estimatePrice(traits, floor);
    const pricingV2 = safeHedonic(traits, floor);
    // A listing IS an ask, so it is scored against the ask sub-model: comparing a
    // live listing to the bid side would mark every listing overpriced by the
    // width of the spread. Falls back to v1 if the shadow model faults.
    const model = pricingV2 ? pricingV2.on : pricing.estimatedValue;
    const discount = (model - item.listedPrice) / model;
    return {
      tokenId: traits.tokenId, traits, pricing, pricingV2,
      listedPrice: item.listedPrice, listedAt: item.listedAt, discount,
      owner: item.owner || null,
      ownerEns: item.owner ? (ensMap[item.owner.toLowerCase()] || null) : null,
    };
  });

  const value = { parcels, floor, floorIsLive, totalListings: raw.totalListings, fetchedAt: raw.fetchedAt, pricedAt: Date.now() };
  pricedListingsMemo = { key, value };
  return value;
}

// ─── SLIM LISTINGS ────────────────────────────────────────────────────────────
// The landing page's deals rail renders 20 cards but /listings hands it all ~145
// parcels with their full pricing breakdowns: 237KB, of which the v1 `pricing`
// object is 70KB and the v2 one 55KB, none of it displayed. This is the same
// cached dataset reduced to the fields the rail draws — 5x smaller, and the parse
// cost is what matters on a phone, not the compressed bytes.
//
// Deliberately not a second cache: it reads listingsResource, so both surfaces
// always agree and there is only ever one OpenSea fan-out.
app.use('/listings-slim', feedLimiter);

app.get('/listings-slim', async (req, res) => {
  try {
    const mode = typeof req.query.mode === 'string' ? req.query.mode : null;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const full = await listingsResource.get();

    let parcels = full.parcels || [];
    if (mode) parcels = parcels.filter(p => p?.traits?.mode === mode);
    parcels = [...parcels].sort((a, b) => b.discount - a.discount).slice(0, limit);

    res.set('Cache-Control', LISTINGS_CACHE_CONTROL);
    res.json({
      parcels: parcels.map(p => ({
        tokenId: p.tokenId,
        listedPrice: p.listedPrice,
        discount: p.discount,
        estimate: p.pricingV2 ? p.pricingV2.on : p.pricing?.estimatedValue ?? null,
        zone: p.traits?.zone ?? null,
        biome: p.traits?.biome ?? null,
        level: p.traits?.level ?? null,
        chroma: p.traits?.chroma ?? null,
        mode: p.traits?.mode ?? null,
        specialType: p.traits?.specialType ?? null,
        zoneCategory: p.pricing?.zoneCategory ?? null,
        biomeCategory: p.pricing?.biomeCategory ?? null,
      })),
      floor: full.floor,
      totalListings: full.totalListings,
      fetchedAt: full.fetchedAt,
    });
  } catch (err) {
    if (err instanceof ResourceUnavailableError) {
      return res.status(503).json({ error: 'Listings data temporarily unavailable. Try again shortly.' });
    }
    console.error('[listings-slim]', err.message);
    res.status(500).json({ error: 'Failed to fetch listings.' });
  }
});

// ─── COLLECTORS ───────────────────────────────────────────────────────────────
// Top holders by parcel count, with the sets each has completed.
//
// One Alchemy call returns every owner and the token ids they hold — 1,991 owners
// covering all 9,911 parcels, unpaginated — and everything after that is local:
// traits come from the minted snapshot and sets from detectSets, so ranking the
// whole collection costs exactly one upstream request rather than one per holder.
// ENS is resolved only for the page that is actually returned.
const COLLECTORS_TTL_MS = 30 * 60 * 1000;
const COLLECTORS_LIMIT = 100;
const COLLECTORS_NAME_TTL_MS = 60 * 60 * 1000;

async function fetchContractOwners() {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY not set');
  const url = `https://eth-mainnet.g.alchemy.com/nft/v3/${apiKey}/getOwnersForContract`
    + `?contractAddress=${TERRAFORMS_ADDRESS}&withTokenBalances=true`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Alchemy getOwnersForContract ${res.status}`);
  const json = await res.json();
  return json.owners || [];
}

// How many levels, biomes and zones a holding covers, against how many the collection
// has (20, 92 and 75), as terraforms.art/collectors shows them (2026-12-24).
const COVERAGE_KEYS = ['level', 'biome', 'zone'];
function coverageOf(traits) {
  return Object.fromEntries(COVERAGE_KEYS.map(k => [k, new Set(traits.map(t => t[k]).filter(v => v != null)).size]));
}
let collectionCoverage = null;
function coverageTotals() {
  if (!collectionCoverage && MINTED_TRAITS_SNAPSHOT) collectionCoverage = coverageOf([...MINTED_TRAITS_SNAPSHOT.values()]);
  return collectionCoverage;
}

async function computeCollectors() {
  const [owners, { price: floor }] = await Promise.all([fetchContractOwners(), getFloorPrice()]);
  const values = mintedValues(floor);

  // Portfolio value is the bid side, as for a wallet's total: what selling the
  // holding would realise. Every holder is valued, not just the largest by count,
  // so the value ranking finds a small, rare-heavy wallet the count ranking misses.
  const all = owners.map(o => {
    const ids = (o.tokenBalances || []).map(b => Number(b.tokenId)).filter(Number.isFinite);
    let value = 0, valueAsk = 0;
    for (const id of ids) {
      const v = values.get(id);
      if (v) { value += v.bid; valueAsk += v.ask; }
    }
    return { address: o.ownerAddress, tokenIds: ids, parcels: ids.length, value, valueAsk };
  });

  // Ties broken by address so the ordering is stable between refreshes rather
  // than reshuffling equal holders on every recompute.
  const byParcels = [...all].sort((a, b) => b.parcels - a.parcels || a.address.localeCompare(b.address));
  const byValue = [...all].sort((a, b) => b.value - a.value || b.parcels - a.parcels || a.address.localeCompare(b.address));
  const rankByParcels = new Map(byParcels.slice(0, COLLECTORS_LIMIT).map((r, i) => [r.address, i + 1]));
  const rankByValue = new Map(byValue.slice(0, COLLECTORS_LIMIT).map((r, i) => [r.address, i + 1]));
  // Each list's top 100; most holders are on both, so this is ~100-150 rows.
  const ranked = all.filter(r => rankByParcels.has(r.address) || rankByValue.has(r.address));

  const ensMap = await resolveEnsNames(ranked.map(r => r.address));

  const collectors = ranked.map(r => {
    // Snapshot misses would silently shrink a holding, so count what resolved and
    // report it — a collector whose traits are incomplete has unreliable sets.
    const traits = r.tokenIds.map(getSnapshotTraits).filter(Boolean);
    const sets = traits.length ? detectSets(traits) : [];
    const completed = sets.filter(s => s.completed);
    return {
      rankByParcels: rankByParcels.get(r.address) ?? null,
      rankByValue: rankByValue.get(r.address) ?? null,
      address: r.address,
      ens: ensMap[r.address.toLowerCase()] || null,
      parcels: r.parcels,
      value: Math.round(r.value * 100) / 100,
      valueAsk: Math.round(r.valueAsk * 100) / 100,
      traitsResolved: traits.length,
      coverage: coverageOf(traits),
      setsCompleted: completed.length,
      sets: completed.map(s => s.name),
    };
  });

  return {
    collectors,
    totalOwners: owners.length,
    totalParcels: all.reduce((sum, r) => sum + r.parcels, 0),
    totalValue: Math.round(all.reduce((sum, r) => sum + r.value, 0) * 10) / 10,
    coverageTotals: coverageTotals(),
    floor,
    fetchedAt: Date.now(),
  };
}

const collectorsResource = createCachedResource({
  compute: computeCollectors,
  ttlMs: COLLECTORS_TTL_MS,
  swr: true,   // ownership moves slowly; serving a stale list beats blocking on Alchemy
  ready: () => !!process.env.ALCHEMY_API_KEY,
});

const rawListingsResource = createCachedResource({
  compute: fetchAllListings,
  ttlMs: LISTINGS_CACHE_TTL_MS,
  backoffMs: LISTINGS_BACKOFF_MS,
  swr: true,
  ready: () => !!OPENSEA_API_KEY,
  minForceAgeMs: LISTINGS_MIN_REFRESH_MS,
});

// What every listings consumer reads: the cached fetch, priced now.
const listingsResource = {
  async get(opts) {
    const raw = await rawListingsResource.get(opts);
    const { price: floor, isLive: floorIsLive } = await getFloorPrice();
    return priceListings(raw, floor, floorIsLive);
  },
  stats: () => rawListingsResource.stats(),
};

app.use('/listings', feedLimiter);

// GET /listings
// Returns all active OpenSea listings scored against the pricing model.
//
// ?refresh=1 bypasses the 30-minute TTL — the [refresh listings] button. Without
// it the button re-serves the cached payload (swr means a stale hit only queues a
// background refresh, so new data appears a click late, if at all).
app.get('/listings', async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    res.set('Cache-Control', force ? 'no-store' : LISTINGS_CACHE_CONTROL);
    res.json(await listingsResource.get({ force }));
  } catch (err) {
    if (err instanceof ResourceUnavailableError) {
      return res.status(503).json({ error: 'Listings data temporarily unavailable. Try again shortly.' });
    }
    console.error('[listings]', err.message);
    res.status(500).json({ error: 'Failed to fetch listings.' });
  }
});

// ─── BEST OFFERS ──────────────────────────────────────────────────────────────
// The /offers page (2026-12-20): the mirror of /listings for the buy side. Every
// parcel's best live WETH offer, from the same funded offer book that floors the
// estimates (refreshParcelOffers above: item offers and the trait offers that
// cover a parcel, only while the bidder holds and has approved the WETH, never
// the owner's own bid). Ranked three ways, the top 100 of each: highest offer,
// highest against the model, newest. The collection-wide offer covers every
// parcel alike, so it is reported once instead of as 9,911 equal rows.
//
// "model" is the estimate as the site would show it with no offer under it
// (modelOn when an offer lifted it), so an offer above the model reads as such
// instead of being compared with itself.
const OFFERS_LIMIT = 100;
const OFFERS_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
// The ranking is built behind the response, not on it (2026-12-23). The first
// visitor after each 5-minute offer-book or floor refresh used to wait for the
// floor fetch, a re-rank of every parcel with an offer through the model, and
// an ENS lookup of every bidder and owner not looked up in 6 hours (six at a
// time, 8 s timeout each) — seconds, on a page few people open, so nearly every
// visit was that first one. Now each book refresh rebuilds the ranking at once,
// a request is answered with the last one built while any newer one builds, and
// names come from walletNames.names as on /sales: held names at once, missing
// ones looked up behind the response.
let offersMemo = { key: null, value: null };
let offersBuilding = null;

const slimEstimate = (e) => e && {
  on: e.on, off: e.off, modelOn: e.modelOn, offerFloor: e.offerFloor,
  tier: e.tier, group: e.group, tierReason: e.tierReason, grail: e.grail?.group ? { group: e.grail.group } : undefined,
  ...(e.lowConfidence ? { lowConfidence: e.lowConfidence } : {}),
};

async function buildOffers() {
  const { price: floor } = await getFloorPrice();
  const key = `${floor}:${offersKey()}:${ownerIndex.ready() ? 1 : 0}`;
  if (offersMemo.key === key) return offersMemo.value;
  const index = parcelOffersState.index;
  const now = Math.floor(Date.now() / 1000);
  const started = Date.now();
  const estimates = new Map();
  const { rows, parcels } = parcelOffers.rankParcelOffers(index, {
    now,
    limit: OFFERS_LIMIT,
    ownerOf: (id) => ownerIndex.byToken.get(id),
    modelFor: (id) => {
      const traits = getSnapshotTraits(id);
      const est = traits ? safeHedonic(traits, floor) : null;
      if (!est) return null;
      estimates.set(id, { traits, est });
      return est.modelOn ?? est.on;
    },
  });
  // Ask for the names now, behind this build, so they are held before anyone opens
  // the page; withMakerNames puts them on each response.
  const makers = rows.map(r => r.offer.maker);
  const owners = rows.map(r => ownerIndex.byToken.get(r.tokenId)).filter(Boolean);
  walletNames.names([...makers, ...owners]);
  const out = rows.map(({ tokenId, offer, model, vsModel }) => {
    const { traits, est } = estimates.get(tokenId) || { traits: getSnapshotTraits(tokenId), est: null };
    const v1 = traits ? estimatePrice(traits, floor) : null;
    const owner = ownerIndex.byToken.get(tokenId) || null;
    return {
      tokenId, traits, model, vsModel,
      owner,
      ownerEns: null,
      pricing: v1 ? { zoneCategory: v1.zoneCategory, biomeCategory: v1.biomeCategory } : null,
      pricingV2: slimEstimate(est),
      offer: { ...offer, makerEns: null },
    };
  }).filter(r => r.traits);
  const value = {
    parcels: out,
    parcelsWithOffers: parcels,
    collectionOffer: currentTopOffer() || null,
    floor,
    fetchedAt: parcelOffersState.at,
    pricedAt: Date.now(),
  };
  offersMemo = { key, value };
  console.log(`[offers] ranked ${parcels} parcels with offers in ${Date.now() - started} ms`);
  return value;
}

// The ranking to serve now. Every call checks for a newer one (one build at a
// time); only a call with nothing recent built — just after boot — waits for it.
function computeOffers() {
  if (!offersBuilding) {
    offersBuilding = buildOffers().finally(() => { offersBuilding = null; });
    offersBuilding.catch((err) => console.warn(`[offers] ranking failed: ${err.message}`));
  }
  const last = offersMemo.value;
  if (last && Date.now() - last.fetchedAt <= PARCEL_OFFERS_MAX_AGE_MS) return Promise.resolve(last);
  return offersBuilding;
}

app.use('/offers', feedLimiter);

app.get('/offers', async (_req, res) => {
  try {
    if (!parcelOffersState.index || Date.now() - parcelOffersState.at > PARCEL_OFFERS_MAX_AGE_MS) {
      if (!parcelOffersInFlight) refreshParcelOffers();
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({ error: 'Offer book loading. Try again in a minute.' });
    }
    if (Date.now() - parcelOffersState.at > PARCEL_OFFERS_REFRESH_MS && !parcelOffersInFlight) refreshParcelOffers();
    res.set('Cache-Control', OFFERS_CACHE_CONTROL);
    res.json(parcelOffers.withMakerNames(await computeOffers(), walletNames.names));
  } catch (err) {
    console.error('[offers]', err.message);
    res.status(500).json({ error: 'Failed to load offers.' });
  }
});

// ─── OPENSEA RECENT SALES ─────────────────────────────────────────────────────
// Live "sales vs. estimate" feed. Mirrors the caching + in-flight guard pattern
// cold-path fans out to RPC for traits on every
// scanned sale, so without the guard a burst of requests would multiply load.
const { computeRecentSales, bidAt } = require('./sales');
const SALES_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes, matches /listings
const SALES_BACKOFF_MS = 60_000;
// Floor on the [refresh sales] button: a forced recompute no more than once a
// minute per instance. The cold path is a 20–40s OpenSea + RPC fan-out, so this
// (plus the 5 req/min limiter) is what keeps the button from being a load amp.
const SALES_MIN_REFRESH_MS = 60_000;

const salesResource = createCachedResource({
  compute: () => computeRecentSales({
    apiKey: OPENSEA_API_KEY,
    fetchWithRetry,
    getParcelTraits,
    getFloorPrice,
    floorAt,
    offerAt: (ts) => bidAt(FLOOR_HISTORY, ts),
    parcelBidAt: saleBidFor,
    // names() queues OpenSea for the new buyers and sellers now, so a fresh sale
    // reaches /sales with its names instead of waiting for someone to open the page.
    resolveEns: async (addresses) => {
      const ens = await resolveEnsNames(addresses);
      walletNames.names(addresses);
      return ens;
    },
    topOffer: currentTopOffer,
    limit: 50,
  }),
  ttlMs: SALES_CACHE_TTL_MS,
  backoffMs: SALES_BACKOFF_MS,
  // Serve the cached feed and refresh behind it. This was false, which meant the
  // first visitor after each 30-minute expiry paid the full 20-40s OpenSea + RPC
  // fan-out while the page sat empty — once every half hour, someone waits.
  // The data is a feed of completed sales, so up to 30 minutes of staleness costs
  // that visitor nothing, and [refresh sales] still forces a live recompute.
  swr: true,
  ready: () => !!OPENSEA_API_KEY,
  minForceAgeMs: SALES_MIN_REFRESH_MS,
});

// GET /sales
// Returns up to 50 of the most recent OpenSea sales for the Terraforms
// collection, each stamped with our current estimate + signed error
// ((sale - estimate) / estimate). Non-ETH/WETH sales are counted but not
// priced (surfaced as `skippedNonEth`).
//
// ?refresh=1 bypasses the 30-minute TTL — the [refresh sales] button on the
// frontend. Bounded by SALES_MIN_REFRESH_MS server-side and the 5 req/min
// limiter, so it costs at most one recompute per minute however often it's hit.
app.get('/sales', async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    res.set('Cache-Control', force ? 'no-store' : FEED_CACHE_CONTROL);
    res.json(await salesResource.get({ force }));
  } catch (err) {
    if (err instanceof ResourceUnavailableError) {
      return res.status(503).json({ error: 'Sales data temporarily unavailable. Try again shortly.' });
    }
    console.error('[sales]', err.message);
    res.status(500).json({ error: 'Failed to fetch recent sales.' });
  }
});

// ─── SALES HISTORY ────────────────────────────────────────────────────────────
// Every sale since mint, exported nightly from the maintainer's sales DB (see
// salesHistory.js), plus the sales since the export: read from the chain within a
// minute, by the sales bot's rules (chainSales.js), or from OpenSea's feed above until
// the chain has been read. Filterable by mode, chroma, level, zone and biome; paged
// newest first.
//
// Its own path, not /sales/history: app.use('/sales', feedLimiter) would also
// match that, and a filter panel sends a request per click.
const { createSalesHistory } = require('./salesHistory');
function loadOptionalJson(name) {
  try { return require(`./${name}`); } catch { return null; }
}
const { createChainFeed } = require('./chainSales');
const salesExport = loadOptionalJson('sales-history.json');
const chainFeed = createChainFeed({ provider: () => getProvider().provider });
const salesHistory = createSalesHistory({
  history: salesExport,
  chainSales: chainFeed.sales,
  floorIndex: loadOptionalJson('floor-index.json'),
  getSnapshotTraits,
  floorHistory: () => FLOOR_HISTORY,
  parcelBidAt: saleBidFor,
  notSales: new Set((loadOptionalJson('not-sales.json')?.sales || []).map((s) => `${s.tx.toLowerCase()}:${s.tokenId}`)),
});

app.use('/sales-history', standardLimiter);
app.get('/sales-history', async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    // The live feed only tops up the history, so a cold one never blocks: serve
    // what the export holds and let the feed fill in behind.
    let live = null;
    if (force || salesResource.stats().warm) {
      try { live = await salesResource.get({ force }); } catch { /* history alone */ }
    } else {
      salesResource.get().catch(() => {});
    }
    const result = salesHistory.query(req.query, live);
    const names = walletNames.names(result.sales.flatMap(s => [s.seller, s.winner]));
    for (const s of result.sales) {
      const seller = s.seller ? names[s.seller.toLowerCase()] : null;
      const winner = s.winner ? names[s.winner.toLowerCase()] : null;
      s.sellerEns = seller?.ens ?? null;
      s.sellerOpenSea = seller?.openSea ?? null;
      s.winnerEns = winner?.ens ?? null;
      s.winnerOpenSea = winner?.openSea ?? null;
      const [, x, y] = PARCEL_CONSTANTS[s.tokenId] || [];
      s.position = Number.isInteger(x) && Number.isInteger(y) ? [x, y] : null;
      s.antennaOn = (antennaOverrides.get(s.tokenId) ?? MINTED_TRAITS_SNAPSHOT?.get(s.tokenId))?.antennaOn === true;
    }
    const { price: floor, isLive: floorIsLive } = await getFloorPrice();
    res.set('Cache-Control', force ? 'no-store' : FEED_CACHE_CONTROL);
    res.json({ ...result, floor, floorIsLive, liveFetchedAt: live?.fetchedAt ?? null });
  } catch (err) {
    console.error('[sales-history]', err.message);
    res.status(500).json({ error: 'Failed to load sales history.' });
  }
});

// ─── STATS ────────────────────────────────────────────────────────────────────
// Market cap is every parcel priced by the live model and summed: the 9,911
// minted parcels, then again with the 1,193 unminted ones, each valued at what it
// should be worth once minted (see resolveUnminted). Both sides of the band are
// summed, as for wallet totals — the bid side is what the collection would
// realise, the ask side what it is listed at. Pure arithmetic on snapshot traits,
// so it is cached per (floor, standing offers) rather than on a timer.
let marketCapCache = { key: null, value: null };
// Bid and ask for one parcel, falling back to v1 as wallet totals do.
function parcelBidAsk(traits, floor) {
  const v2 = safeHedonic(traits, floor);
  if (v2) return { bid: v2.off, ask: v2.on };
  const v1 = estimatePrice(traits, floor).estimatedValue;
  return { bid: v1, ask: v1 };
}

function sumValues(values) {
  let bid = 0, ask = 0, count = 0;
  for (const v of values) { bid += v.bid; ask += v.ask; count++; }
  return { bid: Math.round(bid * 10) / 10, ask: Math.round(ask * 10) / 10, count };
}

// tokenId -> { bid, ask } for every minted parcel in the snapshot, cached per
// (floor, standing offers). Shared by market cap and the collectors' portfolio values.
let mintedValuesCache = { key: null, value: null };
function mintedValues(floor) {
  const key = `${floor}:${offersKey()}`;
  if (mintedValuesCache.key === key) return mintedValuesCache.value;
  const value = new Map();
  for (const tokenId of MINTED_TRAITS_SNAPSHOT?.keys() || []) {
    const t = getSnapshotTraits(tokenId);
    if (t) value.set(tokenId, parcelBidAsk(t, floor));
  }
  mintedValuesCache = { key, value };
  return value;
}

function computeMarketCap(floor) {
  const key = `${floor}:${offersKey()}`;
  if (marketCapCache.key === key) return marketCapCache.value;
  const minted = sumValues(mintedValues(floor).values());
  const unminted = sumValues(UNMINTED_PARCELS.map(p => parcelBidAsk(unmintedTraits(p), floor)));
  const value = {
    minted,
    unminted,
    total: {
      bid: Math.round((minted.bid + unminted.bid) * 10) / 10,
      ask: Math.round((minted.ask + unminted.ask) * 10) / 10,
      count: minted.count + unminted.count,
    },
    // The naive figure most collections quote, for comparison.
    floorTimesSupply: Math.round(floor * minted.count * 10) / 10,
  };
  marketCapCache = { key, value };
  return value;
}

function summarizeListings(full, mintedCount) {
  const prices = (full.parcels || []).map(p => p.listedPrice).filter(x => x > 0).sort((a, b) => a - b);
  const m = prices.length >> 1;
  return {
    count: full.totalListings,
    shareOfSupply: mintedCount ? full.totalListings / mintedCount : null,
    lowest: prices.length ? prices[0] : null,
    median: prices.length ? (prices.length % 2 ? prices[m] : (prices[m - 1] + prices[m]) / 2) : null,
    totalAsk: Math.round(prices.reduce((a, b) => a + b, 0) * 10) / 10,
    // Listed below the model's listed-price estimate (see computeAllListings).
    belowEstimate: (full.parcels || []).filter(p => p.discount > 0).length,
    fetchedAt: full.fetchedAt,
  };
}

// GET /stats — market cap, sales volume, listing counts.
// Neither feed blocks: a cold listings cache would hold the page for the
// 20-40s OpenSea fan-out, so it is started in the background and the response
// says `listingsPending`; the page asks again. Sales volume comes from the
// nightly export alone until the live feed is warm.
app.use('/stats', standardLimiter);
app.get('/stats', async (_req, res) => {
  try {
    const { price: floor, isLive: floorIsLive } = await getFloorPrice();
    const marketCap = computeMarketCap(floor);

    let listings = null;
    if (listingsResource.stats().warm) {
      try { listings = summarizeListings(await listingsResource.get(), marketCap.minted.count); } catch { /* pending */ }
    } else {
      listingsResource.get().catch(() => {});
    }
    let live = null;
    if (salesResource.stats().warm) {
      try { live = await salesResource.get(); } catch { /* history alone */ }
    } else {
      salesResource.get().catch(() => {});
    }

    res.set('Cache-Control', listings ? FEED_CACHE_CONTROL : 'no-store');
    res.json({
      floor, floorIsLive,
      topOffer: currentTopOffer(),
      marketCap,
      sales: salesHistory.volumes(live),
      listings,
      listingsPending: !listings,
    });
  } catch (err) {
    console.error('[stats]', err.message);
    res.status(500).json({ error: 'Failed to compute stats.' });
  }
});

// Seed from tokenHTML (`const SEED=X;` — the SVG has none). Only for a parcel
// missing from parcel-constants.json; normally the baked value is used.
async function readSeedLive(tokenId) {
  try {
    const html = await withTimeout(getProvider().contract.tokenHTML(tokenId));
    const m = html.match(/\bSEED\s*=\s*(\d+)/);
    return m ? parseInt(m[1], 10) : null;
  } catch (err) {
    console.warn(`[traits] Token ${tokenId}: tokenHTML failed (${err.message}) — seed will be null`);
    return null;
  }
}

// X/Y coordinates from tokenSupplementalData via raw call (fallback, as above).
// The function returns a struct memory, which ABI-encodes as:
//   [0x20 outer pointer (32 bytes) | slot0 (32) | level (32) | xCoordinate (32) | yCoordinate (32) | ...]
// xCoordinate is at byte offset 96, yCoordinate at byte offset 128.
async function readCoordsLive(tokenId) {
  try {
    const { provider } = getProvider();
    const selector = ethers.id('tokenSupplementalData(uint256)').slice(0, 10);
    const arg = ethers.zeroPadValue(ethers.toBeHex(tokenId), 32);
    const raw = await withTimeout(provider.call({ to: TERRAFORMS_ADDRESS, data: selector + arg.slice(2) }));
    if (raw && raw.length >= 322) {
      return [Number(BigInt('0x' + raw.slice(194, 258))), Number(BigInt('0x' + raw.slice(258, 322)))];
    }
  } catch (err) {
    console.warn(`[traits] Token ${tokenId}: tokenSupplementalData failed (${err.message}) — x/y will be null`);
  }
  return [null, null];
}

// Antenna state on the Antenna contract: on/off is getAntennaStatus, not the
// tokenURI's Antenna attribute, which a v1-rendered parcel omits even with its
// antenna on — same rule as scripts/trait-record.js.
async function readAntennaLive(tokenId, attrs = []) {
  const { antennaContract: ac } = getProvider();
  let antennaOn;
  try {
    antennaOn = Number(await withTimeout(ac.getAntennaStatus(tokenId))) === 1;
  } catch (err) {
    antennaOn = attrs.find(a => a.trait_type === 'Antenna')?.value === 'On';
  }
  let antennaFirstTs = 0;
  if (antennaOn) {
    try {
      const rec = await withTimeout(ac.getFirstAntennaModification(tokenId));
      antennaFirstTs = Number(rec[2]);
    } catch (err) {
      // Reverts with "No antenna modifications" if never modified — leave at 0.
    }
  }
  return { antennaOn, antennaFirstTs };
}

// Antenna state for a parcel page: the nightly minted-traits snapshot, replaced
// by a live read when the event poller sees that parcel's antenna change. Only a
// parcel missing from both is read live here, so a page view costs no RPC.
const antennaOverrides = new Map(); // tokenId -> { antennaOn, antennaFirstTs }
async function antennaState(tokenId, attrs) {
  const live = antennaOverrides.get(tokenId);
  if (live) return live;
  const snap = MINTED_TRAITS_SNAPSHOT?.get(tokenId);
  if (snap && typeof snap.antennaOn === 'boolean') {
    return { antennaOn: snap.antennaOn, antennaFirstTs: snap.antennaFirstTs || 0 };
  }
  return readAntennaLive(tokenId, attrs);
}

// Parse all traits from tokenURI metadata
// Zone and Level are read from tokenURI attributes (trait_type "Zone" / "Level").
// tokenSupplementalData has a struct ABI mismatch and is not used.
//
// Everything here is served without a per-request RPC call: the tokenURI
// document from parcelStore, seed and x/y from parcel-constants.json, antenna
// from antennaState. includeSeed/includeCoords still let callers that never show
// those fields (the wallet grid, the feeds) skip them.
async function getParcelTraits(tokenId, { includeSeed = true, includeCoords = true } = {}) {
  try {
    const { attributes } = await parcelStore.get(tokenId);

    let zone = null, level = null, biome = null, chroma = null, mode = null,
        specialType = null, isOneOfOne = false, isGodmode = false, isS0 = false,
        isLith0like = false, isGm = false, isSynchro = false, mysteryValue = null, seed = null,
        x = null, y = null;

    {
      const attrs = attributes;
      const constants = PARCEL_CONSTANTS[Number(tokenId)];
      if (includeSeed) seed = constants ? constants[0] : await readSeedLive(tokenId);
      if (includeCoords) [x, y] = constants ? [constants[1], constants[2]] : await readCoordsLive(tokenId);

      zone = attrs.find(a => a.trait_type === 'Zone')?.value || null;
      level = parseInt(attrs.find(a => a.trait_type === 'Level')?.value ?? -1, 10);
      biome = parseInt(attrs.find(a => a.trait_type === 'Biome')?.value ?? -1, 10);
      if (level === -1) console.warn(`[traits] Token ${tokenId}: missing Level attribute`);
      if (biome === -1) console.warn(`[traits] Token ${tokenId}: missing Biome attribute`);
      chroma = attrs.find(a => a.trait_type === 'Chroma')?.value || 'Flow';
      mode = attrs.find(a => a.trait_type === 'Mode')?.value || 'Terrain';
      specialType = SPECIAL_TOKEN_LOOKUP[Number(tokenId)] || detectSpecialType(attrs) || null;
      isOneOfOne  = ONE_OF_ONE_IDS.has(Number(tokenId));
      isGodmode   = GODMODE_IDS.has(Number(tokenId));
      isLith0like = LITH0LIKE_IDS.has(Number(tokenId));
      isGm        = GM_IDS.has(Number(tokenId));
      isSynchro   = SYNCHRO_IDS.has(Number(tokenId));
      // S0 (Season 0) — parcels whose antenna was first turned on during the
      // V2 launch window (2023-12-24 → 2024-01-13 UTC). Antenna state and
      // activation timestamps live on a separate contract; see antennaState.
      const { antennaOn, antennaFirstTs } = await antennaState(Number(tokenId), attrs);
      isS0 = computeIsS0(antennaOn, antennaFirstTs);
      // '???' trait — the watermark level, controlling how much of the parcel surface is flooded by
      // the liquid animation. Derived from Perlin Noise; locked on-chain but delegatable to an external
      // contract. Present on ~89% of tokens. Not used in pricing (collection-wide distribution, no
      // rarity correlation). Surfaced as a high/low outlier flag — see MYSTERY_P5/MYSTERY_P95 in snapshotTraits.js.
      const rawMystery = attrs.find(a => a.trait_type === '???')?.value;
      mysteryValue = rawMystery != null ? Number(rawMystery) : null;
    }

    return {
      tokenId: Number(tokenId),
      zone,
      level: isNaN(level) ? null : level,
      biome: isNaN(biome) ? null : biome,
      chroma,
      mode,
      specialType,
      isOneOfOne,
      isGodmode,
      isS0,
      isLith0like,
      isGm,
      isSynchro,
      mysteryValue,
      mysteryOutlier: mysteryOutlierFlag(mysteryValue),
      seed,
      x,
      y,
      blade: bladeIndexOf(tokenId, { mode, biome: isNaN(biome) ? null : biome, seed }),
    };
  } catch (err) {
    console.error(`Error fetching traits for token ${tokenId}:`, err);
    throw new Error(`Could not fetch traits for parcel ${tokenId}`);
  }
}

// GET /image/:tokenId — serves the on-chain SVG from the parcel store.
// Note: parcels can change mode (terraform/daydream), so no long-term caching.
// Locks an SVG response down so any inline scripts in on-chain markup can't
// execute if the URL is opened directly in a browser tab. Inline styles are
// still allowed — Terraforms SVGs animate via <style> blocks with keyframes.
function setSvgResponseHeaders(res) {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
}

app.get('/image/:tokenId', async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.tokenId)) return res.status(400).send('Invalid token ID');
    const tokenId = parseInt(req.params.tokenId, 10);
    if (tokenId < 1 || tokenId > 9911) {
      return res.status(400).send('Invalid token ID');
    }

    const { svgGz } = await parcelStore.get(tokenId);
    if (!svgGz) return res.status(500).send('Unrecognised image format in tokenURI');

    setSvgResponseHeaders(res);
    // A parcel's image changes when it is dreamed, terraformed or its antenna
    // is switched, so it is not immutable: an hour fresh, then served stale while
    // the browser revalidates (a 304 via the ETag when nothing changed).
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    res.setHeader('Vary', 'Accept-Encoding');
    // The store holds the SVG gzipped; send those bytes as-is to anyone who takes gzip.
    if (req.acceptsEncodings('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.send(svgGz);
    }
    return res.send(zlib.gunzipSync(svgGz));
  } catch (err) {
    console.error(`[image] ${req.params.tokenId}:`, err.message);
    const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 277 400" width="277" height="400"><rect width="277" height="400" fill="#1a1918"/><text x="138" y="185" font-size="80" text-anchor="middle" dominant-baseline="middle">⛱</text><text x="138" y="260" font-family="monospace" font-size="11" fill="#ffffff" opacity="0.4" text-anchor="middle">parcel did not load</text></svg>`;
    setSvgResponseHeaders(res);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(fallbackSvg);
  }
});

// ─── PARCEL OWNER ─────────────────────────────────────────────────────────────
// Who holds a parcel right now, for the owner row on the parcel page. ownerOf is
// one RPC call. The event poller drops a parcel's entry as soon as it sees a
// Transfer (startup, below), so a sale shows its new owner within about a
// minute however long the TTL; the TTL only backstops a missed event. Sized for
// the whole collection so a walk over every parcel page can't evict its way
// back to one ownerOf per request. A parcel in a loan escrow reports the escrow
// contract, which is the truth on chain.
const OWNER_TTL_MS = 30 * 60 * 1000;
const ownerCache = new Map();   // tokenId -> { address, at }

async function getOwner(tokenId) {
  if (ownerIndex.ready()) {
    const indexed = ownerIndex.ownerOf(tokenId);
    if (indexed) return ethers.getAddress(indexed);
  }
  const hit = ownerCache.get(tokenId);
  if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.address;
  try {
    const address = await withTimeout(getProvider().contract.ownerOf(tokenId), 8_000);
    ownerCache.set(tokenId, { address, at: Date.now() });
    if (ownerCache.size > 12000) {
      for (const k of ownerCache.keys()) { ownerCache.delete(k); if (ownerCache.size <= 10000) break; }
    }
    return address;
  } catch (err) {
    // The owner is context, never a reason to fail the estimate.
    console.warn(`[owner] ${tokenId}: ${err.message}`);
    return null;
  }
}

// The owner's ENS name, waiting at most a few seconds. A slower lookup still
// finishes and lands in the ENS cache, so the next view shows the name.
async function ownerEnsName(address) {
  if (!address) return null;
  try {
    const names = await withTimeout(resolveEnsNames([address]), 3_000);
    return names[address.toLowerCase()] || null;
  } catch {
    return null;
  }
}

// GET /estimate/:tokenId
app.get('/estimate/:tokenId', async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.tokenId)) return res.status(400).json({ error: 'Invalid token ID (must be 1–9911)' });
    const tokenId = parseInt(req.params.tokenId, 10);
    if (tokenId < 1 || tokenId > 9911) {
      return res.status(400).json({ error: 'Invalid token ID (must be 1–9911)' });
    }

    const [traits, { price: floor, isLive: floorIsLive }, ownerAddress] = await Promise.all([
      getParcelTraits(tokenId),
      getFloorPrice(),
      getOwner(tokenId),
    ]);
    const pricing = estimatePrice(traits, floor);
    // v1, kept alongside for /legacy. The headline estimate is pricingV2.
    const pricingV2 = safeHedonic(traits, floor);
    const [listing, ownerEns] = await Promise.all([getBestListing(tokenId), ownerEnsName(ownerAddress)]);
    const owner = ownerAddress ? { address: ownerAddress, ens: ownerEns } : null;

    res.setHeader('Cache-Control', PRICE_CACHE_CONTROL);
    res.json({ tokenId, traits, pricing, pricingV2, evidence: evidenceFor(traits), listing, owner, floorIsLive });
  } catch (err) {
    console.error(`[estimate] ${req.params.tokenId}:`, err.message);
    res.status(500).json({ error: 'Failed to fetch parcel data.' });
  }
});

// GET /wallet/:address
// Up to this many wallets in one combined view — a collector's parcels spread
// across a vault and a hot wallet, say. Each costs its own enumeration, so the
// cap bounds the RPC one request can trigger.
const MAX_AGGREGATE_WALLETS = 4;
const MAX_WALLET_TOKENS = 500;        // per wallet, as before
const MAX_AGGREGATE_TOKENS = 1000;    // across all of them
const { walletTokenIds } = require('./walletTokens');

// The name to show for a wallet: its primary ENS name, or else the name that
// was typed for it — which just resolved to this address, so it is a true name
// for the wallet even when no reverse record is set (vault.example.eth, say).
function walletDisplayName(ensMap, w) {
  return ensMap[w.address.toLowerCase()] || (ethers.isAddress(w.input) ? null : w.input.toLowerCase());
}

// Forward ENS (name -> address) cache. /wallet and /collection resolve every
// name they're given, and the helper re-asks after each edit, so without it the
// same names cost several RPC calls each time. A resolved name is kept 10 min
// (a name can be repointed, so not long); a name with no address 2 min. Lookups
// that fail or time out are not cached. Bounded, as walletNames.js is.
const ensAddressCache = new Map(); // lc name -> { address: string|null, ts }
const ENS_ADDRESS_TTL_MS = 10 * 60 * 1000;
const ENS_ADDRESS_MISS_TTL_MS = 2 * 60 * 1000;
const ENS_ADDRESS_CACHE_MAX = 5_000;

// ENS name or address -> checksummed address, or throws a user-facing message.
async function resolveWalletInput(input) {
  if (ethers.isAddress(input)) return ethers.getAddress(input);
  const safe = String(input).slice(0, 100).replace(/[<>"']/g, '');
  const key = String(input).toLowerCase();
  const hit = ensAddressCache.get(key);
  const now = Date.now();
  let resolved;
  if (hit && now - hit.ts < (hit.address ? ENS_ADDRESS_TTL_MS : ENS_ADDRESS_MISS_TTL_MS)) {
    resolved = hit.address;
  } else {
    try {
      // Supports .eth names including emoji ENS like 🐒.eth
      resolved = await withTimeout(getProvider().provider.resolveName(input), 10_000);
    } catch {
      throw Object.assign(new Error(`Invalid address or unresolvable name: ${safe}`), { status: 400 });
    }
    ensAddressCache.delete(key);
    ensAddressCache.set(key, { address: resolved || null, ts: now });
    if (ensAddressCache.size > ENS_ADDRESS_CACHE_MAX) {
      for (const k of ensAddressCache.keys()) {
        ensAddressCache.delete(k);
        if (ensAddressCache.size <= ENS_ADDRESS_CACHE_MAX * 0.9) break;
      }
    }
    if (resolved) console.log(`[wallet] ENS resolved: ${safe} → ${resolved}`);
  }
  if (!resolved) throw Object.assign(new Error(`Could not resolve ENS name: ${safe}`), { status: 400 });
  return resolved;
}

// GET /wallet/:address — one wallet, or up to MAX_AGGREGATE_WALLETS separated by
// commas (/wallet/example.eth,vault.example.eth), viewed as if one entity held every
// parcel: one grid, one set of totals, and sets detected across all of them.
app.get('/wallet/:address', async (req, res) => {
  try {
    const inputs = [];
    for (const raw of String(req.params.address).split(',')) {
      const v = raw.trim();
      if (v && !inputs.some(x => x.toLowerCase() === v.toLowerCase())) inputs.push(v);
    }
    if (inputs.length === 0) return res.status(400).json({ error: 'Enter an address or ENS name.' });
    if (inputs.length > MAX_AGGREGATE_WALLETS) {
      return res.status(400).json({ error: `Up to ${MAX_AGGREGATE_WALLETS} addresses at a time.` });
    }

    let resolved;
    try {
      resolved = await Promise.all(inputs.map(async input => ({ input, address: await resolveWalletInput(input) })));
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    // Two names can point at one wallet; count it once.
    const wallets = [];
    for (const w of resolved) {
      if (!wallets.some(x => x.address.toLowerCase() === w.address.toLowerCase())) wallets.push(w);
    }
    const address = wallets[0].address;

    // Which parcels: from the owner index (one balanceOf per wallet to check
    // it), or on-chain where the index disagrees or isn't loaded. See walletTokens.js.
    const { tokenIds, holderOf } = await walletTokenIds(wallets, {
      ownerIndex,
      contract: getProvider().contract,
      withTimeout,
      maxPerWallet: MAX_WALLET_TOKENS,
      maxTotal: MAX_AGGREGATE_TOKENS,
    });
    const count = wallets.reduce((n, w) => n + w.totalParcels, 0);
    const fetchCount = wallets.reduce((n, w) => n + w.fetchCount, 0);

    const { price: liveFloor, isLive: floorIsLive } = await getFloorPrice();

    if (fetchCount === 0) {
      const ensMap0 = await resolveEnsNames(wallets.map(w => w.address));
      return res.json({
        address, ens: walletDisplayName(ensMap0, wallets[0]), parcels: [], sets: [],
        totalParcels: count, fetchedParcels: 0,
        totalEstimatedValue: 0, totalListedValue: 0, floor: liveFloor, floorIsLive,
        wallets: wallets.map(w => ({ input: w.input, address: w.address, ens: walletDisplayName(ensMap0, w), totalParcels: w.totalParcels, fetchedParcels: 0 })),
        aggregate: wallets.length > 1,
      });
    }

    // Batch fetch live traits for all tokens (needed for accurate set detection
    // and for the trait filters on the portfolio grid).
    //
    // The wallet grid never renders seed or x/y, so those two RPC round trips
    // are skipped — that is what keeps a 100+ parcel wallet inside the budget.
    // Concurrency stays inside the ~20-50 band public RPCs tolerate: each
    // parcel is now one tokenURI call plus an antenna call only when the
    // antenna is on, so a batch of 12 peaks around 24 requests in flight.
    //
    // Same walltime guard as the on-chain enumeration (walletTokens.js) — without one, a
    // 500-parcel wallet can hold the request open (and keep spending RPC) long
    // after the client has given up.
    const BATCH_SIZE = 12;
    const TRAIT_BUDGET_MS = 45_000;
    const traitStart = Date.now();
    let traitsTruncated = false;
    const liveTraits = new Map();
    for (let i = 0; i < tokenIds.length; i += BATCH_SIZE) {
      if (Date.now() - traitStart > TRAIT_BUDGET_MS) {
        traitsTruncated = true;
        console.warn(`[wallet] ${address}: trait fetch budget exhausted at ${liveTraits.size}/${tokenIds.length} parcels`);
        break;
      }
      const batch = tokenIds.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(id => getParcelTraits(id, { includeSeed: false, includeCoords: false })),
      );
      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === 'fulfilled') {
          liveTraits.set(Number(batch[j]), r.value);
        } else {
          console.warn(`[wallet] Token ${batch[j]}: trait fetch failed — ${r.reason?.message || r.reason}`);
        }
      }
    }

    // Assemble in enumeration order, backfilling anything the budget or a
    // failed fetch left behind from the baked snapshot. A parcel with slightly
    // stale chroma/mode is far better than one that silently vanishes from its
    // owner's portfolio — which is what the old code did, dropping 16 of this
    // wallet's 111 parcels and taking every Terraform-mode parcel with them.
    let snapshotFallbacks = 0;
    let unresolvedParcels = 0;
    const allParcels = [];
    for (const rawId of tokenIds) {
      const id = Number(rawId);
      const live = liveTraits.get(id);
      if (live) {
        allParcels.push(live);
        continue;
      }
      const snap = getSnapshotTraits(id);
      if (snap) {
        snapshotFallbacks++;
        allParcels.push({ ...snap, traitsFromSnapshot: true });
      } else {
        unresolvedParcels++;
        console.warn(`[wallet] Token ${id}: no live traits and no snapshot entry — omitted`);
      }
    }
    if (snapshotFallbacks > 0) {
      console.warn(`[wallet] ${address}: ${snapshotFallbacks} parcel(s) served from snapshot traits`);
    }

    // Set detection runs on all parcels
    // With members, each set lists the tokenIds that count toward it, so a set
    // chip on the wallet page can show those parcels.
    const sets = detectSets(allParcels, { members: true });

    // Every enumerated parcel is priced and returned. estimatePrice/safeHedonic
    // are pure arithmetic on traits already in hand, and a parcel serialises to
    // well under 1KB, so even the 500-parcel cap lands around 0.5MB — cheap
    // enough that withholding parcels from an owner's own portfolio (and from
    // the grid's trait filters) isn't a trade worth making.
    const pricedParcels = allParcels.map(p => ({
      tokenId: p.tokenId,
      traits: p,
      pricing: estimatePrice(p, liveFloor),
      pricingV2: safeHedonic(p, liveFloor),
      holder: holderOf.get(Number(p.tokenId)) || null,
    }));

    // Portfolio totals use the BID side: a collection is worth what selling it
    // realises, and selling a hundred parcels means taking offers, not waiting for
    // a hundred listings to be hit. Totalling the ask side would overstate a wallet
    // by the whole spread. Both ends are returned so the UI can show the range.
    const parcelValue = (p, v2) => (v2 ? v2.off : p.estimatedValue);
    const askValue = (p, v2) => (v2 ? v2.on : p.estimatedValue);
    // Every parcel is in pricedParcels now, so the totals are a straight sum —
    // no separate remainder pass.
    const totalEstimatedValue = pricedParcels.reduce((sum, p) => sum + parcelValue(p.pricing, p.pricingV2), 0);
    const totalListedValue = pricedParcels.reduce((sum, p) => sum + askValue(p.pricing, p.pricingV2), 0);

    // ENS for each wallet, so the UI can name a collector the way the listings
    // and sales tables already do rather than showing a raw address.
    const ensMap = await resolveEnsNames(wallets.map(w => w.address));
    const walletEns = walletDisplayName(ensMap, wallets[0]);
    const fetchedBy = new Map();
    for (const p of pricedParcels) if (p.holder) fetchedBy.set(p.holder, (fetchedBy.get(p.holder) || 0) + 1);

    res.json({
      address,
      ens: walletEns,
      totalParcels: count,
      fetchedParcels: allParcels.length,
      // Parcels whose live trait fetch didn't land, served from the baked
      // snapshot instead — present and priced, but chroma/mode/level may lag.
      snapshotFallbacks,
      unresolvedParcels,
      parcels: pricedParcels,
      sets,
      totalEstimatedValue: Math.round(totalEstimatedValue * 1000) / 1000,
      totalListedValue: Math.round(totalListedValue * 1000) / 1000,
      floor: liveFloor,
      floorIsLive,
      // true when the trait budget cut the walk short — totals below are a
      // floor on the real figure, not the whole wallet.
      traitsTruncated,
      // Every wallet in the view; one entry for a plain single-wallet request.
      wallets: wallets.map(w => ({
        input: w.input,
        address: w.address,
        ens: walletDisplayName(ensMap, w),
        totalParcels: w.totalParcels,
        fetchedParcels: fetchedBy.get(w.address) || 0,
      })),
      aggregate: wallets.length > 1,
    });
  } catch (err) {
    console.error(`[wallet] ${req.params.address}:`, err.message);
    res.status(500).json({ error: 'Failed to fetch wallet data.' });
  }
});

// ─── WALLET ACTIVITY ──────────────────────────────────────────────────────────
// Terraforms-only activity feed for a wallet (or comma-separated group): buys,
// sells, listings, offers, mints and transfers. Lazy-fetched when the user opens
// the [tf activity] tab on WalletView, with a small bounded cache (40 entries,
// 2 min) so Render's 259 MB V8 heap stays flat.
const ACTIVITY_CACHE_TTL_MS = 2 * 60 * 1000;
const ACTIVITY_CACHE_MAX = 40;
const activityCache = new Map();

app.use('/wallet/:address/activity', standardLimiter);
app.get('/wallet/:address/activity', async (req, res) => {
  try {
    const inputs = [];
    for (const raw of String(req.params.address).split(',')) {
      const v = raw.trim();
      if (v && !inputs.some(x => x.toLowerCase() === v.toLowerCase())) inputs.push(v);
    }
    if (inputs.length === 0) return res.status(400).json({ error: 'Enter an address or ENS name.' });
    if (inputs.length > MAX_AGGREGATE_WALLETS) {
      return res.status(400).json({ error: `Up to ${MAX_AGGREGATE_WALLETS} addresses at a time.` });
    }

    let resolved;
    try {
      resolved = await Promise.all(inputs.map(async input => ({ input, address: await resolveWalletInput(input) })));
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    const wallets = [];
    for (const w of resolved) {
      if (!wallets.some(x => x.address.toLowerCase() === w.address.toLowerCase())) wallets.push(w);
    }
    const addrs = wallets.map(w => w.address.toLowerCase());
    const cacheKey = [...addrs].sort().join(',');
    const force = req.query.refresh === '1' || req.query.refresh === 'true';

    let base = !force ? activityCache.get(cacheKey) : null;
    if (base && Date.now() - base.fetchedAt >= ACTIVITY_CACHE_TTL_MS) base = null;

    if (!base) {
      const addrSet = new Set(addrs);
      const liveSales = salesResource.stats().warm ? salesResource.peek() : null;
      const sales = salesHistory.forWallets(addrSet, liveSales);
      const warnings = [];

      const [transferRes, orderRes] = await Promise.all([
        Promise.allSettled(addrs.map(a => fetchAlchemyTransfers(a, {
          alchemyApiKey: process.env.ALCHEMY_API_KEY,
          fetchWithRetry,
        }))),
        Promise.allSettled(addrs.map(a => fetchOpenSeaOrders(a, {
          apiKey: OPENSEA_API_KEY,
          fetchWithRetry,
        }))),
      ]);

      const transfers = [];
      for (const r of transferRes) {
        if (r.status === 'fulfilled') transfers.push(...r.value);
        else warnings.push('transfers/mints partially unavailable');
      }
      const orderEvents = [];
      for (const r of orderRes) {
        if (r.status === 'fulfilled') orderEvents.push(...r.value);
        else warnings.push('listings/offers partially unavailable');
      }

      const liveListings = rawListingsResource.peek()?.resolved?.map(({ item, traits }) => ({
        ...item, traits,
      })) || [];
      const activeOffers = parcelOffersState.used || [];

      const { events, counts } = mergeWalletActivity({
        wallets: addrs,
        sales,
        transfers,
        orderEvents,
        activeListings: liveListings,
        activeOffers,
        getTraits: getSnapshotTraits,
      });

      base = {
        addresses: wallets.map(w => w.address),
        events,
        counts,
        warnings: [...new Set(warnings)],
        fetchedAt: Date.now(),
      };
      activityCache.delete(cacheKey);
      activityCache.set(cacheKey, base);
      if (activityCache.size > ACTIVITY_CACHE_MAX) {
        const oldest = activityCache.keys().next().value;
        activityCache.delete(oldest);
      }
    }

    // Attach ENS / OpenSea usernames on a shallow copy so background name lookups appear.
    const counterparties = base.events.flatMap(e => [e.from, e.to]).filter(Boolean);
    const names = walletNames.names(counterparties);
    const events = base.events.map(e => {
      const fn = e.from ? names[e.from.toLowerCase()] : null;
      const tn = e.to ? names[e.to.toLowerCase()] : null;
      return {
        ...e,
        fromEns: fn?.ens ?? null,
        fromOpenSea: fn?.ens ? null : (fn?.openSea ?? null),
        toEns: tn?.ens ?? null,
        toOpenSea: tn?.ens ? null : (tn?.openSea ?? null),
      };
    });

    res.set('Cache-Control', force ? 'no-store' : 'public, max-age=60, stale-while-revalidate=120');
    res.json({ ...base, events });
  } catch (err) {
    console.error(`[wallet-activity] ${req.params.address}:`, err.message);
    res.status(500).json({ error: 'Failed to load wallet activity.' });
  }
});

// ─── UNMINTED PARCELS ──────────────────────────────────────────────────────────
const {
  parseUnmintedCoords,
  buildUnmintedSvg,
  buildUnmintedHtml,
} = require('./unmintedRenderer');
const UNMINTED_PARCELS = require('./unminted-parcels.json');
// Build lookup maps: by coordinate and by sequential ID
const UNMINTED_LOOKUP    = new Map(UNMINTED_PARCELS.map(p => [`${p.level}/${p.x}/${p.y}`, p]));
const UNMINTED_ID_LOOKUP = new Map(UNMINTED_PARCELS.map(p => [p.id, p]));

// Animation data (grid + colors + exact on-chain easing per parcel) — optional,
// loaded separately.
// UNMINTED_ANIM_LOOKUP: keyed by coord, includes inline fontData (used by
//   /unminted/search, /unminted/html/:coords, and /unminted/svg/:coords).
// UNMINTED_ANIM_BY_ID: keyed by sequential id, fontIndex only (legacy alias
//   for /unminted/anim/:id).
// UNMINTED_FONT_ARRAY: served on-demand via /unminted/font/:idx.
let UNMINTED_ANIM_LOOKUP = new Map();
let UNMINTED_ANIM_BY_ID  = new Map();
let UNMINTED_FONT_ARRAY  = [];
try {
  const animData = require('./unminted-animation.json');
  try { UNMINTED_FONT_ARRAY = require('./unminted-fonts.json'); } catch(_) {}
  for (const p of animData) {
    const light = {
      grid: p.grid, colors: p.colors, seed: p.seed, resource: p.resource,
      chars: p.chars || {},
      fontSize: p.fontSize || 15,
      fontWeight: p.fontWeight || null,
      animClasses: p.animClasses || [],
      easing: p.easing || 'steps(1)',
      isPlague: !!p.isPlague,
      altColors: p.altColors || null,
      bgDuration: p.bgDuration || 0,
      bgDelay: p.bgDelay || 0,
      fontIndex: p.fontIndex ?? null,
    };
    UNMINTED_ANIM_LOOKUP.set(`${p.level}/${p.x}/${p.y}`, {
      ...light,
      fontData: light.fontIndex != null ? UNMINTED_FONT_ARRAY[light.fontIndex] : null,
    });
  }
  for (const parcel of UNMINTED_PARCELS) {
    const full = UNMINTED_ANIM_LOOKUP.get(`${parcel.level}/${parcel.x}/${parcel.y}`);
    if (full) {
      const { fontData, ...rest } = full;
      UNMINTED_ANIM_BY_ID.set(parcel.id, rest);
    }
  }
  console.log(`[startup] Animation data loaded for ${UNMINTED_ANIM_LOOKUP.size} unminted parcels`);
} catch(e) {
  console.warn('[startup] unminted-animation.json not found — animations disabled');
}

function lookupUnmintedByParam(raw) {
  if (typeof raw !== 'string') return null;
  const parsed = parseUnmintedCoords(raw);
  if (parsed) return UNMINTED_LOOKUP.get(parsed.key) || null;
  if (/^\d+$/.test(raw.trim())) {
    const id = parseInt(raw.trim(), 10);
    return UNMINTED_ID_LOOKUP.get(id) || null;
  }
  return null;
}

// Static frame-0 SVG and exact on-chain animated HTML for unminted parcels.
// Mounted with imageLimiter (1000/min, matching /image/:tokenId) before the
// 200/min /unminted limiter so /traits pages with dozens of unminted cards
// never 429 on shift-refresh or rapid hover.
app.get('/unminted/svg/:coords', imageLimiter, (req, res) => {
  const parcel = lookupUnmintedByParam(req.params.coords);
  if (!parcel) return res.status(404).send('Unminted parcel not found');
  const anim = UNMINTED_ANIM_LOOKUP.get(`${parcel.level}/${parcel.x}/${parcel.y}`);
  if (!anim) return res.status(503).send('Animation data unavailable');
  const svg = buildUnmintedSvg(anim, anim.fontData);
  setSvgResponseHeaders(res);
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.send(svg);
});

app.get('/unminted/html/:coords', imageLimiter, (req, res) => {
  const parcel = lookupUnmintedByParam(req.params.coords);
  if (!parcel) return res.status(404).send('Unminted parcel not found');
  const anim = UNMINTED_ANIM_LOOKUP.get(`${parcel.level}/${parcel.x}/${parcel.y}`);
  if (!anim) return res.status(503).send('Animation data unavailable');
  const html = buildUnmintedHtml(anim, anim.fontData);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.send(html);
});

app.use('/unminted', standardLimiter);

// Shared handler: resolve a parcel, price it, and attach anim data
// Pricing traits for an unminted parcel. Derivable special flags are computed
// from parcel data; isS0 / isGodmode / isOneOfOne / isLith0like require manual
// curation — not applicable to unminted.
// isGm: Terrain + Biome 71 + low ??? (mirrors minted logic; visual pattern derives from these traits).
function unmintedTraits(parcel) {
  const isGm = parcel.biome === 71 && parcel.mode === 'Terrain'
    && parcel.mysteryValue != null && parcel.mysteryValue < MYSTERY_P5;
  const coords = `${parcel.level}-${parcel.x}-${parcel.y}`;
  return { ...parcel, coords, isS0: false, isGodmode: false, isOneOfOne: false, isLith0like: false, isGm, isSynchro: !!parcel.isSynchro };
}

async function resolveUnminted(parcel, res) {
  const { price: floor, isLive: floorIsLive } = await getFloorPrice();
  const traits   = unmintedTraits(parcel);
  const pricing  = estimatePrice(traits, floor);
  // Unminted parcels carry every feature the hedonic model reads — zone, biome,
  // level, chroma, mode, mysteryValue are all known from the queue data, only the
  // on-chain token doesn't exist yet. So this is the same estimate a minted parcel
  // gets, not a level-only approximation, and it is what the parcel should be
  // worth once minted rather than what the mint costs.
  const pricingV2 = safeHedonic(traits, floor);
  const animData = UNMINTED_ANIM_LOOKUP.get(`${parcel.level}/${parcel.x}/${parcel.y}`) || null;
  res.setHeader('Cache-Control', PRICE_CACHE_CONTROL);
  res.json({ traits, pricing, pricingV2, evidence: evidenceFor(traits), floorIsLive, animData });
}

// GET /unminted/search?coords=1-0-3  — canonical lookup by Hypercastle coordinates
// GET /unminted/search?level=L&x=X&y=Y  — lookup by coordinates
// GET /unminted/search?id=N  — legacy lookup by sequential id (1–1193)
app.get('/unminted/search', async (req, res) => {
  try {
    if (req.query.coords !== undefined) {
      const parsed = parseUnmintedCoords(String(req.query.coords));
      if (!parsed) {
        return res.status(400).json({ error: 'Invalid coordinates (expected e.g. 1-0-3).' });
      }
      const parcel = UNMINTED_LOOKUP.get(parsed.key);
      if (!parcel) return res.status(404).json({ error: `No unminted parcel found at Level ${parsed.level} at {${parsed.x}, ${parsed.y}}.` });
      return await resolveUnminted(parcel, res);
    }

    if (req.query.id !== undefined) {
      const id = parseInt(req.query.id, 10);
      if (isNaN(id) || id < 1 || id > UNMINTED_PARCELS.length) {
        return res.status(400).json({ error: `Unminted ID must be between 1 and ${UNMINTED_PARCELS.length}.` });
      }
      const parcel = UNMINTED_ID_LOOKUP.get(id);
      if (!parcel) return res.status(404).json({ error: `Unminted parcel #${id} not found.` });
      return await resolveUnminted(parcel, res);
    }

    const level = parseInt(req.query.level, 10);
    const x     = parseInt(req.query.x, 10);
    const y     = parseInt(req.query.y, 10);
    if (isNaN(level) || isNaN(x) || isNaN(y)) {
      return res.status(400).json({ error: 'Provide coords=L-x-y, level=L&x=X&y=Y, or id=N.' });
    }
    const parcel = UNMINTED_LOOKUP.get(`${level}/${x}/${y}`);
    if (!parcel) return res.status(404).json({ error: `No unminted parcel found at Level ${level} at {${x}, ${y}}.` });
    return await resolveUnminted(parcel, res);
  } catch (err) {
    console.error('[unminted/search]', err.message);
    res.status(500).json({ error: 'Failed to fetch unminted parcel data.' });
  }
});

// Lightweight per-parcel anim data for thumbnail cards — no fontData inline
// (fonts are fetched separately so duplicates dedupe across cards).
app.get('/unminted/anim/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const data = UNMINTED_ANIM_BY_ID.get(id);
  if (!data) return res.status(404).json({ error: 'not found' });
  res.set('Cache-Control', 'public, max-age=86400');
  res.json(data);
});

// One font (by index 0..93) as base64 woff2. Heavily cached — the 94 fonts
// are static, deployed with the build.
app.get('/unminted/font/:idx', (req, res) => {
  const idx = parseInt(req.params.idx, 10);
  if (isNaN(idx) || idx < 0 || idx >= UNMINTED_FONT_ARRAY.length) {
    return res.status(404).json({ error: 'not found' });
  }
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.json({ fontData: UNMINTED_FONT_ARRAY[idx] });
});

// ─── TRAITS BROWSE ─────────────────────────────────────────────────────────────
// Find every parcel (minted + unminted) matching a given special trait, e.g.
// every Mesa parcel, every Lith0-like, every Penthouse. Index is built on
// first request and cached for the process lifetime — underlying data
// (snapshot + curated id sets) is static.
const { TRAIT_TYPES, matchesTrait } = require('./traitTypes');

// Unminted parcels store specialType directly (1of1, Spine, Lith0, etc.) but
// no isOneOfOne/isGm flags — derive them so matchesTrait can use one shape.
function augmentUnmintedTraits(parcel) {
  const isGm = parcel.biome === 71 && parcel.mode === 'Terrain'
    && parcel.mysteryValue != null && parcel.mysteryValue < MYSTERY_P5;
  const coords = `${parcel.level}-${parcel.x}-${parcel.y}`;
  return {
    ...parcel,
    coords,
    isS0: false,
    isGodmode: false,
    isOneOfOne: parcel.specialType === '1of1',
    isLith0like: false,
    isGm,
    isSynchro: !!parcel.isSynchro,
  };
}

let TRAITS_INDEX = null;
function getTraitsIndex() {
  if (TRAITS_INDEX) return TRAITS_INDEX;
  const t0 = Date.now();
  const index = {};
  for (const t of TRAIT_TYPES) index[t.type] = { ...t, parcels: [] };

  if (MINTED_TRAITS_SNAPSHOT) {
    for (const tokenId of MINTED_TRAITS_SNAPSHOT.keys()) {
      const traits = getSnapshotTraits(tokenId);
      if (!traits) continue;
      for (const t of TRAIT_TYPES) {
        if (matchesTrait(traits, t.type)) {
          index[t.type].parcels.push({ tokenId, traits, isUnminted: false });
        }
      }
    }
  }

  for (const parcel of UNMINTED_PARCELS) {
    const traits = augmentUnmintedTraits(parcel);
    const tokenId = 9911 + parcel.id;
    const coords = traits.coords;
    for (const t of TRAIT_TYPES) {
      if (matchesTrait(traits, t.type)) {
        index[t.type].parcels.push({ tokenId, unmintedId: parcel.id, coords, traits, isUnminted: true });
      }
    }
  }

  for (const t of TRAIT_TYPES) {
    index[t.type].parcels.sort((a, b) => a.tokenId - b.tokenId);
  }

  TRAITS_INDEX = index;
  console.log(`[traits] Built trait index in ${Date.now() - t0}ms`);
  return TRAITS_INDEX;
}

// GET /trait-tiers — the desirability tier, price multiple, parcel count and
// sales count of every zone, biome and level, for the /desirabilitytiers page.
// A committed snapshot (scripts/build-trait-tiers.js), so it is served as-is.
app.use('/trait-tiers', standardLimiter);
app.get('/trait-tiers', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(require('./trait-tiers.json'));
});

app.use('/traits', standardLimiter);

// GET /traits — list of trait types with parcel counts
app.get('/traits', (_req, res) => {
  const index = getTraitsIndex();
  const types = TRAIT_TYPES.map(t => ({ ...t, count: index[t.type].parcels.length }));
  res.json({ types });
});

// GET /traits/:type — all parcels matching the trait, sorted by tokenId
app.get('/traits/:type', (req, res) => {
  const validType = TRAIT_TYPES.find(t => t.type === req.params.type);
  if (!validType) return res.status(404).json({ error: 'Unknown trait type' });
  const entry = getTraitsIndex()[validType.type];
  res.json({
    type: entry.type,
    label: entry.label,
    group: entry.group,
    count: entry.parcels.length,
    parcels: entry.parcels,
  });
});

// ─── SETS ─────────────────────────────────────────────────────────────────────
// The collecting rubric, plus one example parcel per member so the page can show
// what a set actually looks like rather than just naming its biomes.
//
// Examples are picked from the minted snapshot rather than hardcoded: mode and
// chroma are mutable on chain, so a pinned token id can quietly stop being the
// Terrain/Flow parcel it was chosen for. Picking at request time means the worst
// case is a stale snapshot, which the existing re-bake already fixes.
//
// Terrain + Flow throughout, so a row of examples differs only in the trait the
// set is actually about. Where no parcel in a member meets that bar the filter is
// relaxed rather than leaving a hole — `exact: false` says the card is a
// stand-in.
const SET_EXAMPLE_CAP = 24;

// Hand-picked examples, by member label. Auto-picking takes the first Terrain +
// Flow parcel a member matches, which is fine for most and arbitrary for the ones
// people actually look at — biome 0 is the set's headline in both Grails and
// Blocky biomes, and deserves a better specimen than whichever id sorts first.
//
// A pin is checked against the member's own predicate before it is used, so if a
// pinned parcel is ever dreamed, terraformed or re-chromed it falls back to an
// auto-pick rather than quietly illustrating the wrong thing. That is the same
// reason examples are resolved at request time instead of being hardcoded
// wholesale — see the note above.
const EXAMPLE_PINS = {
  'biome 0': 8379,
  'Y-Seed': 9417,
};

function pickExample(predicate, label) {
  const pinned = EXAMPLE_PINS[label];
  if (pinned) {
    const traits = getSnapshotTraits(pinned);
    if (traits && predicate(traits)) {
      return { tokenId: pinned, traits, exact: traits.mode === 'Terrain' && traits.chroma === 'Flow' };
    }
    console.warn(`[sets] pinned example #${pinned} no longer matches "${label}" — auto-picking`);
  }
  return autoPickExample(predicate);
}

function autoPickExample(predicate) {
  if (!MINTED_TRAITS_SNAPSHOT) return null;
  let fallback = null;
  for (const tokenId of MINTED_TRAITS_SNAPSHOT.keys()) {
    const traits = getSnapshotTraits(tokenId);
    if (!traits || !predicate(traits)) continue;
    if (traits.mode === 'Terrain' && traits.chroma === 'Flow') {
      return { tokenId, traits, exact: true };
    }
    if (!fallback) fallback = { tokenId, traits, exact: false };
  }
  return fallback;
}

function setMembers(def) {
  // requiredSpecialTypes first, matching detectSets: the Grails set carries
  // specials AND a biome AND a mode, and checking biomes first reduced it to a
  // single biome-0 card.
  if (def.requiredSpecialTypes) {
    return [
      ...def.requiredSpecialTypes.map(st => ({ label: st, pick: t => t.specialType === st })),
      ...(def.requiredBiomes || []).map(b => ({ label: `biome ${b}`, pick: t => t.biome === b })),
      ...(def.requiredModes?.length
        ? [{ label: 'Origin', pick: t => def.requiredModes.includes(t.mode) }]
        : []),
    ];
  }
  if (def.requiredBiomes) {
    return def.requiredBiomes.map(b => ({ label: `biome ${b}`, pick: t => t.biome === b }));
  }
  if (def.requiredZones) {
    return def.requiredZones.map(z => ({ label: z, pick: t => t.zone === z }));
  }
  if (def.requiredLevels) {
    return def.requiredLevels.map(l => ({ label: `L${l}`, pick: t => t.level === l }));
  }
  if (def.allBlades) {
    return Array.from({ length: 27 }, (_, i) => ({ label: `blade ${i + 1}`, blade: i }));
  }
  return [];   // allZones / allBiomes — far too many to illustrate
}

// A blade is drawn only on a parcel's RAISED cells, by the v2 renderer, in
// Daydream or Terraform mode: cells with height 0 show the biome's characters.
// A Daydream parcel's canvas is blank until someone paints on it, so it shows no
// blade on its own; a Terraform parcel's committed heightmap raises its cells.
// The examples are therefore Terraform parcels on v2 with a heavily raised canvas
// (the maintainer asked for Daydream on 2026-11-10; measured in the animation, #564 and
// #205 showed nothing). Pinned per blade (index 0-26), each checked in headless
// Chrome on 2026-11-10: 542-1,024 of 1,024 cells raised, Flow except blade 8
// (#600, Pulse; its only Flow candidates had flat canvases).
const BLADE_EXAMPLE_PINS = { 0: 2008, 1: 8938, 2: 1300, 3: 582, 4: 278, 5: 1624, 6: 1917, 7: 600, 8: 7463, 9: 377, 10: 1958, 11: 231, 12: 868, 13: 202, 14: 957, 15: 2629, 16: 1145, 17: 2424, 18: 621, 19: 3957, 20: 336, 21: 1044, 22: 2121, 23: 4402, 24: 3641, 25: 878, 26: 790 };

// The pin while it is still a Terraform parcel on v2 (the parcel store's live
// attributes: Mode, Version "2.0"), else the first Terraform v2 parcel with that
// blade, Flow first. Null until the store has warmed (getSets doesn't cache
// until then).
function pickBladeExamples() {
  const best = new Map();   // blade -> { tokenId, traits, exact }
  if (!MINTED_TRAITS_SNAPSHOT) return best;
  const liveAttrs = id => {
    const attrs = parcelStore.docs.get(Number(id))?.attributes;
    return attrs ? name => attrs.find(a => a.trait_type === name)?.value : null;
  };
  const usable = id => {
    const attr = liveAttrs(id);
    const traits = attr && getSnapshotTraits(id);
    if (!traits || attr('Mode') !== 'Terraform' || attr('Version') !== '2.0') return null;
    return { ...traits, mode: 'Terraform', chroma: attr('Chroma') || traits.chroma };
  };
  for (const [blade, id] of Object.entries(BLADE_EXAMPLE_PINS)) {
    const traits = usable(id);
    if (traits && traits.blade === Number(blade)) best.set(Number(blade), { tokenId: id, traits, exact: true });
    else if (parcelStore.warmedAt) console.warn(`[sets] blade ${Number(blade) + 1} example #${id} is no longer a Terraform v2 parcel — auto-picking`);
  }
  for (const tokenId of MINTED_TRAITS_SNAPSHOT.keys()) {
    const traits = usable(tokenId);
    if (!traits || !Number.isInteger(traits.blade)) continue;
    const prev = best.get(traits.blade);
    if (prev?.exact) continue;
    if (traits.chroma === 'Flow') best.set(traits.blade, { tokenId, traits, exact: true });
    else if (!prev) best.set(traits.blade, { tokenId, traits, exact: false });
  }
  return best;
}

let SETS_PAYLOAD = null;
function getSets() {
  if (SETS_PAYLOAD) return SETS_PAYLOAD;
  const t0 = Date.now();
  const sets = Object.entries(SETS).map(([name, def]) => {
    const members = setMembers(def);
    // The blade set shows all 27: each blade is its own look, none to spare.
    const shown = members.slice(0, def.allBlades ? members.length : SET_EXAMPLE_CAP);
    const bladeHits = def.allBlades ? pickBladeExamples() : null;
    const examples = shown
      .map(m => {
        const hit = m.blade != null ? bladeHits.get(m.blade) : pickExample(m.pick, m.label);
        return hit ? { label: m.label, tokenId: hit.tokenId, traits: hit.traits, exact: hit.exact } : null;
      })
      .filter(Boolean);
    return {
      name,
      description: def.description,
      attainability: def.attainability,
      bottleneck: def.bottleneck,
      memberCount: members.length,
      truncated: members.length > shown.length,
      examples,
    };
  });
  const payload = { sets };
  // The blade set's examples need the parcel store's live attributes; until it
  // has warmed (~17 min after boot), serve this build but don't keep it.
  if (parcelStore.warmedAt) SETS_PAYLOAD = payload;
  console.log(`[sets] Built set examples in ${Date.now() - t0}ms${parcelStore.warmedAt ? '' : ' (parcel store warming; not cached)'}`);
  return payload;
}

app.use('/sets', standardLimiter);

// GET /sets — the collecting rubric with example parcels per set
app.get('/sets', (_req, res) => {
  try {
    res.json(getSets());
  } catch (err) {
    console.error('[sets]', err.message);
    res.status(500).json({ error: 'Failed to build sets.' });
  }
});

// GET /health
//
// Was `{ok:true}`. It now reports how old the pricing model and its floor
// calibration are, because that is the failure this service actually has: on
// 2026-09-23 every estimate ran ~15% high for three weeks and nothing said so —
// the coefficients were fitted once and the calibration constant with them, and
// neither had a visible age. Uptime checks would have stayed green throughout.
//
// `ok` stays true when the model is stale: the API is serving correctly, and a
// monitor that pages on it would cry wolf. `stale` is the field to watch, and
// what the /health dashboard and the daily poster's heartbeat both read.
//
// Everything here is already public (the coefficients ship in the bundle, the
// ages are derivable from /estimate) — no secrets, no request-identifying data.
const MODEL_STALE_HOURS = 48;

function memoryMB() {
  const m = process.memoryUsage();
  const mb = (b) => Math.round(b / 1048576);
  return {
    rss: mb(m.rss),
    heapUsed: mb(m.heapUsed),
    heapTotal: mb(m.heapTotal),
    heapLimit: mb(v8.getHeapStatistics().heap_size_limit),
    external: mb(m.external),
    arrayBuffers: mb(m.arrayBuffers),
  };
}
// A line in the log every 15 minutes, so a crash leaves a trail of how memory grew.
setInterval(() => {
  const m = memoryMB();
  console.log(`[mem] rss ${m.rss} MB, heap ${m.heapUsed}/${m.heapLimit} MB, external ${m.external} MB, bid spans ${LIVE_BIDS.size}`);
}, 15 * 60 * 1000).unref();

const SECURITY_TXT = [
  'Contact: mailto:terraformsotc@protonmail.com',
  'Expires: 2027-12-29T00:00:00.000Z',
  'Preferred-Languages: en',
  'Canonical: https://terraform-estimator.onrender.com/.well-known/security.txt',
  'Policy: https://github.com/terraformsOTC/Terraform_estimator/blob/main/SECURITY.md',
  '',
].join('\n');

app.get('/.well-known/security.txt', standardLimiter, (_req, res) => {
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }).send(SECURITY_TXT);
});

app.use('/health', standardLimiter);
app.get('/health', async (_req, res) => {
  const ageH = (iso) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.round(((Date.now() - t) / 3600000) * 10) / 10 : null;
  };
  let coeffs = {};
  try { coeffs = require('./pricing-v2-coeffs.json'); } catch { /* reported as nulls below */ }

  const modelAge = ageH(coeffs?.meta?.built);
  const calibAge = ageH(coeffs?.floor_calibration?.measured_at);
  const stale = (modelAge === null || modelAge > MODEL_STALE_HOURS)
             || (calibAge === null || calibAge > MODEL_STALE_HOURS);

  let floor = null;
  try {
    const f = await getFloorPrice();
    // The standing collection-wide WETH bid alongside the ask floor: the two ends
    // of the spread, so the page can show what a parcel could be sold into right
    // now as well as what the cheapest one is listed at.
    const bid = currentTopOffer();
    floor = {
      eth: f.price,
      isLive: f.isLive,
      // Where the floor came from and how old it is (F3): 'alchemy', 'opensea', or
      // 'fallback' (the hardcoded figure, nothing fetched yet).
      source: f.source,
      ageMinutes: f.ageMs == null ? null : Math.round(f.ageMs / 60000),
      refreshFailing: f.refreshFailing,
      topBid: typeof bid === 'number' && bid > 0 ? bid : null,
    };
  } catch { /* leave null */ }

  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    stale,
    staleAfterHours: MODEL_STALE_HOURS,
    now: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    // Memory in MB, against V8's heap limit: Render's Starter has 512 MB and the
    // process aborts (exit 134) when the heap reaches the limit (2026-12-09).
    memory: memoryMB(),
    // The offer book over time (saleBids.js), for grading sales newer than the export.
    bidHistory: LIVE_BIDS.stats(),
    // The shared RPC cap (rpcLimiter.js): requests started, how many had to
    // wait, how many were refused as "busy", the longest queue seen, and now.
    rpc: { ...rpcLimiter.stats, active: rpcLimiter.active, waiting: rpcLimiter.waiting.length, maxInFlight: rpcLimiter.maxInFlight },
    model: {
      version: HEDONIC_MODEL_VERSION,
      built: coeffs?.meta?.built ?? null,
      ageHours: modelAge,
      stale: modelAge === null || modelAge > MODEL_STALE_HOURS,
      salesFitted: coeffs?.meta?.n_eligible ?? null,
      features: coeffs?.meta?.features ?? null,
      halfLifeDays: coeffs?.meta?.half_life_days ?? null,
      holdoutMedianPctErr: coeffs?.money_sword_on?.holdout_median_pct_err ?? null,
      baselineMultiple: coeffs?.money_sword_on?.multipliers?.baseline_multiple ?? null,
    },
    calibration: {
      value: coeffs?.floor_calibration?.value ?? null,
      measuredAt: coeffs?.floor_calibration?.measured_at ?? null,
      ageHours: calibAge,
      stale: calibAge === null || calibAge > MODEL_STALE_HOURS,
      // Set by calibrate-floor.js, which solves the constant against settled
      // sales rather than a ratio of proxies. measured_from_day / history_median
      // belonged to the ratio method and are gone.
      windowDays: coeffs?.floor_calibration?.window_days ?? null,
      nSales: coeffs?.floor_calibration?.n_sales ?? null,
      iqr: coeffs?.floor_calibration?.iqr ?? null,
    },
    floor,
    // Standing item and trait offers that floor estimates (parcelOffers.js):
    // how fresh the index is, how many parcels carry one, and what was skipped.
    offers: {
      ageMinutes: parcelOffersState.at ? Math.round((Date.now() - parcelOffersState.at) / 60000) : null,
      active: !!parcelOffersState.index && Date.now() - parcelOffersState.at <= PARCEL_OFFERS_MAX_AGE_MS,
      parcels: parcelOffersState.index ? parcelOffersState.index.byToken.size : 0,
      makers: parcelOffersState.makers,
      counts: parcelOffersState.counts,
      refreshFailing: parcelOffersState.error,
    },
    feeds: {
      listings: listingsResource.stats(),
      sales: salesResource.stats(),
      chainSales: chainFeed.stats(),
    },
    parcels: { ...parcelStore.stats(), handoff: parcelHandoff },
    // wallets = looked up so far; waiting = still to ask OpenSea (walletNames.js).
    names: walletNames.stats(),
    data: {
      mintedTraitsSnapshot: MINTED_TRAITS_SNAPSHOT ? MINTED_TRAITS_SNAPSHOT.size : 0,
      parcelConstants: Object.keys(PARCEL_CONSTANTS).length,
      unmintedParcels: UNMINTED_PARCELS.length,
      floorHistorySamples: FLOOR_HISTORY.length,
      salesHistory: salesHistory.size(),
    },
  });
});

// GET /floor
app.get('/collectors', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300');
    const data = await collectorsResource.get();
    // A wallet with no primary ENS name shows its OpenSea username, as on /sales
    // (2026-12-24). Names held are added at once; the rest are looked up behind the
    // response and appear on a later load. The cached list itself is left as it is.
    // About 100 wallets, so their names are re-read hourly rather than weekly: a
    // collector who renames on OpenSea shows the new name within the hour.
    const names = walletNames.names(data.collectors.filter(c => !c.ens).map(c => c.address),
      { openSeaTtlMs: COLLECTORS_NAME_TTL_MS });
    res.json({
      ...data,
      collectors: data.collectors.map(c => (c.ens ? c : { ...c, openSea: names[c.address.toLowerCase()]?.openSea ?? null })),
    });
  } catch (err) {
    if (err instanceof ResourceUnavailableError) {
      return res.status(503).json({ error: 'Collector data temporarily unavailable. Try again shortly.' });
    }
    console.error('[collectors]', err.message);
    res.status(500).json({ error: 'Failed to fetch collectors.' });
  }
});

app.get('/floor', async (req, res) => {
  try {
    const { price, isLive, fetchedAt, source } = await getFloorPrice();
    res.setHeader('Cache-Control', PRICE_CACHE_CONTROL);
    res.json({ floor: price, isLive, fetchedAt, source });
  } catch (err) {
    console.error('[floor]', err.message);
    res.status(500).json({ error: 'Failed to fetch floor price.' });
  }
});

// ─── WEEKLY REPORT DATA ────────────────────────────────────────────────────────

async function fetchCollectorsCount() {
  // Try 1: Etherscan V2 tokeninfo (requires ETHERSCAN_API_KEY)
  try {
    const apiKey = process.env.ETHERSCAN_API_KEY;
    if (apiKey) {
      const url = `https://api.etherscan.io/v2/api?chainid=1&module=token&action=tokeninfo&contractaddress=${TERRAFORMS_ADDRESS}&apikey=${apiKey}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = await res.json();
      const count = parseInt(data.result?.[0]?.holdersCount, 10);
      if (Number.isFinite(count)) return count;
    }
  } catch (err) {
    console.warn('[weekly-report] Etherscan tokeninfo failed:', err.message);
  }

  // Try 2: OpenSea collection stats → total.num_owners
  try {
    const res = await fetchWithRetry(
      'https://api.opensea.io/api/v2/collections/terraforms/stats',
      { headers: { 'X-API-KEY': OPENSEA_API_KEY, 'Accept': 'application/json' } }
    );
    const data = await res.json();
    const count = data?.total?.num_owners ?? data?.num_owners ?? null;
    if (count != null) return parseInt(count, 10);
  } catch (err) {
    console.warn('[weekly-report] OpenSea stats failed:', err.message);
  }

  return null;
}

async function fetchEthUsdPrice() {
  try {
    // Coinbase public API — no key required, no rate limit
    const res = await fetch(
      'https://api.coinbase.com/v2/prices/ETH-USD/spot',
      { signal: AbortSignal.timeout(5000) }
    );
    const data = await res.json();
    const price = parseFloat(data?.data?.amount);
    return Number.isFinite(price) ? price : null;
  } catch (err) {
    console.warn('[weekly-report] fetchEthUsdPrice failed:', err.message);
    return null;
  }
}

const WEEKLY_REPORT_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

async function buildWeeklyReportData() {
  const now = Date.now();
  const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

  // Fan out all slow calls in parallel.
  // fetchOpenSeaListings() paginates fully (until cursor exhausted, capped at
  // SAFETY_MAX_PAGES) so parcels_listed reflects EVERY unique listed parcel.
  // The /all endpoint returns one entry per active order, not per token — a
  // repriced parcel has several live orders — so a fixed 2-page window collapses
  // to far fewer unique tokens as duplicate orders accumulate, undercounting the
  // feed. Full pagination + the dedup in fetchOpenSeaListings gives the true count
  // and the true (cheapest) floor. Snapshot traits cover all 9911 minted parcels,
  // so scoring the larger set adds no RPC cost.
  // Sales are the sales page's own rows for the week, so the two cannot disagree. They
  // are load-bearing — anything else can degrade gracefully.
  const [salesRes, floorRes, listingsRes, collectorsRes, ethUsdRes] = await Promise.allSettled([
    // OpenSea's feed is only needed while the chain feed is not ready.
    (async () => salesHistory.since(Math.floor(sevenDaysAgo / 1000), chainFeed.sales().ready ? null : await salesResource.get()))(),
    getFloorPrice(),
    fetchOpenSeaListings(),
    fetchCollectorsCount(),
    fetchEthUsdPrice(),
  ]);

  if (salesRes.status === 'rejected') throw salesRes.reason;
  const weeklySales = salesRes.value;
  const listingsRaw = listingsRes.status === 'fulfilled' ? listingsRes.value : [];
  const collectors  = collectorsRes.status === 'fulfilled' ? collectorsRes.value : null;
  const ethUsd      = ethUsdRes.status === 'fulfilled' ? ethUsdRes.value : null;
  if (listingsRes.status === 'rejected') console.warn('[weekly-report] listings fetch failed:', listingsRes.reason?.message);

  // Floor comes from Alchemy (which reports OpenSea's own collection stat), NOT
  // from the cheapest listing we can see. Those disagree: OpenSea's site surfaces
  // parcels listed on Blur, and their collection floor reflects them, but those
  // orders never appear in OpenSea's own orders API — so walking the listings
  // feed misses the cheapest parcels entirely and reads the floor high.
  // Measured 2026-09-14: listings scan 0.2100 against a true floor of 0.2052.
  // Falls back to the cheapest visible listing only if Alchemy is unavailable.
  const floor = floorRes.value?.price ?? listingsRaw[0]?.listedPrice;
  const floorIsLive = floorRes.value?.isLive ?? false;

  // ── Weekly sales (past 7 days only) ──
  // A sale paid partly in parcels counts its cash.
  const weekly_sales_count = weeklySales.length;
  const weekly_volume_eth =
    Math.round(
      weeklySales.reduce((sum, s) => sum + s.salePrice, 0) * 1000
    ) / 1000;

  // ── Top sales (highest price first, capped at 10) ──
  const top_sales = [...weeklySales]
    .sort((a, b) => b.salePrice - a.salePrice)
    .slice(0, 10)
    .map(s => ({
      tokenId: s.tokenId,
      zone: s.traits?.zone ?? null,
      biome: s.traits?.biome ?? null,
      mode: s.traits?.mode ?? null,
      chroma: s.traits?.chroma ?? null,
      specialType: s.traits?.specialType ?? null,
      price_eth: s.salePrice,
      also_paid_parcels: s.paidWith?.tokenIds ?? [],
      // Exactly what /sales shows for this sale: the reference decideBasis chose
      // (the ask-side estimate, or the floor for a plain parcel that sold below
      // it) and the sale measured against it. What a parcel is worth is what it
      // would clear at if listed, so the bid side is never the yardstick.
      //
      // This was the side-matched estimate, which put a WETH sale against the bid
      // side — the newsletter and the site then disagreed about the same sale, and
      // a parcel dumped into a bid read as fairly priced. Before that it was v1.
      estimated_value_eth: s.reference ?? null,
      price_to_estimate_ratio: typeof s.vsReference === 'number' ? Math.round((1 + s.vsReference) * 100) / 100 : null,
      comparison_basis: s.basis ?? null,
      buyer_wallet: s.winner,
      seller_wallet: s.seller,
      timestamp: typeof s.closingDate === 'number' ? new Date(s.closingDate * 1000).toISOString() : s.closingDate,
    }));

  // ── Bargains: score every listing against estimator formula ──
  // Snapshot first, RPC fallback for misses (shared resolveListingTraits).
  const resolvedListings = await resolveListingTraits(listingsRaw, '[weekly-report]');
  const scored = resolvedListings.map(({ item, traits }) => {
    const pricing = estimatePrice(traits, floor);
    // A listing is an ask, so it is scored against the ask sub-model — identical
    // to computeAllListings. Was v1, which put the
    // newsletter's bargains on a different basis to the site's own bargain list.
    const pricingV2 = safeHedonic(traits, floor);
    const model = pricingV2 ? pricingV2.on : pricing.estimatedValue;
    const discount_pct = Math.round((1 - item.listedPrice / model) * 100);
    return { tokenId: traits.tokenId, traits, pricing, model, listedPrice: item.listedPrice, discount_pct };
  });

  const bargains = scored
    .filter(l => l.discount_pct > 0)
    .sort((a, b) => b.discount_pct - a.discount_pct)
    .slice(0, 10)
    .map(l => ({
      tokenId: l.tokenId,
      zone: l.traits.zone,
      biome: l.traits.biome,
      mode: l.traits.mode,
      chroma: l.traits.chroma,
      specialType: l.traits.specialType ?? null,
      list_price_eth: l.listedPrice,
      estimated_value_eth: Math.round(l.model * 1000) / 1000,
      discount_pct: l.discount_pct,
    }));

  const floor_usd = ethUsd ? Math.round(floor * ethUsd) : null;
  const cheapest_listing = listingsRaw[0] ?? null;

  // listingsRaw is fully paginated and deduped by tokenId, so this is the true
  // count of unique minted parcels with an active listing.
  const parcels_listed = listingsRaw.length;

  const reportDate = new Date();

  return {
    period: {
      from: sevenDaysAgo.toISOString().slice(0, 10),
      to: reportDate.toISOString().slice(0, 10),
    },
    market: {
      floor_eth: floor,
      floor_usd,
      // Only name a token when the cheapest parcel we can SEE is actually at the
      // floor. When the floor sits below it the floor parcel is listed somewhere
      // we cannot read — on Blur — and naming our cheapest would point at the
      // wrong parcel. A cent of tolerance absorbs rounding between the sources.
      floor_token_id:
        cheapest_listing && floor != null &&
        Math.abs(cheapest_listing.listedPrice - floor) < 0.0005
          ? cheapest_listing.tokenId
          : null,
      // What the OpenSea orders feed alone can see, for comparison. A gap to
      // floor_eth is the Blur-listed portion of the book.
      cheapest_visible_listing_eth: cheapest_listing?.listedPrice ?? null,
      cheapest_visible_listing_token_id: cheapest_listing?.tokenId ?? null,
      parcels_listed,
      collectors,
      weekly_sales_count,
      weekly_volume_eth,
    },
    top_sales,
    bargains,
    fetchedAt: reportDate.toISOString(),
  };
}

const weeklyReportResource = createCachedResource({
  compute: buildWeeklyReportData,
  ttlMs: WEEKLY_REPORT_CACHE_TTL,
  // A failed build is a full OpenSea pagination plus sales, collectors and price
  // lookups. With no backoff every request retried it, so while OpenSea was
  // erroring the public endpoint turned each hit (200/min allowed) into another
  // burst against the API key. One retry a minute, like the other feeds.
  backoffMs: 60_000,
  swr: false,
});

app.get('/api/weekly-report-data', standardLimiter, async (req, res) => {
  try {
    res.json(await weeklyReportResource.get());
  } catch (err) {
    if (err instanceof ResourceUnavailableError) {
      return res.status(503).json({ error: 'Weekly report data temporarily unavailable. Try again shortly.' });
    }
    console.error('[weekly-report-data] error:', err.message);
    res.status(500).json({ error: 'Failed to build weekly report data.' });
  }
});

// ─── ERROR HANDLER ─────────────────────────────────────────────────────────────
// Must be registered last. Without it, a throw in middleware — in practice the
// CORS origin check — falls through to Express's default handler and surfaces as
// a bare 500 with an HTML body. A disallowed origin is a client error, not a
// server fault, so it gets a clean 403 and the JSON shape every other error uses.
// ─── COLLECTION HELPER ────────────────────────────────────────────────────────
// /helper on the site: for a group of wallets, which goals (sets, zones, biomes,
// levels, special traits, blades, glyph sets) they have met, what is missing,
// what is listed that fills each gap, and a shopping list. See collectionHelper.js. Everything is
// answered from memory — ownership from the owner index, traits from the
// snapshot overlaid with the parcel store, listings from the cached feed — so a
// request makes no RPC or OpenSea call of its own.
const { OwnerIndex } = require('./ownerIndex');
const collectionHelper = require('./collectionHelper');
const { RubricError } = collectionHelper;
const { discoverLinkedWallets } = require('./linkedWallets');

const ownerIndex = new OwnerIndex();
let ownerIndexLoading = null;

// One Alchemy call (fetchContractOwners, shared with /collectors); the event
// poller moves parcels between refreshes.
function refreshOwnerIndex() {
  if (ownerIndexLoading) return ownerIndexLoading;
  const requestedAt = Date.now();
  ownerIndexLoading = fetchContractOwners()
    .then(owners => {
      ownerIndex.load(owners, requestedAt);
      console.log(`[owners] index: ${ownerIndex.byToken.size} parcels across ${ownerIndex.byOwner.size} holders`);
    })
    .catch(err => console.warn(`[owners] refresh failed: ${err.message}`))
    .finally(() => { ownerIndexLoading = null; });
  return ownerIndexLoading;
}

// A parcel's traits as they are now: the nightly snapshot, overlaid with what
// the parcel store last read from chain (mode, chroma and level change when a
// parcel is dreamed or terraformed) and any antenna change the poller saw.
// Plus its seed (fixed at mint), which picks its blade or origin glyph set.
function currentTraitsOf(tokenId) {
  const id = Number(tokenId);
  const rec = MINTED_TRAITS_SNAPSHOT?.get(id);
  if (!rec) return null;
  const seed = PARCEL_CONSTANTS[id]?.[0] ?? null;
  const doc = parcelStore.docs.get(id);
  const live = antennaOverrides.get(id);
  if (!doc && !live) {
    const t = snapshotTraits(rec);
    return { ...t, seed, blade: bladeIndexOf(id, t) };
  }
  const attr = name => doc?.attributes.find(a => a.trait_type === name)?.value;
  const level = parseInt(attr('Level'), 10);
  const mystery = attr('???');
  return { ...snapshotTraits({
    ...rec,
    mode: attr('Mode') || rec.mode,
    chroma: attr('Chroma') || rec.chroma,
    level: Number.isFinite(level) ? level : rec.level,
    mysteryValue: mystery != null ? Number(mystery) : rec.mysteryValue,
    ...(live ? { antennaOn: live.antennaOn, antennaFirstTs: live.antennaFirstTs } : {}),
  }), seed, blade: bladeIndexOf(id, { mode: attr('Mode') || rec.mode, biome: rec.biome }) };
}

// Every minted parcel with current traits, for supply counts. Rebuilt every 10
// minutes; the per-target supply counts live with it and reset when it does,
// one set per mode scope ('' for none).
const UNIVERSE_TTL_MS = 10 * 60 * 1000;
let universeCache = { at: 0, items: [], supply: new Map() };
function supplyCacheFor(universe, modes) {
  const key = [...modes].sort().join('|');
  if (!universe.supply.has(key)) universe.supply.set(key, new Map());
  return universe.supply.get(key);
}
function collectionUniverse() {
  const now = Date.now();
  if (universeCache.items.length && now - universeCache.at < UNIVERSE_TTL_MS) return universeCache;
  const items = [];
  for (const id of MINTED_TRAITS_SNAPSHOT?.keys() || []) {
    const traits = currentTraitsOf(id);
    if (traits) items.push({ tokenId: id, traits });
  }
  universeCache = { at: now, items, supply: new Map() };
  return universeCache;
}

// 60 a minute: the helper asks again after each edit (debounced 450ms), and
// picking zones or biomes chip by chip is a run of edits. A request is a few
// milliseconds of in-memory work.
const collectionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — please wait a moment.' },
});
app.use('/collection', collectionLimiter);
app.use('/linked-wallets', collectionLimiter);

const MAX_HELPER_WALLETS = 10;
const parseList = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

function parseAmount(v, name) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw new RubricError(`invalid ${name}`);
  return n;
}

function parsePremium(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < -90 || n > 1000) throw new RubricError('invalid premium over model');
  return n / 100;
}

// GET /collection/catalog — the presets, the values the page's menus list and
// how many minted parcels have each, by mode (`supply`), rebuilt with the
// universe.
let catalogCache = { at: -1, body: null };
app.get('/collection/catalog', (_req, res) => {
  const universe = collectionUniverse();
  if (catalogCache.at !== universe.at) catalogCache = { at: universe.at, body: collectionHelper.catalog(universe.items) };
  res.set('Cache-Control', 'public, max-age=600');
  res.json(catalogCache.body);
});

// GET /collection?wallets=a,b&goals=set:full-zone,specials,zone:Holo
//   &modes=Terrain&budget=2&max=0.5&prem=10&wprem=0[&view=wishlist[&holders=c,d]]
app.get('/collection', async (req, res) => {
  try {
    const inputs = [...new Set(parseList(req.query.wallets).map(s => s.slice(0, 100)))];
    if (inputs.length === 0) return res.status(400).json({ error: 'Enter at least one address or ENS name.' });
    if (inputs.length > MAX_HELPER_WALLETS) {
      return res.status(400).json({ error: `Up to ${MAX_HELPER_WALLETS} wallets at a time.` });
    }
    // Other collectors' wallets, for the wallet page's marks (view=wishlist).
    const holderInputs = [...new Set(parseList(req.query.holders).map(s => s.slice(0, 100)))];
    if (holderInputs.length > MAX_HELPER_WALLETS) {
      return res.status(400).json({ error: `Up to ${MAX_HELPER_WALLETS} holders at a time.` });
    }

    let groups, options, modes;
    try {
      groups = collectionHelper.buildRubric({ presets: parseList(req.query.goals) });
      options = {
        budget: parseAmount(req.query.budget, 'budget'),
        maxPrice: parseAmount(req.query.max, 'max price'),
        // prem: max % over the model's ask-side value (0 = at or below model;
        // negative = at least that far under). wprem: the same for the wishlist.
        maxPremium: req.query.prem == null || req.query.prem === '' ? null : parsePremium(req.query.prem),
        wishlistPremium: req.query.wprem == null || req.query.wprem === '' ? null : parsePremium(req.query.wprem),
      };
      modes = parseList(req.query.modes);
      const unknown = modes.find(m => !collectionHelper.MODES.includes(m));
      if (unknown) throw new RubricError(`unknown mode "${unknown.slice(0, 40)}"`);
    } catch (err) {
      if (err instanceof RubricError) return res.status(400).json({ error: err.message });
      throw err;
    }
    if (groups.length === 0) return res.status(400).json({ error: 'Pick at least one goal.' });

    let pairs, holders;
    try {
      const resolved = await Promise.all(inputs.map(resolveWalletInput));
      // Two inputs can be one wallet (a name and its address); keep the first.
      pairs = [...new Map(resolved.map((address, i) => [address.toLowerCase(), { input: inputs[i], address }])).values()];
      holders = await Promise.all(holderInputs.map(resolveWalletInput));
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    const addresses = pairs.map(p => p.address);
    const ownWallets = new Set(addresses.map(a => a.toLowerCase()));

    if (!ownerIndex.ready()) {
      await Promise.race([refreshOwnerIndex(), new Promise(r => setTimeout(r, 10_000))]);
      if (!ownerIndex.ready()) {
        return res.status(503).json({ error: 'Ownership data is still loading. Try again in a minute.' });
      }
    }

    const universe = collectionUniverse();
    const owned = ownerIndex.tokensOf(addresses)
      .map(id => ({ tokenId: id, traits: currentTraitsOf(id) }))
      .filter(o => o.traits);

    // Listings are what fills the gaps, but the goals still evaluate without them.
    let feed = null;
    try { feed = await listingsResource.get(); } catch { /* reported as listingsAvailable: false */ }
    const listings = (feed?.parcels || []).map(p => ({
      tokenId: p.tokenId,
      traits: currentTraitsOf(p.tokenId) || p.traits,
      price: p.listedPrice,
      model: p.pricingV2?.on ?? null,
      discount: p.discount,
      seller: p.owner,
    }));

    // A holder in the group is the collector's own wallet: nothing to mark there.
    const held = ownerIndex.tokensOf(holders.filter(a => !ownWallets.has(a.toLowerCase())))
      .map(id => ({ tokenId: id, traits: currentTraitsOf(id) }));

    const { wishlist, held: heldFills, ...result } = collectionHelper.evaluate({
      groups, owned, universe: universe.items, listings, ownWallets, held, modes,
      supplyCache: supplyCacheFor(universe, modes),
      options,
    });
    res.set('Cache-Control', 'no-store');

    // view=wishlist: the listings page's call for a collector who saved their
    // goals on /helper — only which listings fill a gap, nothing else — and the
    // wallet page's, which adds `holders` and gets `held`: the parcels those
    // wallets hold that fill one.
    if (req.query.view === 'wishlist') {
      return res.json({ wishlist, held: heldFills, listingsAvailable: !!feed, listingsAsOf: feed?.fetchedAt || null, ownersAsOf: ownerIndex.loadedAt });
    }

    const ensMap = await resolveEnsNames(addresses).catch(() => ({}));
    res.json({
      wallets: pairs.map(p => ({ input: p.input, address: p.address, ens: ensMap[p.address.toLowerCase()] || null, parcels: ownerIndex.countOf(p.address) })),
      parcels: owned.length,
      // Every set the group completes between them, whichever goals are picked —
      // the same rules (detectSets) as the wallet page's set chips.
      setsCompleted: detectSets(owned.map(o => o.traits)).filter(s => s.completed).map(s => s.name),
      ...result,
      listingsAvailable: !!feed,
      listingsAsOf: feed?.fetchedAt || null,
      ownersAsOf: ownerIndex.loadedAt,
    });
  } catch (err) {
    console.error('[collection]', err.message);
    res.status(500).json({ error: 'Could not build the collection view.' });
  }
});

// GET /linked-wallets/:address — suggestions for the wallet group: delegate.xyz
// links and Safes (linkedWallets.js), keeping only wallets that hold parcels.
const LINKED_TTL_MS = 10 * 60 * 1000;
const linkedCache = new Map(); // lowercased address -> { at, found }

app.get('/linked-wallets/:address', async (req, res) => {
  try {
    let address;
    try {
      address = await resolveWalletInput(String(req.params.address).slice(0, 100));
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    const key = address.toLowerCase();
    let hit = linkedCache.get(key);
    if (!hit || Date.now() - hit.at > LINKED_TTL_MS) {
      const found = await discoverLinkedWallets(address, { provider: getProvider().provider, terraformsAddress: TERRAFORMS_ADDRESS });
      hit = { at: Date.now(), found };
      linkedCache.set(key, hit);
      if (linkedCache.size > 5000) {
        for (const k of linkedCache.keys()) { linkedCache.delete(k); if (linkedCache.size <= 4000) break; }
      }
    }
    const ready = ownerIndex.ready();
    const suggestions = hit.found
      .map(f => ({ ...f, parcels: ready ? ownerIndex.countOf(f.address) : null }))
      .filter(f => !ready || f.parcels > 0)
      .sort((a, b) => (b.parcels || 0) - (a.parcels || 0));
    const ens = await resolveEnsNames(suggestions.map(s => s.address)).catch(() => ({}));
    res.set('Cache-Control', 'no-store');
    res.json({ address, suggestions: suggestions.map(s => ({ ...s, ens: ens[s.address.toLowerCase()] || null })) });
  } catch (err) {
    console.error('[linked-wallets]', err.message);
    res.status(500).json({ error: 'Could not look up linked wallets.' });
  }
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && typeof err.message === 'string' && err.message.startsWith('CORS:')) {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  console.error('[unhandled]', err?.message || err);
  res.status(500).json({ error: 'Internal server error.' });
});

const PORT = process.env.PORT || 3001;
(async () => {
// Before listening: the warm store from the instance being replaced, if one answers
// (RENDER_EXTERNAL_URL is Render's own variable; HANDOFF_URL overrides it for tests).
// The wallet names come across the same way.
const handoffUrl = process.env.HANDOFF_URL || process.env.RENDER_EXTERNAL_URL;
[parcelHandoff] = await Promise.all([
  receiveHandoff({ store: parcelStore, url: handoffUrl, token: HANDOFF_TOKEN }),
  receiveNames({ walletNames, url: handoffUrl, token: HANDOFF_TOKEN }),
]);
app.listen(PORT, async () => {
  console.log(`Terraform Estimator API on port ${PORT}`);
  // Warm the collection-bid cache so the first estimate served is already floored
  // rather than waiting for a background refresh to land.
  currentTopOffer();
  // Warm the two OpenSea-backed feeds as well. Stale-while-revalidate spares every
  // visitor but the first the cold-path wait; warming on boot spares that one too,
  // which on Render matters more than it looks — the service restarts on every
  // deploy, so "the first request after a cold cache" is a real user most days.
  //
  // Sequential, not concurrent: both are multi-page OpenSea fan-outs plus an RPC
  // batch, and firing them together timed the second one out every boot. A failed
  // warm-up also puts the resource into its failure backoff, so the endpoint 503s
  // for a minute — a warm-up that races itself is worse than none.
  (async () => {
    // Standing offers first: the listings feed built next prices every listing,
    // and those estimates should already sit on the bids under them.
    await refreshParcelOffers();
    setInterval(refreshParcelOffers, PARCEL_OFFERS_REFRESH_MS).unref();
    for (const [label, resource] of [['listings', listingsResource], ['sales', salesResource]]) {
      try {
        await resource.get();
        console.log(`[startup] ${label} cache warm`);
      } catch (err) {
        console.warn(`[startup] ${label} warm-up failed (fills on first request): ${err.message}`);
      }
    }
    // Then keep listings fresh with nobody visiting. Stale-while-revalidate alone
    // hands the first visitor after a quiet spell a list of any age, and #6884, listed
    // 18 minutes before the next fetch, was missing from the home page's carousel
    // (2026-12-26). Forced, because a fetch lands some seconds after its tick: at the
    // next one the cache is just under the TTL and a plain get() would skip every
    // other refresh. A failure keeps the held list, and the next tick tries again.
    setInterval(() => {
      rawListingsResource.get({ force: true })
        .catch(err => console.warn(`[listings] scheduled refresh failed: ${err.message}`));
    }, LISTINGS_CACHE_TTL_MS).unref();
    // Then the names of everyone who ever bought or sold, newest first. Nearly all
    // arrive with the handoff; a cold start takes a few hours at OpenSea's pace.
    await walletNames.fill(salesHistory.wallets());
  })().catch(err => console.warn(`[startup] warm-up stopped: ${err.message}`));
  // Fill the parcel store with whatever the handoff didn't bring (all of it after a
  // cold start: ~51 min at this pace, measured 2026-12-07; requests for parcels not
  // yet held are read on demand meanwhile), then keep it current: re-read a parcel
  // within a minute of an event that changes it, drop a parcel's cached owner when
  // it transfers, and re-read everything daily.
  parcelStore.warm({ concurrency: 4, delayMs: 400 });
  // A handed-over store is as fresh as the old instance kept it, and its poller
  // resumes from the old one's block. The daily re-read used to come from the boot
  // warm-up (the 24 h timer rarely outlives the nightly deploy), so start it here,
  // gently, once the boot traffic has settled; requests are served from memory meanwhile.
  if (parcelHandoff.count > 0) {
    setTimeout(() => parcelStore.warm({ concurrency: 2, delayMs: 400, force: true }), 10 * 60 * 1000).unref();
  }
  // Who holds what, for the collection helper: one Alchemy call now and every 30
  // minutes; transfers in between come from the event poller below.
  refreshOwnerIndex();
  setInterval(refreshOwnerIndex, 30 * 60 * 1000).unref();
  setInterval(() => parcelStore.warm({ concurrency: 2, delayMs: 400, force: true }), 24 * 60 * 60 * 1000).unref();
  parcelPoller = startParcelEventPoller({
    provider: getProvider().provider,
    addresses: [TERRAFORMS_ADDRESS, ANTENNA_ADDRESS],
    startBlock: parcelHandoff.ok ? parcelHandoff.asOfBlock : null,
    onLogs: ({ changed, antenna, transferred, transfers }) => {
      if (changed.size) {
        console.log(`[parcels] on-chain change: ${[...changed].map(id => `#${id}`).join(' ')} — re-reading`);
        parcelStore.refresh(changed);
      }
      for (const id of antenna) {
        readAntennaLive(id).then(s => antennaOverrides.set(id, s)).catch(() => {});
      }
      for (const id of transferred) ownerCache.delete(id);
      for (const t of transfers) ownerIndex.applyTransfer(t.tokenId, t.to);
      chainFeed.add(transfers.map(t => t.txHash)).then(() => {
        // names for the new buyers and sellers, so a sale reaches /sales with them
        walletNames.names(chainFeed.sales().sales.flatMap(s => [s.seller, s.buyer]).filter(Boolean));
      });
    },
    onGap: () => {
      parcelStore.warm({ concurrency: 2, delayMs: 400, force: true });
      chainFeed.start(salesExport?.chain?.block + 1);
    },
  });
  chainFeed.start(salesExport?.chain?.block + 1);
  if (!process.env.ALCHEMY_API_KEY) console.warn('[startup] ALCHEMY_API_KEY not set — floor price will use hardcoded fallback');
  if (!process.env.OPENSEA_API_KEY) console.warn('[startup] OPENSEA_API_KEY not set — listings and sales feeds disabled');
  try {
    const { provider } = getProvider();
    const network = await withTimeout(provider.getNetwork());
    if (network.chainId !== 1n) {
      console.error(`[startup] FATAL: RPC is on chain ${network.chainId}, expected mainnet (1). Prices will be wrong!`);
      process.exit(1);
    }
    console.log(`[startup] RPC connected to Ethereum mainnet`);
  } catch (err) {
    console.warn(`[startup] Could not verify chain ID: ${err.message}`);
  }
});
})();
