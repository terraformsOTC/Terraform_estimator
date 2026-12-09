// The best WETH offer standing on a parcel when it sold, so a sale is graded
// against max(model, highest bid) as the site values parcels (the maintainer, 2026-12-08:
// "yes feed it the intel history").
//
// Two sources, in order:
//   - sale-bids.json, exported nightly on the Mac mini from the bidding bot's
//     intel collector (every offer each minute since 2026-10-28, with status
//     changes): "sales database/export_sale_bids.js";
//   - for sales newer than that export, the offer book this server reads every 5
//     minutes (parcelOffers.js), recorded here as it changes. It starts empty at
//     each boot, so a sale between the nightly export and the deploy that follows
//     it (minutes) gets the collection bid only.
// Collection-wide offers are not here: floor-history.json carries those (bidAt in
// sales.js), and the caller takes the higher of the two.

const KEEP_S = 3 * 86400;
const MAX_GAP_S = 15 * 60; // a sale with no offer read in the 15 minutes before it: unknown

function loadSaleBids() {
  try { return require('./sale-bids.json'); } catch { return { since: null, builtThrough: null, bids: {} }; }
}

/**
 * The offer book over time, as this server read it.
 *
 * Stored per OFFER, not per parcel: each offer is kept once, with the first and
 * last read it was seen in, and a trait offer's parcels are one Set shared by every
 * offer on the same parcels. The first version (2026-12-08) kept a snapshot of
 * each parcel's best offers whenever they changed; trait offers cover most of the
 * collection and the rival reprices every few minutes, so almost every read wrote
 * ~9,700 snapshots (~40 MB an hour) and the API ran out of heap within hours
 * (Render exit 134, 2026-12-09 08:12 UTC).
 *
 * record({ offers: [{ price, maker, scope, expires, tokens }] }, at)
 *   one successful read of the book: every offer that counts (buildOfferIndex's
 *   `used`), with the parcels it can fill.
 */
function createLiveBidHistory({ keepS = KEEP_S } = {}) {
  const reads = [];            // unix s of each successful read, ascending
  let open = new Map();        // offer key -> its span, for offers in the last read
  const items = new Map();     // tokenId -> spans of item offers on it
  const traits = new Map();    // shared parcel Set -> spans of trait offers on those parcels
  const sets = new Map();      // token list signature -> shared Set
  let spans = 0;
  let traitSpans = 0;

  function sharedSet(tokens) {
    const key = tokens.join(',');
    let set = sets.get(key);
    if (!set) { set = new Set(tokens); sets.set(key, set); }
    return { key, set };
  }

  function record(index, at = Math.floor(Date.now() / 1000)) {
    const offers = index?.offers;
    if (!Array.isArray(offers)) return;
    reads.push(at);
    const next = new Map();
    for (const o of offers) {
      if (!o || !Array.isArray(o.tokens) || !o.tokens.length) continue;
      const maker = String(o.maker).toLowerCase();
      const item = o.scope === 'item' && o.tokens.length === 1;
      const ids = item ? { key: String(o.tokens[0]) } : sharedSet(o.tokens);
      const key = `${o.scope}|${maker}|${o.price}|${o.expires}|${ids.key}`;
      if (next.has(key)) continue;
      let span = open.get(key);
      if (span) {
        span.to = at;
      } else {
        span = { price: o.price, maker, scope: o.scope, expires: o.expires, from: at, to: at };
        if (item) {
          span.token = o.tokens[0];
          const list = items.get(span.token);
          if (list) list.push(span); else items.set(span.token, [span]);
        } else {
          const list = traits.get(ids.set);
          if (list) list.push(span); else traits.set(ids.set, [span]);
          traitSpans++;
        }
        spans++;
      }
      next.set(key, span);
    }
    open = next;

    // Forget what is older than keepS, keeping the read in force at the cutoff
    // and every offer seen in it or after.
    const cutoff = at - keepS;
    while (reads.length > 1 && reads[1] <= cutoff) reads.shift();
    const oldest = reads[0];
    const keep = (span) => span.to >= oldest;
    for (const [id, list] of items) {
      if (list.every(keep)) continue;
      const kept = list.filter(keep);
      spans -= list.length - kept.length;
      if (kept.length) items.set(id, kept); else items.delete(id);
    }
    for (const [set, list] of traits) {
      if (list.every(keep)) continue;
      const kept = list.filter(keep);
      spans -= list.length - kept.length;
      traitSpans -= list.length - kept.length;
      if (kept.length) traits.set(set, kept); else traits.delete(set);
    }
    for (const [k, set] of sets) if (!traits.has(set)) sets.delete(k);
  }

  // Best offer on the parcel at `ts`, the seller's own excluded; null when unknown.
  function bidAt(tokenId, ts, seller) {
    let lo = 0, hi = reads.length - 1, found = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (reads[m] <= ts) { found = m; lo = m + 1; } else hi = m - 1; }
    if (found === -1 || ts - reads[found] > MAX_GAP_S) return null;
    const read = reads[found];
    const id = Number(tokenId);
    const who = seller ? String(seller).toLowerCase() : null;
    let best = null;
    const consider = (s) => {
      if (s.from > read || s.to < read) return;
      if (who && s.maker === who) return;
      if (s.expires && s.expires <= ts) return;
      if (!best || s.price > best.price) best = { price: s.price, maker: s.maker, expires: s.expires, scope: s.scope };
    };
    for (const s of items.get(id) || []) consider(s);
    for (const [set, list] of traits) if (set.has(id)) for (const s of list) consider(s);
    return best;
  }

  return {
    record,
    bidAt,
    get size() { return spans; },
    get since() { return reads[0] ?? null; },
    stats: () => ({ reads: reads.length, spans, itemParcels: items.size, traitSpans, tokenSets: sets.size, since: reads[0] ?? null }),
  };
}

/**
 * @param saleBids  the parsed sale-bids.json
 * @param live      a createLiveBidHistory()
 * @returns (sale: { txHash, tokenId, closingDate, seller }) -> { price, scope, maker } | null
 */
function createSaleBidLookup(saleBids, live) {
  const bids = saleBids?.bids || {};
  const builtThrough = saleBids?.builtThrough ?? null;
  return (sale) => {
    const key = sale.txHash ? `${String(sale.txHash).toLowerCase()}:${sale.tokenId}` : null;
    const hit = key && bids[key];
    if (hit) return { price: hit[0], scope: hit[1], maker: hit[2] };
    // Covered by the export and no bid then: none (the live book may not reach back).
    if (builtThrough != null && sale.closingDate <= builtThrough) return null;
    const o = live ? live.bidAt(sale.tokenId, sale.closingDate, sale.seller) : null;
    return o ? { price: o.price, scope: o.scope || 'item', maker: o.maker } : null;
  };
}

module.exports = { loadSaleBids, createLiveBidHistory, createSaleBidLookup, MAX_GAP_S };
