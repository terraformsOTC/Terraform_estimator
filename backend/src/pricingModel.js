// Terraforms Pricing Model v2
// Formula (standard parcels):
//   base_multiple = level_m + (zonebiome_avg − 1)
//     Terrain mode (equal-weight):   zonebiome_avg = zone_m×0.5  + biome_m×0.5
//     Daydream mode (zone-dominant): zonebiome_avg = zone_m×0.85 + biome_m×0.15
//   estimate = Floor × base_multiple × chroma_m
//                   × spine_m × 1of1_m × s0_m × matrix_m × mesa_m × heartbeat_m × lith0like_m × gm_m × origin_mode_m × biome0_zone_tier_m
// Mode is not a multiplier itself — its effect is encoded in the zone/biome
// weighting, originModeMultiple, and DAYDREAM_PREMIUM_DISCOUNT below.
//
//   level_m is the TOTAL multiple of floor a parcel is worth purely by virtue of
//   its level: a floor parcel (zone_m = biome_m = 1, so zonebiome_avg = 1) lands
//   exactly on level_m × floor. The zone/biome premium ABOVE floor
//   (zonebiome_avg − 1) is then added on top of that level baseline.
//   level_m is 1 for mid-levels (L4–17) — a neutral baseline contributing
//   nothing — and > 1 only for basement (L1–3) and penthouse (L18–20).
//   All trait premiums apply to the total — none are level-dependent.
//
// Special parcels:
//   Godmode / Plague:  Floor × special_multiple  (all traits ignored)
//   X-Seed / Y-Seed:  Floor × special_multiple × seed_zone_tier_m  (zone tier only, biome ignored)
//                     If upgraded to Daydream or Terraform: Floor × (special_multiple × 0.72)  (zone tier removed, 28% dampening)
//                     Origin variants and Terrain unchanged.
//   Lith0:            Floor × 18x × [1.2x if Flow chroma] × [1.1x if 1of1]  (Pulse/Hyper unaffected)
// Spine and 1of1 use the standard formula with a multiplier premium appended.

const FLOOR_PRICE_ETH = 0.2; // Update as market moves

// Stamped onto sales records so accuracy/bias analysis can be segmented by
// formula version once persistence lands. Bump when multipliers, weights, or
// formula structure change (patch = data-only, minor = formula change).
const PRICING_MODEL_VERSION = '2.10.1';

// ─── ZONE MULTIPLES ────────────────────────────────────────────────────────────
// The group labels below are v1's own price bands, which still drive the v1
// seed and biome 0 tier multipliers. They are NOT the badges — those come from
// trait-tiers.json (see getDisplayCategory).
const ZONE_MULTIPLES = {
  // Mythical (individual)
  "Shahra": 25.2, "Antenna": 18.9, "Aetherking": 15,
  // Mythical (5.04x)
  "Gemina": 9.72, "[SOON]": 6.5, "Dread": 6.5, "[SUN]": 6.5,
  // Rare (2.9x)
  "Royal": 2.9, "Killscreen": 2.9, "[NOV]": 2.9, "Avidana": 2.9,
  // Rare (2.75x)
  "Mould": 2.75, "First Earth": 2.75, "Tetsu": 2.75, "Aria": 2.75, "Xleph": 2.75,
  // Rare (2.52x)
  "Uwo": 2.52, "Mori": 2.52,
  "Radiant": 2.52, "Venmon": 2.52, "Promiselands": 2.52,
  "Greysunn": 2.52, "Treasure": 2.52, "[HOME]": 2.52,
  // Premium (1.99x)
  "Dhampir": 1.99, "Rocket": 1.99, "Mt Zuka": 1.99, "Valeria": 1.99, "Jadeite": 1.99,
  // Premium (1.82x)
  "Intro Forest": 1.82, "Dynacrypts": 1.82,
  "Cradle": 1.82, "Bubble": 1.82, "Kippsun": 1.82, "Everglades": 1.82,
  "Muxtai X1": 1.82, "pfpfpfpbbx80": 1.82, "Toad": 1.82, "Angel": 1.82,
  // Uncommon (1.51x)
  "[BOSS]": 1.51, "Pepo": 1.51, "Wastelands": 1.51, "[BLOOD]": 1.51,
  "Blushing": 1.51, "Ender": 1.51, "Akileaf": 1.51,
  // Uncommon (1.33x)
  "[NEON]": 1.33, "Calyx": 1.33, "Zerinia": 1.33, "Palace": 1.33,
  "[CUR2]": 1.33, "[DARK]": 1.33, "Warp": 1.33,
  "Blossom": 1.33, "Linosim": 1.33,
  // Uncommon (1.16x)
  "[HYCA]": 1.16, "[YUNA]": 1.16, "[MENU]": 1.16, "Alto": 1.16, "Kairo": 1.16,
  // Floor (1x)
  "[WEN]": 1, "[MOON]": 1, "[SEP]": 1, "Shiro": 1, "Mirage": 1, "Grove": 1,
  "Hyphae": 1, "Mecha": 1, "Riso": 1, "Exduo": 1, "Arc": 1,
  "Nightrose": 1, "Hypermage": 1, "Holo": 1,
  "Ouallada": 1,
};

