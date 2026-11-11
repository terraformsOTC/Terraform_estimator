// The collecting sets, as written for a reader.
//
// The backend's SETS rubric (backend/src/pricingModel.js) is the machine-readable
// version — which biomes/zones/levels a set requires, and what detectSets checks a
// wallet against. This is the prose that goes with it. `name` is the join key
// across all three consumers (glossary, /traits#sets, the wallet view), so it has to match
// the backend's SETS keys exactly.
//
// `size` is how many parcels complete the set. The list is in the order the sets
// section of /traits renders: roughly easiest to hardest by size, except that Full
// blade sits under Chess biomes (the maintainer, 2026-11-10) — the two glyph-themed sets
// together. The backend's SETS keep the same order, so the wallet's chips match.
//
// Colour is difficulty, which is NOT the same ordering — Grails needs only seven
// parcels but two of them are a Plague and a Spine, so it sits early in the list
// and yellow, with Full level, Full zone and Full biome (the maintainer, 2026-11-10/11). Green easy, blue
// medium, purple hard, yellow near-impossible.
export const SETS_GLOSSARY = [
  { name: 'Binary biomes',  size:  3, color: '#34d399', description: 'One parcel from biomes 54, 58, and 89. These biomes all have binary 0/1 characters in their animations.' },
  { name: 'Meadow biomes',  size:  3, color: '#34d399', description: 'One parcel from biomes 42, 65, and 60. These biomes all have the appearance of wind flowing over grass in their animations.' },
  { name: 'Chess biomes',   size:  5, color: '#34d399', description: 'One parcel from biomes 85, 39, 26, 27, and 38. These biomes all have various chess piece unicode characters in their animations.' },
  { name: 'Full blade',     size: 27, color: '#60a5fa', description: 'One parcel with each of the 27 blades, the character sets the v2 renderer animates across a parcel. Blades show only on Daydream and Terraform parcels (on a Terrain parcel the blade is latent until it is dreamed), and only on a parcel\'s raised cells, so the examples here are Terraform parcels on the v2 renderer whose canvas is raised (a Daydream parcel shows its blade where you paint on it). Origin, X-Seed and Y-Seed parcels have no blade.' },
  { name: 'Grails',         size:  7, color: '#ffe401', description: 'One parcel from each of special parcel types: X-Seed, Y-Seed, Plague, Lith0, and Spine, plus a biome 0 parcel and an Origin Daydream or Origin Terraform.' },
  { name: '[DUOTONE]',      size: 15, color: '#60a5fa', description: 'One parcel from every duotone zone. These zones are all easily identified by their square bracket naming convention (e.g. [BLOOD], [MOON], [SOON]) and are distinct for their two-colour animations.' },
  { name: 'Blocky biomes',  size: 17, color: '#60a5fa', description: 'One parcel from the first 16 biomes, including biome 0. These parcels are all made up of various "blocky" unicode characters that create very distinctive and recognisable animations.' },
  { name: 'Full level',     size: 20, color: '#ffe401', description: 'One parcel at each of the 20 levels of the Hypercastle (L1–L20). Parcels on the top and the bottom of the Hypercastle are the most difficult to acquire.' },
  { name: 'Polychrome set', size: 60, color: '#c084fc', description: 'One parcel from every multicoloured zone. These are easily identified by their standard case names without brackets.' },
  { name: 'Full zone',      size: 75, color: '#ffe401', description: 'One parcel from every zone in the collection.' },
  { name: 'Full biome',     size: 92, color: '#ffe401', description: 'One parcel from every biome. The hardest set of all to acquire.' },
];

export const setStyle = (name) => SETS_GLOSSARY.find(s => s.name === name) || null;

// The wallet view colours completed sets from the same list, so a new set never
// renders unstyled there because a second hardcoded map was missed.
export const SET_COLORS = Object.fromEntries(SETS_GLOSSARY.map(s => [s.name, s.color]));
