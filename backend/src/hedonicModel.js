// Terraforms Hedonic Pricing Model (v2, fitted)
//
// The multipliers here are FITTED to actual settlements rather than hand-tuned:
// weighted Ridge on ln(price / floor_at_sale) over ~20k eligible sales, a trait
// with too little data for that leaning on its own recency-weighted sales instead
// (v1's hand-set multipliers only where a trait has none).
// See "sales database/MODELING.md" for the fit, the parameter sweep, and the
// honest A/B against v1.
//
// Two sub-models, differing only in how the settlement side is priced:
//   money sword ON  — retail / ask   (what a buyer pays taking a listing)
//   money sword OFF — liquidation / bid (what a seller nets accepting an offer)
// Together they bracket a parcel: OFF is the floor of the realistic range, ON the
// ceiling. Both numbers are SETTLED sale prices — the fit's target is
// ln(price / floor_at_sale) over sales that actually cleared. ASK is therefore the
// listing price that gets taken, not the listing price someone posts and holds.
//
// The two share one fit. A single weighted Ridge runs over all 20,271 sales with
// an is-ask indicator, and that coefficient IS the spread: ask = bid x 1.1241.
// Structurally, off <= on for every parcel — the same parcel priced on two sides,
// not two parcels priced independently.
//
// It used to be two separate fits at 80/20 and 20/80 weight mass, with nothing
// tying them together. Per-trait noise then flipped 1,626 of 9,911 parcels (16.4%,
// and 32% of the plainest sixth) to bid-above-ask, against raw data that says ask
// clears ~25% above bid at every level bucket and zone-richness quartile. The
// fitted like-for-like spread is smaller than that raw gap — +12.4% against +24.6%
// — because the raw number is partly composition: different parcels sell on each
// side. Controlling for traits is what the indicator does.
//
// This is the site's pricing model. It replaced pricingModel.js (v1) as the
// headline estimate; v1 still computes alongside it and is served on the unlinked
// /legacy page. On the live sales feed at cutover, v2 missed by 11.3% median
// absolute error against v1's 27.2%, closer on 39 of 50 settled sales — most of
// v1's gap being a level bias, since v1 read high and parcels cleared under it.

const { estimatePrice } = require('./pricingModel');
const coeffs = require('./pricing-v2-coeffs.json');
const { grailGroupOf, grailValue, FLOOR_SHARE: GRAIL_FLOOR_SHARE } = require('./grails');

// The latest sale of each ultra-rare type (built nightly by "sales database/
// build_grail_anchors.js"). A group without one keeps the older pricing below.
let GRAIL_ANCHORS = {};
try { GRAIL_ANCHORS = require('./grail-anchors.json').groups || {}; } catch { GRAIL_ANCHORS = {}; }

// Levels 2 and 19 are one value (2026-12-08: "Level 1 and Level 20 should be
// treated exactly the same ... This applies to level 2 and 19 as well"). Level 2 is
// always Kairo and level 19 always Alto, so the pair shares one zone x level
// premium, the geometric mean of the two the fit gives (1.62x each on 2026-12-08;
// the zones differed by 4%). Levels 1 and 20 are valued from their latest sale
// (grails.js).
const MIRROR_LEVELS = {
  2: { zone: 'Kairo', otherLevel: 19, otherZone: 'Alto' },
  19: { zone: 'Alto', otherLevel: 2, otherZone: 'Kairo' },
};