// ─── BIOME MULTIPLES ───────────────────────────────────────────────────────────
const BIOME_MULTIPLES = {
  // Mythical (individual)
  0: 6.4, 73: 6.4,
  74: 13.75,
  77: 11.25,
  78: 10, 81: 10,
  76: 9.375, 79: 9.375,
  // Rare (3.6x)
  10: 3.6, 11: 3.6, 17: 3.6,
  // Rare (2.4x)
  14: 2.4, 15: 2.4, 16: 2.4, 18: 2.4, 19: 2.4, 20: 2.4,
  39: 2.4, 75: 2.4, 80: 2.4, 87: 2.4, 88: 2.4,
  // Rare (2x)
  12: 2, 13: 2, 82: 2,
  // Premium (1.73x)
  1: 1.73, 2: 1.73, 8: 1.73, 40: 1.73, 42: 1.73,
  85: 1.73, 91: 1.73,
  // Premium (1.51x)
  84: 1.51, 89: 1.51, 90: 1.51,
  // Uncommon (1.27x)
  4: 1.27, 9: 1.27,
  21: 1.27, 22: 1.27, 23: 1.27, 25: 1.27,
  26: 1.27,
  41: 1.27,
  58: 1.27, 86: 1.27,
  // Uncommon (1.1x)
  3: 1.1, 5: 1.1, 6: 1.1, 7: 1.1, 24: 1.1, 28: 1.1, 29: 1.1, 30: 1.1,
  34: 1.1, 35: 1.1, 36: 1.1, 37: 1.1, 38: 1.1,
  65: 1.1, 66: 1.1, 67: 1.1, 68: 1.1, 69: 1.1, 83: 1.1,
  // Floor (1x)
  27: 1, 31: 1, 32: 1, 33: 1,
  43: 1, 44: 1, 45: 1, 46: 1, 47: 1, 48: 1, 49: 1, 50: 1,
  51: 1, 52: 1, 53: 1, 54: 1, 55: 1, 56: 1, 57: 1,
  59: 1, 60: 1, 61: 1, 62: 1, 63: 1, 64: 1,
  70: 1, 71: 1, 72: 1,
};

// ─── LEVEL MULTIPLES ───────────────────────────────────────────────────────────
// Total multiple of floor a floor parcel (no zone/biome premium) is worth purely
// by virtue of its level. Mid-levels (L4–17) are 1 — a neutral baseline. The
// zone/biome premium above floor is added on top; see estimatePrice().
const LEVEL_MULTIPLES = {
  1: 12.5,  // Basement — extremely rare
  2: 2,     // Basement
  3: 1.75,  // Basement
  4: 1,   // Mid-level — neutral baseline (no level premium)
  5: 1,
  6: 1,
  7: 1,
  8: 1,
  9: 1,
  10: 1,
  11: 1,
  12: 1,
  13: 1,
  14: 1,
  15: 1,
  16: 1,
  17: 1,
  18: 1.75, // Penthouse
  19: 2,    // Penthouse
  20: 12.5, // Penthouse — extremely rare
};

// ─── CHROMA MULTIPLES ──────────────────────────────────────────────────────────
const CHROMA_MULTIPLES = {
  "Flow": 1,
  "Pulse": 1.025,
  "Hyper": 1.025,
  // Plague is handled as a special parcel — not applied here
};

// For standard Daydream/Terraform: compress the zone/biome + trait premium above
// floor to this fraction. Ensures these parcels price close to floor regardless of
// zone/biome/trait premiums.
const DAYDREAM_PREMIUM_DISCOUNT = 0.32;

