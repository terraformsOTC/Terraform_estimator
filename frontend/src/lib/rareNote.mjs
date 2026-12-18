// One rule for marking an estimate that is not the model's (2026-12-18): the rare
// types, valued from their own few sales (tier 'grail': seeds, Godmode, Lith0,
// Plague, levels 1 and 20, biome-0 Flow Terrain in Rare and Mythical zones) or,
// for a type with no usable sale, from an older fallback (tier 'tier2'). Every
// figure for one carries an asterisk and the same note: the parcel page, the
// listings and sales tables, the wallet cards. It also holds when a WETH offer
// sets the figure.

// A group's own wording, where it has one.
const OWN_NOTES = {
  'Biome 0 Flow': 'biome0 sales are few and highly variable, collectors should assess each parcel on a standalone basis',
};
// The parcel's own type, not its group's: levels 1 and 20 share one value, and so do
// the two seeds, but a level-20 parcel is "Level 20" and an X-Seed "X-Seed"
// (2026-12-18). Without the parcel's traits, the group's name.
const GROUP_NAMES = { Seed: 'X/Y-Seed' };
function ownName(group, traits) {
  const level = Number(traits?.level);
  if (group === 'Level 1/20' && (level === 1 || level === 20)) return `Level ${level}`;
  if (group === 'Seed' && (traits?.specialType === 'X-Seed' || traits?.specialType === 'Y-Seed')) return traits.specialType;
  return GROUP_NAMES[group] ?? group;
}
const notEnough = (name) => `${name} — not enough sales data to give a high confidence price estimate.`;

// Under a list of figures, where the asterisks belong to several types.
export const LIST_NOTE = 'rare type — not enough sales data to give a high confidence price estimate.';

/**
 * The note for an estimate, or null when the model made it.
 * @param est     an estimate (pricingV2), or a sales row's { tier, group }
 * @param traits  the parcel's traits (level, specialType), to name its own type
 * @returns { group, text }
 */
export function rareNote(est, traits) {
  if (!est || (est.tier !== 'grail' && est.tier !== 'tier2')) return null;
  const group = est.grail?.group ?? est.group ?? est.tierReason ?? null;
  if (!group) return null;
  return { group, text: OWN_NOTES[group] ?? notEnough(ownName(group, traits)) };
}

/** The note as one line of text, for a hover title. */
export const rareTitle = (note) => note?.text;
