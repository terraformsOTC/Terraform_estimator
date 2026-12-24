// Every Terraforms sale since mint, filterable, for the /sales-history feed.
//
// The sales DB lives on the maintainer's machine. ops/daily-refit.sh exports it
// nightly (sales database/export_sales_history.js) to sales-history.json, with the
// daily floor index beside it, and commits both. This module loads the export,
// prices each sale with today's model at the floor in force when it sold, and
// merges in the sales newer than the export: read from the chain (chainSales.js), or
// OpenSea's live feed until the chain has been read.
//
// The sales bot posts the same sales and says the same about each (2026-12-16), so a
// row carries what its post does: `displayPrice` (the whole order's cash), the
// currency, `side` (take-ask: a listing was taken; take-bid: an offer was),
// `bundleWith`, and `paidWith`, the parcels the buyer gave as well as the cash.
//
// Pricing a past sale:
//   - the live listing floor from floor-history.json when a reading exists within
//     72h before the sale (calibrated, exactly as a live estimate is);
//   - otherwise the model's own floor index for that day, which is what the fit
//     was trained against, so no calibration is applied;
//   - for taken listings (side === 'ask'), the standing bid then (bidAt /
//     parcelBidAt) as the offer floor, so a listing and its sale agree; for
//     accepted offers (side === 'bid'), the model itself without the offer floor
//     so an accepted WETH offer is never compared against itself.
// The reference and the over/under figure come from decideBasis, the same rule
// the live feed uses: ask side only, or the floor for a plain parcel under it.
//
// Traits are each parcel's traits TODAY. Mode and chroma can change after a
// sale (a parcel terraformed since), so a filter on them is a filter on what the
// parcel is now.

const { estimatePrice } = require('./pricingModel');
const { estimateHedonic, applyOfferFloor, lowConfidenceFor } = require('./hedonicModel');

// A rare type's estimate (valued from its own few sales, or the fallback): the
// page marks it with an asterisk and a note (frontend lib/rareNote.mjs, 2026-12-18).
function rareOfEstimate(est) {
  if (!est || (est.tier !== 'grail' && est.tier !== 'tier2')) return null;
  return { tier: est.tier, group: est.grail?.group ?? est.tierReason ?? null };
}
const { decideBasis, bidAt } = require('./sales');

const MAX_LIVE_FLOOR_AGE_S = 72 * 3600;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// Mirrors FILTER_ATTRS in frontend/src/components/ParcelFilters.js — the panel's
// values must mean the same thing here, or a chip would match nothing.
const FILTER_ATTRS = {
  mode:   { get: (t) => t.mode || 'Terrain', parse: String },
  chroma: { get: (t) => t.chroma || 'Flow', parse: String },
  level:  { get: (t) => (Number.isInteger(t.level) && t.level > 0 ? t.level : null), parse: Number },
  zone:   { get: (t) => t.zone || null, parse: String },
  biome:  { get: (t) => (Number.isInteger(t.biome) && t.biome >= 0 ? t.biome : null), parse: Number },
  // 0-26, null for origins and seeds above 9950 (server.js bladeIndexOf).
  blade:  { get: (t) => (Number.isInteger(t.blade) ? t.blade : null), parse: Number },
};
const ATTR_KEYS = Object.keys(FILTER_ATTRS);
// Sale size in ETH: ?min=1 keeps sales of at least 1 ETH, ?max=5 at most 5. A
// bundle order's legs carry their share of the order's total (allocateBundles).
const SIZE_PARAMS = { min: 'minPrice', max: 'maxPrice' };