// The level baseline is NOT crushed by the daydream discount — it is only lightly
// shaved, so a basement/penthouse parcel in Daydream/Terraform sits ~10% below its
// Terrain counterpart on the same level (the difference is slight).
const DAYDREAM_LEVEL_DISCOUNT = 0.9;

// ─── SPECIAL PARCEL OVERRIDES ──────────────────────────────────────────────────
// Bypass standard formula entirely.
// Spine and 1of1 are NOT here — they use the standard zone/biome formula + a premium below.
const SPECIAL_TYPES = {
  "Plague":  65,
  "X-Seed":  15,
  "Y-Seed":  17.5,
  "Lith0":   18,
};
const GODMODE_MULTIPLE = 60;

// X-Seed / Y-Seed zone tier multipliers (zone only — biome ignored for seeds)
const SEED_ZONE_TIER_MULTIPLES = {
  "Mythical": 2.5,
  "Rare":     1.7,
  "Premium":  1.4,
  "Uncommon": 1.2,
  "Floor":    1,
};

// Biome 0 (standard formula path — not Lith0) zone-tier bump applied as a
// trait premium on the final estimate. Floor-zone biome 0 parcels unchanged;
// higher-tier zones get a multiplicative boost.
const BIOME0_ZONE_TIER_BUMP = {
  "Mythical": 1.75,
  "Rare":     1.50,
  "Premium":  1.25,
  "Uncommon": 1.10,
  "Floor":    1.00,
};

// ─── TRAIT PREMIUMS ────────────────────────────────────────────────────────────
// Applied on top of the standard zone/biome formula (multiplied in at the end).
const TRAIT_PREMIUMS = {
  "Spine":      1.20,  // +20%
  "Matrix":     1.5,   // +50% — B58 + Intro Forest
  "Mesa":       1.25,  // +25% — B39 + ??? < 30000
  "gm":         1.15,  // +15% — B71 + low ???
  "Heartbeat":  1.35,  // +35% — [BLOOD] zone + Pulse chroma
  "1of1":       1.05,  // +5%
  "S0":         1.05,  // +5% — Season 0 upgrade (V2 + antenna locked during S0)
  // Biome 0 is already priced at 4x (Mythical) in BIOME_MULTIPLES — no extra premium needed.
};

// ─── LITH0-LIKE PREMIUMS (per-token) ─────────────────────────────────────────
// All tokens: 1.8x
const LITH0LIKE_PREMIUMS = {
  3124: 1.8,
  3218: 1.8,
  6005: 1.8,
  6512: 1.8,
  9427: 1.8,
};