// Bump when the coefficients are refit or the application logic changes, so sales
// records can be segmented by which model produced them. 2.0.0 is a structural
// change, not a refit: one fit with a side indicator instead of two independent
// fits, and alpha 30 instead of the CV pick (see fit_hedonic.py — CV scores the
// most recent 20% of the DB, which is adjacent to training, and its choice was the
// worst of the grid against sales that landed after the DB was built).
// 2.1.0 (2026-09-03) IS a refit: the sales DB was three weeks stale, and the live
// feed alpha was tuned against was missing ~30% of its sales (Blur Pool fills,
// which are bid-side). With both fixed the alpha minimum moves 30 -> 10.
// 2.2.0 (2026-09-23) changes the features: 1of1 / S0 / Spine are fitted rather
// than v1 premiums stacked on the fit, Daydream/Terraform parcels get a fitted
// discount on their biome premium, and the fit runs at half-life 180d / alpha 3.
// Chosen by a rolling-origin backtest — see HALF_LIFE_D in fit_hedonic.py.
// 2.3.0 (2026-10-20): level 20, Dread and biome 39 lean on their own
// recent sales rather than v1's hand-set numbers (SALES_ANCHORED in
// fit_hedonic.py, which lists every trait approved since), Lith0 and Plague are priced from their own sales, Y-Seeds are
// valued as X-Seeds, Spine adds nothing on a level-20 (penthouse) parcel, and the
// fit takes sweep legs at their own price (9k more sales).
// 2.3.1 (2026-10-20): First Earth, Avidana, biome 17 and the Biome 0 Flow
// and Matrix badges move to their own sales too — the five whose sales sat above v1.
// 2.3.2 (2026-10-21): level 20 is priced by its own recent sales alone (the
// two May 2026 sales; SALES_ONLY in fit_hedonic.py), and its sales above 40x the
// floor count.
// 2.3.3 (2026-10-21): biomes 74, 77, 78 and 81 set to what their two latest
// sales say, Plague's floor multiple lowered in line with its sales, Godmode
// priced from its sales instead of v1 (45x the floor, ask side), two bids he knows
// were accepted far under value left out (excluded-sales.json), every visual trait
// (Mesa, gm, Matrix, Heartbeat, Synchro, Lith0-like) a tag only, and each sale read
// in the mode the parcel was in when it sold (build_dream_history.js).
// 2.4.0 (2026-12-08): the ultra-rare types (seeds, Godmode, Lith0, Plague,
// levels 1 and 20) are valued from their own latest sale in ETH, 90% pinned to it,
// instead of as floor multiples (grails.js); levels 2 and 19 share one premium.
// 2.4.1 (2026-12-09): the average of their last 3 sales instead of the
// latest alone; a parcel the buyer gave as well counts toward the price (#1955).
// 2.5.0 (2026-12-23): biome 9, Tetsu, Aetherking and Shahra lean on their own
// sales (SALES_ANCHORED), DDTF x biome scales off fitted biome premiums rather
// than v1 priors, 1of1 splits Terrain vs non-Terrain, Terrain high-??? (>50k)
// enters the fit, and Origin Terraform is flagged low-confidence.
const HEDONIC_MODEL_VERSION = '2.5.0';

// Tier-2: too few sales to fit. As in v1 the type sets the value — the parcel's
// other traits don't stack on it. Lith0, Plague and Godmode are one floor
// multiple each, from their own sales (special_multiples, from fit_hedonic.py);
// X-Seed and Y-Seed keep v1's (X-Seed) price, collapsed to a point. Spine and 1of1 are NOT here — they are
// premiums layered onto the standard formula.
const TIER2_SPECIALS = new Set(['X-Seed', 'Y-Seed', 'Lith0', 'Plague']);
const SPECIAL_MULTIPLES = coeffs.special_multiples || {};
// Y-Seeds are valued as X-Seeds (2026-10-20); v1 put them 17% above.
const V1_PRICED_AS = { 'Y-Seed': 'X-Seed' };

const MODE_GROUP = {
  'Terrain': 'Terrain',
  'Daydream': 'DDTF', 'Terraform': 'DDTF',
  'Origin Daydream': 'ORIG', 'Origin Terraform': 'ORIG',
};

// v1's premiums for the three parcel flags. Since 2.2.0 the fit estimates these
// itself (multipliers.extra); the v1 values are only used by a coefficients file
// that predates that, so an older JSON still prices the way it was fitted to.
const V1_FLAG_PREMIUMS = { spine: 1.20, one_of_one: 1.05, s0: 1.05 };

// The fit's target divides by the ENDOGENOUS floor index, which sits below the
// live listing floor. Applying a fitted multiple to a live floor without dividing
// that gap back out inflates every estimate. Measured by
// "sales database/calibrate-floor.js"; absent, fall back to 1 (uncorrected) rather
// than silently guessing a constant.
const FLOOR_CALIBRATION = coeffs.floor_calibration?.value ?? 1;