/** Parse ?zone=Alto,Holo&biome=0&min=1 into { zone: Set, biome: Set, minPrice: 1, ... }. */
function parseFilters(query = {}) {
  const filters = {};
  for (const key of ATTR_KEYS) {
    const raw = query[key];
    if (raw == null || raw === '') continue;
    const values = (Array.isArray(raw) ? raw : String(raw).split(','))
      .map((v) => String(v).trim()).filter(Boolean).slice(0, 100)
      .map(FILTER_ATTRS[key].parse)
      .filter((v) => (typeof v === 'number' ? Number.isFinite(v) : true));
    if (values.length) filters[key] = new Set(values);
  }
  for (const [param, key] of Object.entries(SIZE_PARAMS)) {
    const raw = query[param];
    if (raw == null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) filters[key] = n;
  }
  return filters;
}

/** OR within an attribute, AND across attributes — the wallet panel's rule. */
function matches(sale, filters, skipKey = null) {
  if (filters.minPrice != null && !(sale.salePrice >= filters.minPrice)) return false;
  if (filters.maxPrice != null && !(sale.salePrice <= filters.maxPrice)) return false;
  const t = sale.traits;
  if (!t) return ATTR_KEYS.every((k) => k === skipKey || !filters[k]);
  for (const key of ATTR_KEYS) {
    if (key === skipKey) continue;
    const selected = filters[key];
    if (!selected) continue;
    if (!selected.has(FILTER_ATTRS[key].get(t))) return false;
  }
  return true;
}

/**
 * Value counts per attribute, each over the sales matching every OTHER active
 * filter — so picking Alto shows how the Alto sales split by biome, while the
 * zone list still offers every zone that sold.
 */
function facets(sales, filters) {
  const out = {};
  for (const key of ATTR_KEYS) {
    const counts = {};
    for (const s of sales) {
      if (!s.traits || !matches(s, filters, key)) continue;
      const v = FILTER_ATTRS[key].get(s.traits);
      if (v == null) continue;
      counts[v] = (counts[v] || 0) + 1;
    }
    out[key] = counts;
  }
  return out;
}

/**
 * Totals over the whole filtered set, not just the page. A bundle order's legs
 * carry their shares of its total (allocateBundles), so they add up to it in the
 * volume; their shares are inferred, so they stay out of the over/under averages.
 * So does a sale paid partly in parcels, whose volume is its cash.
 */
function summarize(sales) {
  let volume = 0;
  const vs = { floor: [], estimate: [] };
  for (const s of sales) {
    volume += s.salePrice;
    if (s.kind === 'bundle' || s.paidWith) continue;
    if (typeof s.vsReference === 'number' && vs[s.basis]) vs[s.basis].push(s.vsReference);
  }
  const stat = (xs) => {
    if (!xs.length) return null;
    const sorted = [...xs].sort((a, b) => a - b);
    const m = sorted.length >> 1;
    return {
      n: xs.length,
      mean: xs.reduce((a, b) => a + b, 0) / xs.length,
      median: sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2,
    };
  };
  return {
    count: sales.length,
    volume: Math.round(volume * 1000) / 1000,
    vsFloor: stat(vs.floor),
    vsEstimate: stat(vs.estimate),
    first: sales.length ? sales[sales.length - 1].closingDate : null,
    last: sales.length ? sales[0].closingDate : null,
  };
}

// The legs of each bundle order. One transaction can settle two of them.
function bundles(sales) {
  const byOrder = new Map();
  for (const s of sales) {
    if (s.kind !== 'bundle' || !s.txHash) continue;
    const key = `${s.txHash}:${s.orderIndex ?? ''}`;
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(s);
  }
  return [...byOrder.values()];
}

// Each leg of a bundle order names the other parcels in it, so a row can say
// what it sold together with.
function linkBundles(sales) {
  for (const legs of bundles(sales)) {
    const ids = legs.map((s) => s.tokenId).sort((a, b) => a - b);
    for (const s of legs) s.bundleWith = ids.filter((id) => id !== s.tokenId);
  }
}

// A taken listing pays in ETH, an accepted offer in WETH or Blur Pool ETH; the
// export says so where a sale is the exception.
const sideOf = (currency) => (currency === 'ETH' ? 'ask' : 'bid');
// The bot calls Blur Pool ETH what it is worth: ETH.
const displayCurrency = (currency) => (currency === 'BETH' ? 'ETH' : currency);

