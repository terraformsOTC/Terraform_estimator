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

/** The offer book over time, as this server read it. */
function createLiveBidHistory({ keepS = KEEP_S } = {}) {
  const reads = [];              // unix s of each successful read, ascending
  const byToken = new Map();     // tokenId -> [{ ts, offers: [{ price, maker, expires }] }]
  const sig = (offers) => offers.map((o) => `${o.price}|${o.maker}|${o.expires}`).join(',');

  function record(index, at = Math.floor(Date.now() / 1000)) {
    if (!index?.byToken) return;
    reads.push(at);
    const seen = new Set();
    for (const [id, offers] of index.byToken) {
      seen.add(id);
      const slim = offers.map((o) => ({ price: o.price, maker: String(o.maker).toLowerCase(), expires: o.expires, scope: o.scope }));
      const list = byToken.get(id) || [];
      if (!list.length || sig(list[list.length - 1].offers) !== sig(slim)) list.push({ ts: at, offers: slim });
      byToken.set(id, list);
    }
    for (const [id, list] of byToken) {
      if (!seen.has(id) && list[list.length - 1].offers.length) list.push({ ts: at, offers: [] });
    }
    // Forget what is older than keepS, keeping the entry in force at the cutoff.
    const cutoff = at - keepS;
    while (reads.length > 1 && reads[1] <= cutoff) reads.shift();
    for (const [id, list] of byToken) {
      while (list.length > 1 && list[1].ts <= cutoff) list.shift();
      if (list.length === 1 && !list[0].offers.length && list[0].ts <= cutoff) byToken.delete(id);
    }
  }

  // Best offer on the parcel at `ts`, the seller's own excluded; null when unknown.
  function bidAt(tokenId, ts, seller) {
    let lo = 0, hi = reads.length - 1, found = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (reads[m] <= ts) { found = m; lo = m + 1; } else hi = m - 1; }
    if (found === -1 || ts - reads[found] > MAX_GAP_S) return null;
    const list = byToken.get(Number(tokenId));
    if (!list) return null;
    let entry = null;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].ts <= ts) { entry = list[i]; break; }
    if (!entry) return null;
    const who = seller ? String(seller).toLowerCase() : null;
    let best = null;
    for (const o of entry.offers) {
      if (who && o.maker === who) continue;
      if (o.expires && o.expires <= ts) continue;
      if (!best || o.price > best.price) best = o;
    }
    return best;
  }

  return { record, bidAt, get size() { return byToken.size; }, get since() { return reads[0] ?? null; } };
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