// ─── SETS ──────────────────────────────────────────────────────────────────────
const SETS = {
  "Chess biomes": {
    description: "Biomes 85, 39, 26, 27, 38",
    requiredBiomes: [85, 39, 26, 27, 38],
    attainability: "Easy",
    bottleneck: "biome 39",
  },
  // the maintainer, 2026-11-10. A parcel's blade (0-26) rides on its traits as `blade`
  // (server.js bladeIndexOf); origins and X/Y-seeds have none. Blades are drawn
  // only on Daydream and Terraform parcels (v2 renderer), latent on Terrain.
  "Full blade": {
    description: "One parcel with each of the 27 blades",
    allBlades: true,
    attainability: "Medium",
    // 323 parcels carry blade 20 (index 19), the fewest; the most carry 401.
    bottleneck: "blade 20",
  },
  "Binary biomes": {
    description: "Biomes 54, 58, 89",
    requiredBiomes: [54, 58, 89],
    attainability: "Easy",
    bottleneck: "biome 89",
  },
  "Meadow biomes": {
    description: "Biomes 42, 65, 60",
    requiredBiomes: [42, 65, 60],
    attainability: "Easy",
    // 104 parcels, against 125 for biome 65 and 126 for biome 60.
    bottleneck: "biome 42",
  },
  "Blocky biomes": {
    description: "Biomes 0–16",
    requiredBiomes: [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16],
    attainability: "Medium",
    bottleneck: "biome 10",
  },
  "[DUOTONE]": {
    description: "All Duotone zones (designated by [...] naming)",
    requiredZones: ["[SOON]","[SUN]","[NOV]","[HOME]","[NEON]","[BOSS]","[CUR2]","[HYCA]","[YUNA]","[MENU]","[DARK]","[SEP]","[BLOOD]","[WEN]","[MOON]"],
    attainability: "Medium",
    bottleneck: "[SOON] zone",
  },
  "Polychrome set": {
    description: "All polychrome zones (not duotone)",
    requiredZones: [
      "Shahra","Antenna","Gemina","Aetherking","Dread",
      "Tetsu","Killscreen","Aria","First Earth","Uwo","Mould","Avidana","Rocket",
      "Mori","Radiant","Dhampir","Venmon","Promiselands","Xleph","Jadeite",
      "Greysunn","Royal","Angel","Treasure",
      "Intro Forest","Mt Zuka","Dynacrypts","Valeria","Cradle","Bubble","Kippsun",
      "Everglades","Muxtai X1","pfpfpfpbbx80","Toad",
      "Calyx","Zerinia","Palace","Ender","Alto","Warp","Blushing","Blossom",
      "Pepo","Akileaf","Wastelands","Shiro","Mirage","Grove","Hyphae","Mecha",
      "Riso","Exduo","Arc","Kairo","Nightrose","Hypermage","Holo","Linosim","Ouallada",
    ],
    attainability: "Very difficult",
    bottleneck: "Shahra zone",
  },
  "Full level": {
    description: "Levels 1–20 of the Hypercastle",
    requiredLevels: Array.from({ length: 20 }, (_, i) => i + 1),
    attainability: "Very difficult",
    bottleneck: "levels 1 & 20",
  },
  "Grails": {
    description: "One each: X-Seed, Y-Seed, Plague, Lith0, Spine + biome 0 + Origin daydream/terraform",
    requiredSpecialTypes: ["X-Seed", "Y-Seed", "Plague", "Lith0", "Spine"],
    requiredBiomes: [0],
    requiredModes: ["Origin Daydream", "Origin Terraform"],
    attainability: "Very difficult",
    bottleneck: "Plague chroma",
  },
  "Full zone": {
    description: "One parcel from each zone (75 zones)",
    allZones: true,
    attainability: "Very difficult",
    bottleneck: "Shahra zone",
  },
  "Full biome": {
    description: "One parcel from each biome (92 biomes)",
    allBiomes: true,
    attainability: "Very difficult",
    bottleneck: "biome 74",
  },
};

// ─── HELPERS ───────────────────────────────────────────────────────────────────
function getCategoryFromMultiple(multiple) {
  if (multiple >= 4) return "Mythical";
  if (multiple >= 2) return "Rare";
  if (multiple >= 1.5) return "Premium";
  if (multiple >= 1.1) return "Uncommon";
  return "Floor";
}

// Badge tiers, from the objective rubric on /glossary: fitted price multiple in
// the live model plus how many parcels carry the trait. Built by
// scripts/build-trait-tiers.js and committed as a snapshot so a nightly refit
// cannot flip a badge sitting on a boundary.
const TRAIT_TIERS = (() => {
  try {
    return require('./trait-tiers.json');
  } catch (err) {
    console.warn(`[pricing] trait-tiers.json unavailable (${err.message}) — badges fall back to v1 price bands`);
    return { zone: {}, biome: {} };
  }
})();

/**
 * The tier shown on a zone or biome badge.
 *
 * Display only. estimatePrice's internal tiering (seed zone tier, biome 0 zone
 * bump) still runs off the v1 multiples, so /legacy and the Tier-2 special
 * prices keep reproducing the quotes they always did.
 */
function getDisplayCategory(kind, name, multiple) {
  return TRAIT_TIERS[kind]?.[name]?.tier ?? getCategoryFromMultiple(multiple);
}

function getZoneMultiple(zoneName) {
  return ZONE_MULTIPLES[zoneName] ?? 1;
}

function getBiomeMultiple(biome) {
  return BIOME_MULTIPLES[biome] ?? 1;
}

function getLevelMultiple(level) {
  return LEVEL_MULTIPLES[level] ?? 1;
}

function getChromaMultiple(chroma) {
  return CHROMA_MULTIPLES[chroma] ?? 1;
}