// exp(beta) on the is-ask indicator: ask = bid x this, for every parcel. Read
// rather than hardcoded so a refit carries through.
const ASK_PREMIUM = coeffs.ask_premium?.value ?? 1;

/**
 * THE RULE FOR ESTIMATOR VALUES (2026-12-08): if the model value is higher
 * than the highest WETH bid, show the model value; if the WETH bid is higher, show
 * the WETH bid. Applied to each end of the range: off = max(model off, bid),
 * on = max(model on, bid). A parcel with a 0.85 bid and a model of 0.26-0.31
 * reads 0.85; one with a 0.19 collection bid and a model of 0.18-0.21 reads
 * 0.19-0.21.
 *
 * The bid is the best one the parcel could be sold into: the collection-wide
 * offer, an offer on the parcel itself, or a trait offer covering it (server.js
 * passes the best; see parcelOffers.js). `source` (optional) says which —
 * { scope: 'item' | 'trait' | 'collection', maker?, expires?, traits? } — and is
 * returned as `offerFloorSource` when the bid lifts the estimate.
 *
 * Until 2026-12-08 the ask end went to bid x ASK_PREMIUM instead (the model's own
 * bid-to-ask spread), which put the figure above both the model and the bid;
 * The maintainer's rule replaced that the same day. The bidding bot's ceilings
 * (~/ops/bidding/ceilings.js) still use that older basis until he says otherwise.
 */
function applyOfferFloor(estimate, offer, source) {
  if (!estimate || !(offer > 0) || !(estimate.off < offer)) return estimate;
  const round = (x) => Math.round(x * 1000) / 1000;
  const out = {
    ...estimate,
    off: round(offer),
    on: round(Math.max(estimate.on, offer)),
    // What the number would have been without the bid, so the UI (and anyone
    // reading the API) can tell a bid-set estimate from a modelled one.
    modelOff: estimate.off,
    modelOn: estimate.on,
    offerFloor: round(offer),
  };
  if (source?.scope) out.offerFloorSource = { ...source };
  return out;
}

/** Badge tests. MUST stay in lockstep with badges() in fit_hedonic.py — a badge
 *  applied on a definition the model did not fit is worse than no badge at all. */
function badgeFlags(traits) {
  // The visual traits (Mesa, gm, Matrix, Heartbeat, Synchro, Lith0-like) are tags
  // only since 2026-10-21: no premium in the model. Biome 0 Flow is a
  // biome-and-chroma effect and stays.
  return {
    biome0_flow: String(traits.biome) === '0' && traits.chroma === 'Flow',
  };
}

/**
 * Total floor-multiple for one sub-model, with a human-readable breakdown.
 * Unknown trait levels resolve to 1.0 — the reference parcel's value — which is
 * also what the reference zone/biome themselves carry.
 */
