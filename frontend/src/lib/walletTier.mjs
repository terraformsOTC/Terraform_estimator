// Tier classification and tier-sort ranking for the wallet view (2026-12-23).
//
// pricingModel.js skips zoneCategory/biomeCategory on isSpecial parcels
// (Godmode, Plague, Lith0, X-Seed, Y-Seed), so falling back to 'Floor' whenever
// those fields are absent misclassified grails like Godmode (#1955) and Y-Seed
// (#8583) as Floor parcels and sorted them at the bottom under `sort: tier`.

export const CATEGORY_ORDER = { Mythical: 0, Rare: 1, Premium: 2, Uncommon: 3, Floor: 4 };

const OVERRIDE_SPECIALS = new Set(['X-Seed', 'Y-Seed', 'Lith0', 'Plague']);
const OVERRIDE_RANK = { Plague: -4, Lith0: -3, 'X-Seed': -2, 'Y-Seed': -1 };

function levelCategory(level) {
  if (level === 1 || level === 20) return 'Mythical';
  if (level === 2 || level === 3 || level === 18 || level === 19) return 'Rare';
  return null;
}

function isOverrideSpecial(traits, pricing) {
  return Boolean(
    traits?.isGodmode
    || pricing?.isSpecial
    || (traits?.specialType && OVERRIDE_SPECIALS.has(traits.specialType)),
  );
}

/**
 * Which tier filter pill ('Mythical' | 'Rare' | 'Premium' | 'Uncommon' | 'Floor')
 * a parcel belongs to, or null when it is a special/origin/grail type that should
 * never fall back into 'Floor'.
 */
export function parcelHighlightTier(parcel) {
  const { traits = {}, pricing = {} } = parcel || {};
  const { mode, specialType, biome, level } = traits;

  // Override specials (Godmode, Plague, Lith0, X-Seed, Y-Seed) bypass zone/biome
  // tiering and are filtered by their own dedicated pills — never 'Floor'.
  if (isOverrideSpecial(traits, pricing)) return null;

  const top = [pricing.zoneCategory, pricing.biomeCategory, levelCategory(level)]
    .filter(c => c && c !== 'Floor')
    .sort((a, b) => (CATEGORY_ORDER[a] ?? 99) - (CATEGORY_ORDER[b] ?? 99))[0];
  if (top) return top;

  // Origin mints, Spines and Biome 0 carry their own special/mode premiums and
  // are never Floor parcels even when their zone and biome are Floor.
  const isOrigin = mode === 'Origin Daydream' || mode === 'Origin Terraform';
  if (isOrigin || specialType === 'Spine' || Number(biome) === 0) return null;

  return 'Floor';
}

/**
 * Numeric rank for `sort: tier` (smaller = rarer, shown first).
 * Override specials sort above Mythical; Origin mints sort no lower than Rare.
 */
export function parcelTierRank(parcel) {
  const { traits = {}, pricing = {} } = parcel || {};
  const { mode, specialType, biome, level } = traits;

  if (traits.isGodmode) return -5;
  if (specialType && specialType in OVERRIDE_RANK) return OVERRIDE_RANK[specialType];
  if (pricing.isSpecial) return -1;

  const top = [pricing.zoneCategory, pricing.biomeCategory, levelCategory(level)]
    .filter(c => c && c !== 'Floor')
    .sort((a, b) => (CATEGORY_ORDER[a] ?? 99) - (CATEGORY_ORDER[b] ?? 99))[0];
  let rank = top ? (CATEGORY_ORDER[top] ?? 4) : 4;

  if (Number(biome) === 0) rank = Math.min(rank, CATEGORY_ORDER.Mythical);
  if (mode === 'Origin Daydream' || mode === 'Origin Terraform') rank = Math.min(rank, CATEGORY_ORDER.Rare);
  if (specialType === 'Spine') rank = Math.min(rank, CATEGORY_ORDER.Uncommon);

  return rank;
}