// ─── MAIN ESTIMATE FUNCTION ────────────────────────────────────────────────────
function estimatePrice(traits, floorOverride) {
  const { tokenId, zone, biome, level, chroma, mode, specialType, isOneOfOne, isGodmode, isS0, isLith0like, isGm, mysteryOutlier, mysteryValue } = traits;
  const floor = floorOverride ?? FLOOR_PRICE_ETH;

  // Godmode override: X-Seed + Origin Daydream (3 tokens) — priced above X-Seed
  if (isGodmode) {
    return {
      estimatedValue: Math.round(floor * GODMODE_MULTIPLE * 1000) / 1000,
      floor,
      isSpecial: true,
      specialType,
      specialMultiple: GODMODE_MULTIPLE,
      formula: `${floor} ETH × ${GODMODE_MULTIPLE}x (Godmode)`,
    };
  }

  // Special parcel: bypass standard formula entirely
  // (Spine and 1of1 are NOT in SPECIAL_TYPES — they use the formula below)
  if (specialType && SPECIAL_TYPES[specialType] != null) {
    const baseMultiple = SPECIAL_TYPES[specialType];

    // X-Seed / Y-Seed: apply zone tier multiplier on top of base multiple (biome ignored).
    // Daydream/Terraform upgrades dampen the seed: 15% discount on base, zone tier dropped.
    // Origin variants and Terrain mode keep the standard zone-tier formula.
    if (specialType === 'X-Seed' || specialType === 'Y-Seed') {
      const isDampenedMode = mode === 'Daydream' || mode === 'Terraform';
      const zoneCategory = getCategoryFromMultiple(getZoneMultiple(zone));
      const seedZoneTier = isDampenedMode ? 1 : (SEED_ZONE_TIER_MULTIPLES[zoneCategory] ?? 1);
      const dampening = isDampenedMode ? 0.72 : 1;
      const effectiveBase = Math.round(baseMultiple * dampening * 1000) / 1000;
      const specialMultiple = Math.round(effectiveBase * seedZoneTier * 1000) / 1000;
      return {
        estimatedValue: Math.round(floor * specialMultiple * 1000) / 1000,
        floor,
        isSpecial: true,
        specialType,
        specialMultiple,
        formula: isDampenedMode
          ? `${floor} ETH × (${baseMultiple} × ${dampening}) (${specialType}, ${mode} dampened) × 1x (zone tier removed)`
          : `${floor} ETH × ${baseMultiple}x (${specialType}) × ${seedZoneTier}x (${zoneCategory} zone: ${zone})`,
      };
    }

    // Lith0: +15% if Flow chroma (Pulse/Hyper unaffected), +10% if also 1of1
    if (specialType === 'Lith0') {
      const flowBonus   = (!chroma || chroma === 'Flow') ? 1.2 : 1;
      const oneOf1Bonus = isOneOfOne ? 1.1 : 1;
      const specialMultiple = Math.round(baseMultiple * flowBonus * oneOf1Bonus * 1000) / 1000;
      let formula = `${floor} ETH × ${baseMultiple}x (Lith0)`;
      if (flowBonus  > 1) formula += ` × ${flowBonus}x (Flow chroma)`;
      if (oneOf1Bonus > 1) formula += ` × ${oneOf1Bonus}x (1of1 bonus)`;
      return {
        estimatedValue: Math.round(floor * specialMultiple * 1000) / 1000,
        floor,
        isSpecial: true,
        specialType,
        specialMultiple,
        formula,
      };
    }

    // Default: flat special multiple (Plague, etc.)
    return {
      estimatedValue: Math.round(floor * baseMultiple * 1000) / 1000,
      floor,
      isSpecial: true,
      specialType,
      specialMultiple: baseMultiple,
      formula: `${floor} ETH × ${baseMultiple}x (${specialType})`,
    };
  }

  const zoneMultiple = getZoneMultiple(zone);
  const biomeMultiple = getBiomeMultiple(biome);
  const levelMultiple = getLevelMultiple(level);
  // Biome 0 + Terrain: chroma-specific premium. Flow → 1.56x flat; Pulse → 1.025 × 1.15 = 1.179x; Hyper unchanged.
  // Daydream/Terraform/Origin variants on biome 0 fall back to standard chroma multiples.
  let chromaMultiple = getChromaMultiple(chroma);
  if (biome === 0 && mode === 'Terrain') {
    if (chroma === 'Flow' || !chroma) chromaMultiple = 1.56;
    else if (chroma === 'Pulse') chromaMultiple = 1.179;
  }

  // Daydream/Terraform modes: zone is the dominant trait, biome adds little premium
  const isDaydreamMode = ['Daydream', 'Origin Daydream', 'Terraform', 'Origin Terraform'].includes(mode);
  // Origin Daydream / Origin Terraform share treatment (terraform mode is a
  // committed daydream). Compress zone premium (factor 0.5) — floor zones
  // unaffected, high-tier zones have reduced impact on valuation.
  const isOriginMode = mode === 'Origin Daydream' || mode === 'Origin Terraform';
  const effectiveZoneMultiple = isOriginMode
    ? Math.round((1 + (zoneMultiple - 1) * 0.5) * 1000) / 1000
    : zoneMultiple;
  const zoneWeight  = isDaydreamMode ? 0.85 : 0.5;
  const biomeWeight = isDaydreamMode ? 0.15 : 0.5;
  const zonebiomeAvg = effectiveZoneMultiple * zoneWeight + biomeMultiple * biomeWeight;

  // Trait premiums — applied on top of the level term
  const spineMultiple     = specialType === 'Spine'                        ? TRAIT_PREMIUMS['Spine']     : 1;
  const oneOf1Multiple    = (specialType === '1of1' || isOneOfOne)         ? TRAIT_PREMIUMS['1of1']      : 1;
  const s0Multiple        = isS0                                           ? TRAIT_PREMIUMS['S0']        : 1;
  const isTerrain         = mode === 'Terrain';
  const matrixMultiple    = (isTerrain && biome === 58 && zone === 'Intro Forest') ? TRAIT_PREMIUMS['Matrix']    : 1;
  // 30000 is manually determined based on parcel animations — the threshold below which
  // the terrain renders as the distinctive Mesa plateau. Independent of MYSTERY_P5 (20000).
  const mesaMultiple      = (isTerrain && biome === 39 && mysteryValue != null && mysteryValue < 30000) ? TRAIT_PREMIUMS['Mesa']      : 1;
  const heartbeatMultiple = (isTerrain && zone === '[BLOOD]' && chroma === 'Pulse')     ? TRAIT_PREMIUMS['Heartbeat'] : 1;
  const lith0likeMultiple  = isLith0like ? (LITH0LIKE_PREMIUMS[tokenId] ?? 1) : 1;
  const gmMultiple         = isGm ? TRAIT_PREMIUMS['gm'] : 1;
  // Origin Daydream/Terraform mode multiplier. Basement/penthouse parcels
  // (level_m ≠ 1) already carry a large level baseline, so they get a tempered
  // 1.5x instead of the 3x applied to mid-level origin parcels.
  const originModeMultiple = isOriginMode ? (levelMultiple !== 1 ? 1.5 : 3.0) : 1;
  const zoneCategory       = getCategoryFromMultiple(zoneMultiple);
  // Biome 0 (standard formula path only — Lith0 / X-Seed / Y-Seed return early
  // before reaching here) gets a multiplicative bump tied to the zone's tier.
  const biome0ZoneTierBump = biome === 0 ? (BIOME0_ZONE_TIER_BUMP[zoneCategory] ?? 1) : 1;

  // Level sets a baseline multiple of floor (level_m); the zone/biome premium
  // above floor (zonebiomeAvg − 1) is layered on top, so a floor parcel lands
  // exactly on level_m × floor. The trait premiums (chroma, spine, …) multiply
  // the base — so the biome-0 Flow bump and Pulse/Hyper boosts affect every parcel.
  const levelPremium     = levelMultiple - 1;   // 0 for mid-levels (L4–17)
  const zoneBiomePremium = zonebiomeAvg - 1;    // ≥ 0
  const traitProduct = chromaMultiple * spineMultiple * oneOf1Multiple * s0Multiple *
                       matrixMultiple * mesaMultiple * heartbeatMultiple *
                       lith0likeMultiple * gmMultiple * originModeMultiple * biome0ZoneTierBump;

  // Standard Daydream/Terraform: the zone/biome + trait premium above floor is
  // heavily compressed (these parcels price near floor), but the level baseline is
  // only lightly shaved (DAYDREAM_LEVEL_DISCOUNT) so a basement/penthouse daydream
  // parcel sits ~10% below its Terrain counterpart. Never goes below floor.
  // Terrain and Origin modes use the full base (origin scales via originModeMultiple).
  const isStandardDaydreamMode = (mode === 'Daydream' || mode === 'Terraform');
  let estimatedValue;
  if (isStandardDaydreamMode) {
    const zoneBiomeBase     = floor * (1 + zoneBiomePremium) * traitProduct;  // level-neutral
    const compressedBase    = floor + (zoneBiomeBase - floor) * DAYDREAM_PREMIUM_DISCOUNT;
    const levelContribution = floor * levelPremium * traitProduct * DAYDREAM_LEVEL_DISCOUNT;
    estimatedValue = compressedBase + levelContribution;
  } else {
    estimatedValue = floor * (1 + levelPremium + zoneBiomePremium) * traitProduct;
  }
  const totalMultiple   = Math.round((estimatedValue / floor) * 100) / 100;

  const zoneBiomeStr = isDaydreamMode
    ? `(${effectiveZoneMultiple}×0.85 + ${biomeMultiple}×0.15)${isOriginMode && effectiveZoneMultiple !== zoneMultiple ? ` [zone compressed: ${zoneMultiple}→${effectiveZoneMultiple}]` : ''}`
    : `((${zoneMultiple} + ${biomeMultiple}) / 2)`;
  // Standard daydream/terraform: zone/biome premium compressed, level baseline
  // lightly shaved. Otherwise: level baseline (if ≠ 1) + zone/biome premium.
  let formula;
  if (isStandardDaydreamMode) {
    formula = `${floor} × [1 + (${zoneBiomeStr} − 1)×${DAYDREAM_PREMIUM_DISCOUNT}(daydream)`;
    if (levelMultiple !== 1) formula += ` + (${levelMultiple} − 1)×${DAYDREAM_LEVEL_DISCOUNT}(lvl)`;
    formula += `]`;
  } else {
    formula = levelMultiple !== 1
      ? `${floor} × (${levelMultiple}(lvl base) + [${zoneBiomeStr} − 1](zone/biome premium))`
      : `${floor} × ${zoneBiomeStr}`;
  }
  if (chromaMultiple    !== 1) formula += ` × ${chromaMultiple}(chroma)`;
  if (spineMultiple     !== 1) formula += ` × ${spineMultiple}(spine)`;
  if (oneOf1Multiple    !== 1) formula += ` × ${oneOf1Multiple}(1of1)`;
  if (s0Multiple        !== 1) formula += ` × ${s0Multiple}(s0)`;
  if (matrixMultiple    !== 1) formula += ` × ${matrixMultiple}(matrix)`;
  if (mesaMultiple      !== 1) formula += ` × ${mesaMultiple}(mesa)`;
  if (heartbeatMultiple !== 1) formula += ` × ${heartbeatMultiple}(heartbeat)`;
  if (lith0likeMultiple !== 1) formula += ` × ${lith0likeMultiple}(lith-0like)`;
  if (gmMultiple         !== 1) formula += ` × ${gmMultiple}(gm)`;
  if (originModeMultiple !== 1) formula += ` × ${originModeMultiple}(${mode.toLowerCase()})`;
  if (biome0ZoneTierBump !== 1) formula += ` × ${biome0ZoneTierBump}(biome0 zone tier)`;

  return {
    estimatedValue: Math.round(estimatedValue * 1000) / 1000,
    floor,
    isSpecial: false,
    zoneMultiple,
    ...(isOriginMode ? { effectiveZoneMultiple } : {}),
    biomeMultiple,
    zonebiomeAvg: Math.round(zonebiomeAvg * 100) / 100,
    levelMultiple,
    chromaMultiple,
    spineMultiple,
    oneOf1Multiple,
    s0Multiple,
    matrixMultiple,
    mesaMultiple,
    heartbeatMultiple,
    lith0likeMultiple,
    gmMultiple,
    originModeMultiple,
    biome0ZoneTierBump,
    totalMultiple: Math.round(totalMultiple * 100) / 100,
    // Badge tiers — see getDisplayCategory. `zoneCategory` above stays the
    // v1 price-derived one and keeps driving biome0ZoneTierBump.
    zoneCategory: getDisplayCategory('zone', zone, zoneMultiple),
    biomeCategory: getDisplayCategory('biome', biome, biomeMultiple),
    formula,
  };
}