function subModelMultiple(modelKey, traits) {
  const M = coeffs[modelKey].multipliers;
  const parts = [];
  const push = (label, v) => { if (v !== 1) parts.push({ label, multiple: Number(v.toFixed(4)) }); };

  let mult = M.baseline_multiple;
  parts.push({ label: 'baseline', multiple: Number(mult.toFixed(4)) });

  const mirror = MIRROR_LEVELS[Number(traits.level)];
  const mirrored = mirror && traits.zone === mirror.zone;
  if (mirrored) {
    const own = (M.zone[mirror.zone] ?? 1) * (M.level[String(traits.level)] ?? 1);
    const other = (M.zone[mirror.otherZone] ?? 1) * (M.level[String(mirror.otherLevel)] ?? 1);
    const pooled = Math.sqrt(own * other);
    mult *= pooled; push(`L${traits.level} ${traits.zone} = L${mirror.otherLevel} ${mirror.otherZone}`, pooled);
  } else {
    const zoneM = M.zone[traits.zone] ?? 1;
    mult *= zoneM; push(`zone ${traits.zone}`, zoneM);
  }

  const biomeM = M.biome[String(traits.biome)] ?? 1;
  mult *= biomeM; push(`biome ${traits.biome}`, biomeM);

  if (!mirrored) {
    const levelM = M.level[String(traits.level)] ?? 1;
    mult *= levelM; push(`L${traits.level}`, levelM);
  }

  if (traits.chroma === 'Pulse' || traits.chroma === 'Hyper') {
    const c = M.chroma[traits.chroma] ?? 1;
    mult *= c; push(traits.chroma, c);
  }

  const g = MODE_GROUP[traits.mode] || 'Terrain';
  if (g !== 'Terrain') {
    const m = M.mode[g] ?? 1;
    mult *= m; push(g === 'DDTF' ? 'daydream/terraform' : 'origin', m);
  }

  // Daydream/Terraform hide the terrain, so the biome premium is scaled down by a
  // fitted per-biome factor (prior ** beta, beta < 0). Absent in pre-2.2 files.
  const modeBiome = M.mode_biome?.[g]?.[String(traits.biome)];
  if (modeBiome != null) { mult *= modeBiome; push(`biome ${traits.biome} in ${g === 'DDTF' ? 'daydream/terraform' : g}`, modeBiome); }

  const flags = badgeFlags(traits);
  for (const [name, on] of Object.entries(flags)) {
    if (!on) continue;
    const b = M.badge[name] ?? 1;
    mult *= b; push(name, b);
  }

  const fitted = M.extra || {};
  const flag = (key, label) => {
    const v = fitted[key] ?? V1_FLAG_PREMIUMS[key];
    mult *= v; push(`${label}${fitted[key] == null ? ' (v1 prior)' : ''}`, v);
  };
  // Penthouse outranks Spine (2026-10-20): on level 20 the Spine flag adds
  // nothing, as the fit treats it (fit_hedonic.py load_records).
  if (traits.specialType === 'Spine' && Number(traits.level) !== 20) flag('spine', 'spine');
  if (traits.isOneOfOne) {
    if (g !== 'Terrain' && fitted.one_of_one_non_terrain != null) flag('one_of_one_non_terrain', '1of1 (non-terrain)');
    else flag('one_of_one', '1of1');
  }
  if (traits.isS0) flag('s0', 'S0');
  if (g === 'Terrain' && traits.mysteryValue != null && traits.mysteryValue > 50000 && fitted.high_mystery_terrain != null) {
    flag('high_mystery_terrain', 'high ???');
  }

  return { multiple: mult, parts };
}

// How far an estimate has typically been from the sale, by the number of sales behind
// the parcel's least-sold trait. Measured 2026-12-17 on 3,316 single sales since October
// 2024, each priced by a model fitted only on earlier sales: the median miss was 8.8%.
const TYPICAL_MISS = [
  { under: 60, miss: 0.25 },        // 86 sales
  { under: 120, miss: 0.21 },       // 322
  { under: 200, miss: 0.14 },       // 517
  { under: Infinity, miss: 0.07 },  // 2,391
];
const FEW_SALES = 120;
const SALES_BY_TRAIT = new Map((coeffs.money_sword_off?.prior_audit || []).map((a) => [`${a.kind} ${a.name}`, a.n]));

/**
 * What an estimate rests on, for the parcel page: how many sales each of the parcel's
 * traits has had, fewest first, and how far such estimates typically miss. Null for the
 * rare types, which are priced from their own sales (they name them), and for a parcel
 * on the reference zone and biome, which have the most sales of all and no count here.
 */
function evidenceFor(traits) {
  if (!traits || isTier2(traits) || (grailGroupOf(traits) && GRAIL_ANCHORS[grailGroupOf(traits)])) return null;
  const sales = [['zone', traits.zone], ['biome', traits.biome], ['level', traits.level]]
    .map(([kind, name]) => ({ kind, name: String(name), n: SALES_BY_TRAIT.get(`${kind} ${name}`) }))
    .filter((s) => s.n != null)
    .sort((a, b) => a.n - b.n);
  if (!sales.length) return null;
  // thin: the traits under the bar, the only ones the page names when the estimate is thin (2026-12-20).
  const thin = sales.filter((s) => s.n < FEW_SALES);
  return { sales, few: thin.length > 0, thin, typicalMiss: TYPICAL_MISS.find((m) => sales[0].n < m.under).miss };
}

