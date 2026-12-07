// neighbours.js — which parcels touch, from where each sits in the hypercastle.
//
// A parcel sits on a level, in an x/y cell of that level's grid, fixed at mint:
// x/y from parcel-constants.json, the level from minted-traits.json. Two parcels
// are neighbours when their cells touch on the same level. Beside = they share an
// edge (up to 4); diagonal = they touch only at a corner (up to 4), which the maintainer
// calls "less neighbourly" (2026-12-07), so the two are kept apart everywhere.
// Each level has its own grid, so nothing above or below counts.

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const CORNERS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

let index = null; // { pos: tokenId -> { level, x, y }, cell: 'level:x:y' -> tokenId }

function build() {
  const constants = require('./parcel-constants.json');
  const minted = require('./minted-traits.json');
  const levelOf = new Map(Object.values(minted).map(r => [Number(r.tokenId), r.level]));
  const pos = new Map();
  const cell = new Map();
  for (const [id, c] of Object.entries(constants)) {
    const tokenId = Number(id);
    const level = levelOf.get(tokenId);
    if (!Array.isArray(c) || !Number.isInteger(level)) continue;
    const [, x, y] = c;
    pos.set(tokenId, { level, x, y });
    cell.set(`${level}:${x}:${y}`, tokenId);
  }
  return { pos, cell };
}

/** A parcel's neighbours, ascending: { beside: [tokenId…], diagonal: [tokenId…] }. */
function neighboursOf(tokenId) {
  index ||= build();
  const p = index.pos.get(Number(tokenId));
  if (!p) return { beside: [], diagonal: [] };
  const around = offsets => offsets
    .map(([dx, dy]) => index.cell.get(`${p.level}:${p.x + dx}:${p.y + dy}`))
    .filter(n => n != null)
    .sort((a, b) => a - b);
  return { beside: around(SIDES), diagonal: around(CORNERS) };
}

/**
 * Every parcel touching one of `tokenIds`, keyed by kind: neighbour id -> the
 * given parcels it touches. A parcel beside one of them and diagonal to another
 * counts as beside only.
 */
function neighbourhood(tokenIds) {
  const beside = new Map();
  const diagonal = new Map();
  const add = (map, id, of) => (map.get(id) || map.set(id, []).get(id)).push(of);
  for (const id of tokenIds) {
    const n = neighboursOf(id);
    n.beside.forEach(b => add(beside, b, Number(id)));
    n.diagonal.forEach(d => add(diagonal, d, Number(id)));
  }
  for (const id of beside.keys()) diagonal.delete(id);
  return { beside, diagonal };
}

module.exports = { neighboursOf, neighbourhood };
