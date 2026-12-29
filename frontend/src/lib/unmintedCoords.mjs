// Deterministic Hypercastle coordinate parsing & formatting for unminted parcels.
//
// Matches terraforms.art's coordinate convention (`1-0-3` slug, `Level 1 at {0, 3}`
// detail title, `Level 1 {0,3}` grid card label) while keeping legacy sequential
// queue IDs (9912–11104) resolvable as silent backwards-compatible fallbacks.

export const MAX_MINTED_TOKEN_ID = 9911;
export const MAX_LEGACY_TOKEN_ID = 11104;

// Level grid dimensions from TerraformsDataStorage.sol (levels 1..20).
export const LEVEL_DIMENSIONS = [
  4, 8, 8, 16, 16, 24, 24, 24, 16, 32,
  32, 16, 48, 48, 24, 24, 16, 8, 8, 4,
];

export function formatUnmintedSlug(level, x, y) {
  return `${level}-${x}-${y}`;
}

export function formatUnmintedTitle(level, x, y) {
  return `Level ${level} at {${x}, ${y}}`;
}

export function formatUnmintedShort(level, x, y) {
  return `Level ${level} {${x},${y}}`;
}

/**
 * Parse unminted coordinate inputs:
 *   - "1-0-3" (canonical slug)
 *   - "1/0/3"
 *   - "Level 1 at {0, 3}" / "Level 1 {0,3}" / "L1 {0,3}"
 *   - "L1/X0/Y3"
 */
export function parseUnmintedCoords(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  let m = s.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{1,2})$/);
  if (!m) {
    m = s.match(/^(?:level|l)\s*(\d{1,2})\s*(?:at\s*)?\{\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\}$/i);
  }
  if (!m) {
    m = s.match(/^l\s*(\d{1,2})\s*[/\s·]+\s*x\s*(\d{1,2})\s*[/\s,]+\s*y\s*(\d{1,2})$/i);
  }
  if (!m) return null;
  const level = parseInt(m[1], 10);
  const x = parseInt(m[2], 10);
  const y = parseInt(m[3], 10);
  if (level < 1 || level > 20) return null;
  const dim = LEVEL_DIMENSIONS[level - 1];
  if (x < 0 || x >= dim || y < 0 || y >= dim) return null;
  return { level, x, y, slug: formatUnmintedSlug(level, x, y), key: `${level}/${x}/${y}` };
}

/**
 * Strict check for canonical coordinate slug "L-x-y" (used in URLs and /img/:id).
 */
export function isUnmintedSlug(raw) {
  if (typeof raw !== 'string' || !/^\d{1,2}-\d{1,2}-\d{1,2}$/.test(raw)) return false;
  const parsed = parseUnmintedCoords(raw);
  return parsed !== null && parsed.slug === raw;
}

/**
 * Parse any parcel search input or ?token= param:
 *   - Minted ID (1..9911)
 *   - Unminted coordinates (1-0-3, Level 1 at {0, 3}, ...)
 *   - Legacy unminted queue ID (9912..11104)
 */
export function parseParcelInput(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return null;
    if (raw >= 1 && raw <= MAX_MINTED_TOKEN_ID) {
      return { kind: 'minted', tokenId: raw, canonical: String(raw) };
    }
    if (raw > MAX_MINTED_TOKEN_ID && raw <= MAX_LEGACY_TOKEN_ID) {
      return { kind: 'unminted-legacy', tokenId: raw, unmintedId: raw - MAX_MINTED_TOKEN_ID };
    }
    return null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  if (/^\d+$/.test(s)) {
    return parseParcelInput(parseInt(s, 10));
  }

  const coords = parseUnmintedCoords(s);
  if (coords) {
    return { kind: 'unminted-coords', ...coords, canonical: coords.slug };
  }
  return null;
}

export function formatParcelAlt(id) {
  const s = String(id);
  if (isUnmintedSlug(s)) {
    const { level, x, y } = parseUnmintedCoords(s);
    return `Unminted parcel ${formatUnmintedTitle(level, x, y)}`;
  }
  return `Parcel ${s}`;
}
