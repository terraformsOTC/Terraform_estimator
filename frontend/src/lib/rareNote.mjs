// One rule for marking an estimate that is not the model's (2026-12-18): the rare
// types, valued from their own few sales (tier 'grail': seeds, Godmode, Lith0,
// Plague, levels 1 and 20, biome-0 Flow Terrain in Rare and Mythical zones) or,
// for a type with no usable sale, from an older fallback (tier 'tier2'). Every
// figure for one carries an asterisk and the same note: the parcel page, the
// listings and sales tables, the wallet cards. It also holds when a WETH offer
// sets the figure.

// 15 rare-type sales since 2023, each priced from the 3 before it (2026-12-17);
// half were within 12%. Not measured for the biome-0 Flow group or the fallback.
export const GRAIL_MISS = '28%';

const NAMES = { Seed: 'X/Y-Seed', 'Level 1/20': 'level 1/20', 'Biome 0 Flow': 'Rare or Mythical zone biome 0 Flow' };
export const rareName = (group) => NAMES[group] ?? group;

// A group's own wording, where it has one.
const OWN_NOTES = {
  'Biome 0 Flow': 'biome0 sales are few and highly variable, collectors should assess each parcel on a standalone basis',
};
const NOTE_NAMES = { Seed: 'X/Y-Seed' };
const notEnough = (group) => `${NOTE_NAMES[group] ?? group} — not enough sales data to give a high confidence price estimate.`;

// Under a list of figures, where the asterisks belong to several types.
export const LIST_NOTE = 'rare type — not enough sales data to give a high confidence price estimate. Its page names the sales behind it.';

/**
 * The note for an estimate, or null when the model made it.
 * @param est  an estimate (pricingV2), or a sales row's { tier, group }
 * @returns { group, text, miss } where miss is the measured average miss or null
 */
export function rareNote(est) {
  if (!est || (est.tier !== 'grail' && est.tier !== 'tier2')) return null;
  const group = est.grail?.group ?? est.group ?? est.tierReason ?? null;
  if (!group) return null;
  const own = OWN_NOTES[group];
  return {
    group,
    text: own ?? notEnough(group),
    miss: est.tier === 'grail' && !own ? GRAIL_MISS : null,
  };
}

/** The note as one line of text, for a hover title. */
export const rareTitle = (note) => (note ? `${note.text}${note.miss ? ` Average miss: ${note.miss}.` : ''}` : undefined);