// export_sales_history.js's rule, for live sales newer than the export.
const BUNDLE_MIN_FLOOR_MULTIPLE = 1.5;

/**
 * What each parcel in a bundle order fetched (2026-12-09: "work out the
 * proportion of value of each parcel based on our estimates of what they are each
 * worth and then ascribe that proportion to the total bundle amount"). A bundle
 * has one real price, its total; it is split between the parcels in proportion to
 * our estimate of each when it sold, the relative standalone value method by
 * which a lump-sum purchase is allocated in accounting. #4075 + #6268 went for
 * 1.30 WETH, which OpenSea shows as 0.65 each; at estimates of about 1.06 and
 * 0.30, #4075 fetched about 1.01 and #6268 about 0.29. Equal shares when a parcel
 * has no estimate. Each leg keeps `orderTotal` and is marked `priceInferred`, and
 * is graded on its share, so every leg of an order reads the same over/under:
 * the order's, against the sum of the estimates.
 */
function allocateBundles(sales) {
  for (const legs of bundles(sales)) {
    const total = legs[0].orderTotal;
    if (!(total > 0)) continue;
    // Other collections' NFTs in the order took some of the money; how much is unknown.
    if (legs[0].otherNfts) {
      for (const s of legs) { s.salePrice = Math.round((total / legs.length) * 1e6) / 1e6; s.priceInferred = true; }
      continue;
    }
    const weighed = legs.every((s) => s.estimate > 0);
    const sum = weighed ? legs.reduce((a, s) => a + s.estimate, 0) : legs.length;
    for (const s of legs) {
      const share = (weighed ? s.estimate : 1) / sum;
      s.salePrice = Math.round(total * share * 1e6) / 1e6;
      s.priceInferred = true;
      s.basis = null; s.reference = null; s.vsReference = null;
      if (s.estimate > 0 && s.floorAtSale > 0 && s.paidValue !== null) {
        const { basis, reference, vsReference } = decideBasis({ salePrice: s.salePrice + (s.paidValue || 0) * share, saleFloor: s.floorAtSale, estimate: s.estimate });
        s.basis = basis; s.reference = reference; s.vsReference = vsReference;
      }
    }
  }
}

/**
 * @param history      parsed sales-history.json, or null
 * @param floorIndex   parsed floor-index.json, or null
 * @param getSnapshotTraits  (tokenId) -> traits | null
 * @param floorHistory () -> the live [{ts, floor}] history, sorted
 * @param chainSales   () -> createChainFeed's sales(), or absent
 */
