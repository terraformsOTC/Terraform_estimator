// One rule for marking low-confidence estimates (updated 2026-12-23):
//   - rare types priced from few own sales or fallback (tier 'grail' / 'tier2'),
//   - all Biome 0 parcels (few and highly variable sales),
//   - model parcels whose least-sold trait has under 120 sales (evidence.few /
//     backend lowConfidence).
// Replaces earlier separate "not enough sales data" / "biome0 sales are few..." /
// "insufficient sales data" copy with a single "Low confidence estimate*" tag on
// parcel pages and "*" + unified footnote on lists/tables. Still holds when a WETH
// offer sets the figure.

const GROUP_NAMES = { Seed: 'X/Y-Seed' };
function ownName(group, traits) {
  const level = Number(traits?.level);
  if (group === 'Level 1/20' && (level === 1 || level === 20)) return `Level ${level}`;
  if (group === 'Seed' && (traits?.specialType === 'X-Seed' || traits?.specialType === 'Y-Seed')) return traits.specialType;
  return GROUP_NAMES[group] ?? group;
}

const BIOME0_NOTE = 'Biome 0 — few and highly variable sales; assess standalone';
const ORIGIN_TF_NOTE = 'Origin Terraform (12 parcels) — limited sales data; assess standalone';
const rareFallbackText = (name) => `${name} — limited sales data; assess standalone`;

// Under a list or table of figures, where asterisks mark low-confidence estimates.
export const LIST_NOTE = 'Low confidence estimate — limited or high-variance sales data.';

/**
 * Low-confidence note for an estimate, or null when high-confidence.
 * Accepts backend-computed `est.lowConfidence`, a rare-type estimate (`tier`
 * grail/tier2), Biome 0 traits, or thin `evidence` (`evidence.few`).
 * @returns {{ kind: string, text: string } | null}
 */
export function lowConfidenceNote(est, traits = null, evidence = null) {
  if (est?.lowConfidence?.text) {
    return { kind: est.lowConfidence.kind || 'low', text: est.lowConfidence.text };
  }
  if (est && (est.tier === 'grail' || est.tier === 'tier2')) {
    const group = est.grail?.group ?? est.group ?? est.tierReason ?? null;
    if (group === 'Biome 0 Flow') return { kind: 'biome0', text: BIOME0_NOTE };
    if (group) return { kind: 'rare', text: rareFallbackText(ownName(group, traits)) };
  }
  if (traits && Number(traits.biome) === 0) {
    return { kind: 'biome0', text: BIOME0_NOTE };
  }
  if (traits && traits.mode === 'Origin Terraform') {
    return { kind: 'rare', text: ORIGIN_TF_NOTE };
  }
  if (evidence?.few && evidence.thin?.length) {
    const parts = evidence.thin.map(({ kind, name, n }) => {
      const num = Number(n);
      const label = kind === 'zone' ? `${name} zone` : `${kind} ${name}`;
      return `${label} - ${num.toLocaleString('en-US')} ${num === 1 ? 'sale' : 'sales'}`;
    });
    return { kind: 'thin', text: `Limited sales data: ${parts.join(', ')}` };
  }
  return null;
}

// Preserved alias for existing callers/tests.
export const rareNote = lowConfidenceNote;

/** The note as one line of text, for a hover title. */
export const rareTitle = (note) => note?.text;