const RARE_GROUP_NAMES = { Seed: 'X/Y-Seed' };
function rareOwnName(group, traits) {
  const level = Number(traits?.level);
  if (group === 'Level 1/20' && (level === 1 || level === 20)) return `Level ${level}`;
  if (group === 'Seed' && (traits?.specialType === 'X-Seed' || traits?.specialType === 'Y-Seed')) return traits.specialType;
  return RARE_GROUP_NAMES[group] ?? group;
}

/**
 * Unified low-confidence flag for any parcel estimate (2026-12-23):
 *   1. Rare types priced from few own sales or fallback (grail / tier2),
 *   2. All Biome 0 parcels (few and highly variable sales),
 *   3. Model parcels whose least-sold trait has under FEW_SALES (120) sales.
 * Returns null when high-confidence, else { kind: 'rare' | 'biome0' | 'thin', text }.
 */
function lowConfidenceFor(traits, est = null) {
  if (!traits) return null;
  if (est && (est.tier === 'grail' || est.tier === 'tier2')) {
    const group = est.grail?.group ?? est.group ?? est.tierReason ?? null;
    if (group === 'Biome 0 Flow') {
      return { kind: 'biome0', text: 'Biome 0 — few and highly variable sales; assess standalone' };
    }
    if (group) {
      return { kind: 'rare', text: `${rareOwnName(group, traits)} — limited sales data; assess standalone` };
    }
  }
  if (Number(traits.biome) === 0) {
    return { kind: 'biome0', text: 'Biome 0 — few and highly variable sales; assess standalone' };
  }
  if (traits.mode === 'Origin Terraform') {
    return { kind: 'rare', text: 'Origin Terraform (12 parcels) — limited sales data; assess standalone' };
  }
  const ev = evidenceFor(traits);
  if (ev?.few && ev.thin?.length) {
    const parts = ev.thin.map(({ kind, name, n }) => {
      const label = kind === 'zone' ? `${name} zone` : `${kind} ${name}`;
      return `${label} - ${n.toLocaleString('en-US')} ${n === 1 ? 'sale' : 'sales'}`;
    });
    return { kind: 'thin', text: `Limited sales data: ${parts.join(', ')}` };
  }
  return null;
}

function isTier2(traits) {
  return Boolean(traits.isGodmode) || TIER2_SPECIALS.has(traits.specialType);
}

/**
 * Hedonic estimate for a parcel.
 *
 * @param traits  same shape pricingModel.estimatePrice takes (getSnapshotTraits output)
 * @param floor   floor price in ETH
 * @param opts.floorBasis  'live'  (default) a listing floor — Alchemy, floor-history.
 *                                  FLOOR_CALIBRATION is applied.
 *                         'index' the endogenous floor index the model trained on.
 *                                  No calibration — it is already the right basis.
 * @returns { off, on, ... } where off <= on always, by construction. Tier-2 is
 *          its type's floor multiple from sales (Lith0, Plague), else v1's price
 *          collapsed to a point.
 */