// `notSales`: `${txHash}:${tokenId}` of fills that were not sales (not-sales.json,
// a loan buyback, 2026-12-24). The export already leaves them out; this keeps the
// sales read since the export from bringing them back.
function createSalesHistory({ history, floorIndex, getSnapshotTraits, floorHistory, parcelBidAt, chainSales, notSales = new Set() }) {
  const days = floorIndex?.days || {};
  const dayKeys = Object.keys(days).sort();

  // Token-level facts, shared by every sale of the parcel.
  const tokenCache = new Map();
  function tokenFacts(tokenId) {
    if (tokenCache.has(tokenId)) return tokenCache.get(tokenId);
    const traits = getSnapshotTraits(tokenId);
    let pricing = null;
    let lowConfidence = null;
    if (traits) {
      // Badge tiers only; they come from trait tables, not from the floor.
      const v1 = estimatePrice(traits, 1);
      pricing = { zoneCategory: v1.zoneCategory ?? null, biomeCategory: v1.biomeCategory ?? null };
      try {
        lowConfidence = lowConfidenceFor(traits, estimateHedonic(traits, 1));
      } catch { /* unpriceable */ }
    }
    const facts = { traits, pricing, lowConfidence };
    tokenCache.set(tokenId, facts);
    return facts;
  }

  function indexFloor(unix) {
    const day = new Date(unix * 1000).toISOString().slice(0, 10);
    if (days[day] > 0) return days[day];
    // Nearest earlier day (the index has a row for every day with sales).
    let lo = 0, hi = dayKeys.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dayKeys[mid] <= day) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found === -1 ? null : days[dayKeys[found]];
  }

  function liveFloor(unix) {
    const h = floorHistory ? floorHistory() : [];
    let lo = 0, hi = h.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (h[mid].ts <= unix) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (found === -1 || unix - h[found].ts > MAX_LIVE_FLOOR_AGE_S) return null;
    return h[found].floor;
  }

  function priceSale(sale) {
    const { traits, pricing, lowConfidence } = tokenFacts(sale.tokenId);
    sale.traits = traits;
    sale.pricing = pricing;
    if (!traits) return sale;
    const live = liveFloor(sale.closingDate);
    const floor = live ?? indexFloor(sale.closingDate);
    sale.floorAtSale = floor;
    sale.floorAtSaleSource = live != null ? 'history' : (floor != null ? 'index' : null);
    if (!(floor > 0)) return sale;
    try {
      const rawEst = estimateHedonic(traits, floor, { floorBasis: live != null ? 'live' : 'index' });
      // Accepted offers (side === 'bid', e.g. WETH/BETH fills) are graded against
      // the model itself, not the offer-floored display value (2026-12-22):
      // otherwise a WETH offer above the model floors the estimate to the bid
      // that just filled and the feed reads 0.0% (#4768: 0.85 WETH vs 0.625 model).
      // Taken listings (side === 'ask') keep the offer floor so a listing and its
      // sale agree (#850).
      let est = rawEst;
      if (sale.side !== 'bid') {
        const collectionBid = bidAt(floorHistory ? floorHistory() : [], sale.closingDate);
        const parcelBid = parcelBidAt ? parcelBidAt(sale) : null;
        est = applyOfferFloor(
          rawEst,
          parcelBid && !(parcelBid.price <= (collectionBid ?? 0)) ? parcelBid.price : collectionBid);
      }
      sale.estimate = est.on;
      const rare = rareOfEstimate(est);
      if (rare) sale.estimateRare = rare;
      if (lowConfidence) sale.lowConfidence = lowConfidence;
      if (sale.paidWith) sale.paidValue = paidValue(sale, floor, live != null ? 'live' : 'index');
      if (sale.kind !== 'bundle' && sale.paidValue !== null) {
        const { basis, reference, vsReference } = decideBasis({
          salePrice: sale.salePrice + (sale.paidValue || 0), saleFloor: floor, estimate: est.on,
        });
        sale.basis = basis; sale.reference = reference; sale.vsReference = vsReference;
      }
    } catch { /* unpriceable: left without an estimate */ }
    return sale;
  }

  // What the parcels a buyer gave were worth when they changed hands: our estimate of
  // each, added to the cash to grade the sale (2026-12-09, on #1955: "the ETH it
  // traded for plus the value of that biome 0 Blossom parcel"). Null when some of it
  // has no estimate (another collection's NFT): the sale is then not graded.
  function paidValue(sale, floor, floorBasis) {
    if (sale.paidWith.otherNfts) return null;
    let sum = 0;
    for (const id of sale.paidWith.tokenIds) {
      const { traits } = tokenFacts(id);
      if (!traits) return null;
      sum += estimateHedonic(traits, floor, { floorBasis })[sale.side === 'bid' ? 'off' : 'on'];
    }
    return Math.round(sum * 1e6) / 1e6;
  }

  // The fields every row has, whichever source it came from.
  function shape({ txHash, tokenId, price, currency, side, unix, seller, buyer, legs, kind, orderTotal, orderIndex, others, paid, paidOther, source }) {
    return {
      eventId: `${txHash}:${tokenId}`,
      txHash,
      tokenId,
      salePrice: price,
      displayPrice: kind === 'bundle' ? orderTotal : price,
      currency: displayCurrency(currency),
      side: side || sideOf(currency),
      closingDate: unix,
      seller, winner: buyer,
      legs, kind,
      orderTotal: kind === 'bundle' ? orderTotal : undefined,
      orderIndex,
      otherNfts: others || undefined,
      paidWith: paid?.length || paidOther ? { tokenIds: paid || [], otherNfts: paidOther || 0 } : undefined,
      basis: null, reference: null, vsReference: null, estimate: null,
      source,
    };
  }

  // Built on first use, newest first.
  let historyRows = null;
  let historyKeys = null;
  function historySales() {
    if (historyRows) return historyRows;
    const rows = history?.rows || [];
    const addrs = history?.addresses || [];
    const currencies = history?.currencies || ['ETH', 'WETH', 'BETH'];
    const kinds = history?.kinds || ['single', 'sweep', 'bundle'];
    historyRows = new Array(rows.length);
    historyKeys = new Set();
    for (let i = 0; i < rows.length; i++) {
      const [unix, tokenId, price, cur, legs, kindIndex, buyer, seller, tx, total, deal] = rows[i];
      const kind = kinds[kindIndex] || 'single';
      historyKeys.add(`${tx}:${tokenId}`);
      historyRows[rows.length - 1 - i] = priceSale(shape({
        txHash: tx, tokenId, price, unix, legs, kind,
        currency: currencies[cur] || 'ETH',
        seller: addrs[seller] || null,
        buyer: addrs[buyer] || null,
        // A bundle's total (export_sales_history.js); an export from before the
        // column carried the total on every leg.
        orderTotal: total ?? price,
        side: deal?.side, orderIndex: deal?.order, others: deal?.others, paid: deal?.paid, paidOther: deal?.paidOther,
        source: 'history',
      }));
    }
    // An export written before an entry joined not-sales.json still holds it.
    if (notSales.size) historyRows = historyRows.filter((s) => !notSales.has(`${String(s.txHash).toLowerCase()}:${s.tokenId}`));
    linkBundles(historyRows);
    allocateBundles(historyRows);
    return historyRows;
  }

  // Live sales come one row per leg, each marked single. Group them by transaction
  // as the export does: several legs at one price from one seller to one buyer, at
  // least 1.5x the day's floor, are one bundle order repeating its total; any other
  // multi-parcel transaction is a sweep of separately priced orders.
  function classifyLive(sales) {
    const byTx = new Map();
    for (const s of sales) {
      if (!s.txHash) continue;
      if (!byTx.has(s.txHash)) byTx.set(s.txHash, []);
      byTx.get(s.txHash).push(s);
    }
    for (const legs of byTx.values()) {
      const tokens = new Set(legs.map((s) => s.tokenId));
      if (tokens.size < 2) continue;
      const oneOrder = new Set(legs.map((s) => s.salePrice)).size === 1
        && new Set(legs.map((s) => s.seller)).size === 1
        && new Set(legs.map((s) => s.winner)).size === 1;
      const floor = indexFloor(legs[0].closingDate);
      const bundle = oneOrder && floor > 0 && legs[0].salePrice >= BUNDLE_MIN_FLOOR_MULTIPLE * floor;
      for (const s of legs) {
        s.legs = tokens.size;
        s.kind = bundle ? 'bundle' : 'sweep';
        // Seaport-era orders report each leg's share (build_order_totals.js), so
        // the total is their sum; the nightly export corrects the rare order that
        // repeats its total, from the chain.
        if (bundle) s.orderTotal = legs.reduce((a, x) => a + x.salePrice, 0);
      }
      if (bundle) for (const s of legs) s.displayPrice = s.orderTotal;
    }
    linkBundles(sales);
    allocateBundles(sales);
    return sales;
  }

  // Sales the chain feed has read since the export.
  function fromChain(sales) {
    const perTx = new Map();
    for (const s of sales) perTx.set(s.txHash, (perTx.get(s.txHash) || 0) + 1);
    const rows = sales.map((s) => {
      const together = s.bundleTokenIds.length + s.bundleOtherNfts;
      return priceSale(shape({
        txHash: s.txHash, tokenId: s.tokenId, unix: s.unix, seller: s.seller, buyer: s.buyer,
        price: s.price, currency: s.currency, side: s.side,
        legs: together > 1 ? together : perTx.get(s.txHash),
        kind: together > 1 ? 'bundle' : perTx.get(s.txHash) > 1 ? 'sweep' : 'single',
        orderTotal: s.price, orderIndex: together > 1 ? s.logIndex : undefined, others: s.bundleOtherNfts,
        paid: s.paidTokenIds, paidOther: s.paidOtherNfts,
        source: 'live',
      }));
    });
    linkBundles(rows);
    allocateBundles(rows);
    return rows;
  }

  // OpenSea's live sales newer than the export, reshaped to the history row.
  function fromLive(s) {
    const v2 = s.pricingV2;
    const side = sideOf(s.currency);
    return {
      eventId: s.txHash ? `${s.txHash}:${s.tokenId}` : s.eventId,
      txHash: s.txHash || null,
      tokenId: s.tokenId,
      salePrice: s.salePrice,
      displayPrice: s.salePrice,
      currency: displayCurrency(s.currency),
      side,
      closingDate: s.closingDate,
      seller: s.seller,
      winner: s.winner,
      legs: 1,
      kind: 'single',
      traits: s.traits,
      pricing: s.pricing ? { zoneCategory: s.pricing.zoneCategory ?? null, biomeCategory: s.pricing.biomeCategory ?? null } : null,
      estimate: v2 ? (side === 'bid' ? (v2.modelOn ?? v2.on) : v2.on) : null,
      ...(rareOfEstimate(v2) ? { estimateRare: rareOfEstimate(v2) } : {}),
      ...(v2?.lowConfidence || (s.traits ? lowConfidenceFor(s.traits, v2) : null)
        ? { lowConfidence: v2?.lowConfidence || lowConfidenceFor(s.traits, v2) }
        : {}),
      basis: s.basis, reference: s.reference, vsReference: s.vsReference,
      floorAtSale: s.floorAtSale, floorAtSaleSource: s.floorAtSaleSource,
      source: 'live',
    };
  }

  // The export's order, reversed: newest first, with the legs of one transaction
  // together (the page boxes a bundle's rows).
  const newestFirst = (a, b) => b.closingDate - a.closingDate || String(b.txHash).localeCompare(String(a.txHash)) || b.tokenId - a.tokenId;

  let merged = { key: undefined, sales: null, liveAdded: 0 };
  function allSales(live) {
    const base = historySales();
    // The chain feed reads every parcel transfer since the export, by the rules the
    // sales bot posts by, so once it is ready it is the whole answer; OpenSea's feed
    // stands in until then.
    const chain = chainSales?.();
    const key = chain?.ready ? `chain ${chain.version}` : `opensea ${live?.fetchedAt ?? null}`;
    if (merged.sales && merged.key === key) return merged;
    const inHistory = (s) => s.txHash && historyKeys.has(`${s.txHash}:${s.tokenId}`);
    let extra;
    if (chain?.ready) {
      extra = fromChain(chain.sales.filter((s) => s.currency && !inHistory(s))).sort(newestFirst);
    } else {
      const newest = base.length ? base[0].closingDate : 0;
      extra = (live?.sales || [])
        .filter((s) => ETH_LIKE.has(s.currency) && !inHistory(s))
        // Anything at or before the export's newest sale is already in it or was
        // dropped from it on purpose (a self-trade, say); only newer sales merge.
        .filter((s) => s.closingDate > newest)
        .map(fromLive)
        .sort(newestFirst);
      classifyLive(extra);
    }
    if (notSales.size) extra = extra.filter((s) => !(s.txHash && notSales.has(`${String(s.txHash).toLowerCase()}:${s.tokenId}`)));
    // A sale the export missed can be older than its newest one.
    const all = extra.length ? [...extra, ...base] : base;
    if (extra.length && extra[extra.length - 1].closingDate < base[0]?.closingDate) all.sort(newestFirst);
    merged = { key, sales: all, liveAdded: extra.length };
    return merged;
  }

  /**
   * One page of sales matching the query, newest first, with facet counts and
   * totals for the whole filtered set.
   */
  function query(params = {}, live = null) {
    const filters = parseFilters(params);
    const { sales: all, liveAdded } = allSales(live);
    const filtered = Object.keys(filters).length ? all.filter((s) => matches(s, filters)) : all;
    const limit = Math.min(Math.max(parseInt(params.limit, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const offset = Math.min(Math.max(parseInt(params.offset, 10) || 0, 0), filtered.length);
    return {
      sales: filtered.slice(offset, offset + limit),
      total: filtered.length,
      offset,
      limit,
      filters: Object.fromEntries(Object.entries(filters).map(([k, v]) => [k, v instanceof Set ? [...v] : v])),
      facets: facets(all, filters),
      summary: summarize(filtered),
      historyExportedAt: history?.exportedAt ?? null,
      historySales: historySales().length,
      liveSalesAdded: liveAdded,
    };
  }

  /**
   * Sale count and volume over trailing windows and per calendar year (UTC),
   * for /stats. Bundle orders count their total once, as in summarize().
   */
  function volumes(live = null, nowSec = Math.floor(Date.now() / 1000)) {
    const { sales: all } = allSales(live);
    const pick = (xs) => { const { count, volume } = summarize(xs); return { count, volume }; };
    const windows = VOLUME_WINDOWS.map(({ key, seconds }) => ({
      key,
      ...pick(seconds == null ? all : all.filter((s) => s.closingDate > nowSec - seconds)),
    }));
    const byYear = new Map();
    for (const s of all) {
      const year = new Date(s.closingDate * 1000).getUTCFullYear();
      if (!byYear.has(year)) byYear.set(year, []);
      byYear.get(year).push(s);
    }
    const years = [...byYear.keys()].sort((a, b) => a - b).map((year) => ({ year, ...pick(byYear.get(year)) }));
    return {
      windows,
      years,
      first: all.length ? all[all.length - 1].closingDate : null,
      historyExportedAt: history?.exportedAt ?? null,
    };
  }

  /** Every buyer and seller, most recent sale first. */
  function wallets() {
    return [...new Set(historySales().flatMap((s) => [s.seller, s.winner]).filter(Boolean))];
  }

  /** Every sale since a moment, newest first. */
  function since(unix, live = null) {
    return allSales(live).sales.filter((s) => s.closingDate >= unix);
  }

  /** Every sale involving any address in addressSet (lowercased Set), newest first. */
  function forWallets(addressSet, live = null) {
    if (!addressSet || addressSet.size === 0) return [];
    const { sales: all } = allSales(live);
    return all.filter((s) =>
      (s.seller && addressSet.has(s.seller.toLowerCase()))
      || (s.winner && addressSet.has(s.winner.toLowerCase())),
    );
  }

  return { query, volumes, since, forWallets, wallets, size: () => historySales().length };
}

const VOLUME_WINDOWS = [
  { key: '24h', seconds: 86_400 },
  { key: '7d', seconds: 7 * 86_400 },
  { key: '30d', seconds: 30 * 86_400 },
  { key: '90d', seconds: 90 * 86_400 },
  { key: '1y', seconds: 365 * 86_400 },
  { key: 'all', seconds: null },
];

const ETH_LIKE = new Set(['ETH', 'WETH', 'BETH']);

module.exports = { createSalesHistory, parseFilters, matches, facets, summarize, FILTER_ATTRS };