// ─── SET DETECTION ─────────────────────────────────────────────────────────────
// Does a parcel count toward a set? For the sets that need one parcel of EVERY
// level, zone or biome, every parcel counts, so they report `coversAll` instead
// of a member list (a chip filtering to the whole wallet would show nothing new).
function setMember(setDef, p) {
  const biome = parseInt(p.biome, 10);
  if (setDef.requiredSpecialTypes) {
    return setDef.requiredSpecialTypes.includes(p.specialType)
      || (setDef.requiredBiomes || []).includes(biome)
      || (setDef.requiredModes || []).includes(p.mode);
  }
  if (setDef.requiredBiomes) return setDef.requiredBiomes.includes(biome);
  if (setDef.requiredZones) return setDef.requiredZones.includes(p.zone);
  return false;
}

const coversAll = setDef => !!(setDef.allZones || setDef.allBiomes || setDef.requiredLevels || setDef.allBlades);
// What the wallet's tooltip says about a coversAll set.
const coversAllNote = setDef => (setDef.allBlades
  ? 'every parcel with a blade counts toward it (not origins or X/Y-seeds)'
  : 'every parcel counts toward it');
const BLADE_COUNT = 27;

// `members: true` adds each set's `tokenIds` (the wallet page's set chips filter
// the grid by them); parcels must then carry tokenId.
function detectSets(parcels, { members = false } = {}) {
  const ownedBiomes = new Set(parcels.map(p => parseInt(p.biome, 10)).filter(b => !isNaN(b)));
  const ownedZones = new Set(parcels.map(p => p.zone).filter(Boolean));
  const ownedLevels = new Set(parcels.map(p => parseInt(p.level, 10)).filter(l => !isNaN(l)));
  const ownedSpecialTypes = new Set(parcels.map(p => p.specialType).filter(Boolean));
  const ownedModes = new Set(parcels.map(p => p.mode).filter(Boolean));
  const ownedBlades = new Set(parcels.map(p => p.blade).filter(b => Number.isInteger(b)));

  const ALL_ZONES = Object.keys(ZONE_MULTIPLES);
  const ALL_BIOMES = Object.keys(BIOME_MULTIPLES).map(Number);

  return Object.entries(SETS).map(([setName, setDef]) => {
    let missingItems = [];

    if (setDef.requiredSpecialTypes) {
      const missingSpecials = setDef.requiredSpecialTypes.filter(t => !ownedSpecialTypes.has(t));
      const missingOrigin = setDef.requiredModes.some(m => ownedModes.has(m))
        ? [] : ['Origin Daydream or Terraform'];
      const missingBiomesHere = (setDef.requiredBiomes || [])
        .filter(b => !ownedBiomes.has(b)).map(b => `biome ${b}`);
      missingItems = [...missingSpecials, ...missingOrigin, ...missingBiomesHere];
    } else if (setDef.requiredBiomes) {
      missingItems = setDef.requiredBiomes.filter(b => !ownedBiomes.has(b)).map(b => `biome ${b}`);
    } else if (setDef.requiredZones) {
      missingItems = setDef.requiredZones.filter(z => !ownedZones.has(z));
    } else if (setDef.requiredLevels) {
      missingItems = setDef.requiredLevels.filter(l => !ownedLevels.has(l)).map(l => `L${l}`);
    } else if (setDef.allZones) {
      missingItems = ALL_ZONES.filter(z => !ownedZones.has(z));
    } else if (setDef.allBiomes) {
      missingItems = ALL_BIOMES.filter(b => !ownedBiomes.has(b)).map(b => `biome ${b}`);
    } else if (setDef.allBlades) {
      // Numbered 1-27 for people, as on /helper and the filters.
      missingItems = Array.from({ length: BLADE_COUNT }, (_, i) => i)
        .filter(i => !ownedBlades.has(i)).map(i => `blade ${i + 1}`);
    }

    const missingCount = missingItems.length;
    return {
      name: setName,
      description: setDef.description,
      attainability: setDef.attainability,
      bottleneck: setDef.bottleneck,
      completed: missingCount === 0,
      missingCount,
      missingItems: missingCount > 0 && missingCount <= 5 ? missingItems.map(String) : null,
      ...(members ? {
        coversAll: coversAll(setDef),
        ...(coversAll(setDef) ? { coversAllNote: coversAllNote(setDef) } : {}),
        tokenIds: coversAll(setDef) ? null : parcels.filter(p => setMember(setDef, p)).map(p => Number(p.tokenId)),
      } : {}),
    };
  });
}

module.exports = {
  estimatePrice,
  detectSets,
  SETS,
  FLOOR_PRICE_ETH,
  PRICING_MODEL_VERSION,
  // Exported for the hedonic fit, which uses these hand-tuned values as Bayesian
  // priors for traits with too few sales to estimate (see sales database/build_priors.js).
  // Read-only consumers — nothing here mutates them.
  ZONE_MULTIPLES,
  BIOME_MULTIPLES,
  LEVEL_MULTIPLES,
  TRAIT_PREMIUMS,
};