function estimateHedonic(traits, floor, opts = {}) {
  const basis = opts.floorBasis ?? 'live';
  const calibration = basis === 'live' ? FLOOR_CALIBRATION : 1;
  const effectiveFloor = floor * calibration;

  const round = (x) => Math.round(x * 1000) / 1000;

  // The ultra-rare types: the average of their own last 3 sales in ETH, each 90%
  // pinned (grails.js).
  const grailGroup = grailGroupOf(traits);
  const anchor = grailGroup && GRAIL_ANCHORS[grailGroup];
  if (anchor) {
    const v = grailValue(anchor, traits, effectiveFloor, ASK_PREMIUM);
    const sales = anchor.sales || [anchor];
    const describe = (s) => `#${s.tokenId} ${s.extra ? `${s.paid} ETH + #${s.extra.tokenId} (~${s.extra.value})` : `${s.price} ETH`} `
      + `(${s.side === 'BID' ? 'accepted offer' : 'taken listing'}), ${s.date}`;
    const one = sales.length === 1;
    const moved = `${one ? '' : 'each '}moved by ${GRAIL_FLOOR_SHARE * 100}% of the floor's move since`
      + (grailGroup === 'Seed' ? ' and to this parcel\'s zone tier / mode' : '');
    const lead = one ? `the last ${grailGroup} sale` : `average of the last ${sales.length} ${grailGroup} sales`;
    const parts = [{
      label: `${lead}, ${moved}: ${sales.map(describe).join('; ')}`,
      multiple: Number(v.off.toFixed(4)),
    }];
    return {
      off: round(v.off),
      on: round(v.on),
      offMultiple: Math.round((v.off / effectiveFloor) * 100) / 100,
      onMultiple: Math.round((v.on / effectiveFloor) * 100) / 100,
      tier: 'grail',
      tierReason: grailGroup,
      grail: {
        group: grailGroup,
        sales: sales.map((s) => ({
          tokenId: s.tokenId, price: s.price, side: s.side, date: s.date,
          ...(s.extra ? { paid: s.paid, extra: { tokenId: s.extra.tokenId, value: s.extra.value } } : {}),
        })),
        floorShare: GRAIL_FLOOR_SHARE,
      },
      floor,
      effectiveFloor: Math.round(effectiveFloor * 100000) / 100000,
      floorCalibration: calibration,
      // In ETH here, not floor multiples: the parts multiply to the bid.
      breakdown: { off: parts, on: [...parts, { label: 'taken listing', multiple: ASK_PREMIUM }] },
      modelVersion: HEDONIC_MODEL_VERSION,
    };
  }

  if (isTier2(traits)) {
    const type = traits.isGodmode ? 'Godmode' : traits.specialType;
    const sp = SPECIAL_MULTIPLES[type];
    if (sp?.multiple > 0) {
      const label = `${type} (${sp.n} ${sp.n === 1 ? 'sale' : 'sales'}, last ${sp.last_sale})`;
      return {
        off: round(effectiveFloor * sp.multiple),
        on: round(effectiveFloor * sp.multiple * ASK_PREMIUM),
        offMultiple: Math.round(sp.multiple * 100) / 100,
        onMultiple: Math.round(sp.multiple * ASK_PREMIUM * 100) / 100,
        tier: 'tier2',
        tierReason: type,
        special: { type, multiple: sp.multiple, sales: sp.n, lastSale: sp.last_sale },
        floor,
        effectiveFloor: Math.round(effectiveFloor * 100000) / 100000,
        floorCalibration: calibration,
        breakdown: {
          off: [{ label, multiple: sp.multiple }],
          on: [{ label, multiple: sp.multiple }, { label: 'taken listing', multiple: ASK_PREMIUM }],
        },
        modelVersion: HEDONIC_MODEL_VERSION,
      };
    }
    // No sales multiple for this type: the range collapses to a point and the
    // number is v1's (a Y-Seed's as if it were an X-Seed).
    const v1Traits = V1_PRICED_AS[type] ? { ...traits, specialType: V1_PRICED_AS[type] } : traits;
    const v1Value = estimatePrice(v1Traits, floor).estimatedValue;
    return {
      off: v1Value,
      on: v1Value,
      tier: 'tier2',
      tierReason: traits.isGodmode ? 'Godmode' : traits.specialType,
      floor,
      effectiveFloor: floor,
      floorCalibration: 1,
      modelVersion: HEDONIC_MODEL_VERSION,
    };
  }

  const offR = subModelMultiple('money_sword_off', traits);
  const onR = subModelMultiple('money_sword_on', traits);

  return {
    off: round(effectiveFloor * offR.multiple),
    on: round(effectiveFloor * onR.multiple),
    offMultiple: Math.round(offR.multiple * 100) / 100,
    onMultiple: Math.round(onR.multiple * 100) / 100,
    tier: 'tier1',
    floor,
    effectiveFloor: Math.round(effectiveFloor * 100000) / 100000,
    floorCalibration: calibration,
    breakdown: { off: offR.parts, on: onR.parts },
    modelVersion: HEDONIC_MODEL_VERSION,
  };
}

module.exports = {
  estimateHedonic,
  evidenceFor,
  lowConfidenceFor,
  applyOfferFloor,
  isTier2,
  ASK_PREMIUM,
  HEDONIC_MODEL_VERSION,
  FLOOR_CALIBRATION,
  COEFFS_META: coeffs.meta,
};
