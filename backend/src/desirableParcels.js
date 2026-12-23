'use strict';

// Long-term high-bid signal ("Uniquely desirable" tag, 2026-12-23).
//
// Some individual parcels attract standing item offers far above what their
// modelled traits imply, month after month, because of visual composition or
// collector appeal the hedonic formula cannot see. A single day's high bid can
// be noise, a short bidding war or a trait bid; sustained item-level bids over
// a 3-month window identify parcels the market consistently prices standalone.
//
// Recorded nightly by "sales database/record_high_bids.js" into local
// high-bid-history.jsonl and summarised into backend/src/desirable-parcels.json.
// No parcel is tagged until MIN_OBSERVED_DAYS of snapshots have accumulated.

const DEFAULT_RULE = {
  scope: 'item',
  minVsModel: 0.50,      // best funded non-owner item bid >= +50% over raw modelOn
  minObservedDays: 90,   // ~3 months of recorded daily snapshots before any tags apply
  minSpanDays: 90,       // qualifying bids must span at least 90 calendar days
  minCoverage: 0.65,     // present on >= 65% of observed days within the parcel's window
  maxStaleDays: 14,      // latest qualifying bid must be within 14 days of latest snapshot
};

function dayNumber(dateStr) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Evaluate recorded daily snapshots and emit the desirable-parcels.json payload.
 *
 * @param {Array<object>} lines parsed JSONL entries:
 *   - day markers:   { type: 'day', date: 'YYYY-MM-DD', ... }
 *   - parcel bids:   { date: 'YYYY-MM-DD', tokenId, modelOn, bestBid, vsModel, bestMaker, ... }
 * @param {Partial<typeof DEFAULT_RULE>} overrides
 */
function evaluateDesirable(lines, overrides = {}) {
  const rule = { ...DEFAULT_RULE, ...overrides };
  const observedDays = new Set();
  // Map tokenId -> Map<dateStr, record> (dedupes same-day re-runs)
  const byToken = new Map();

  for (const row of lines || []) {
    if (!row || typeof row.date !== 'string' || dayNumber(row.date) == null) continue;
    observedDays.add(row.date);
    if (row.type === 'day' || row.tokenId == null) continue;
    const tid = Number(row.tokenId);
    if (!Number.isInteger(tid) || tid < 1) continue;
    let map = byToken.get(tid);
    if (!map) { map = new Map(); byToken.set(tid, map); }
    map.set(row.date, row);
  }

  const dates = [...observedDays].sort();
  const daysRecorded = dates.length;
  const recordingSince = dates[0] || null;
  const latestDate = dates[dates.length - 1] || null;
  const latestNum = latestDate ? dayNumber(latestDate) : null;
  const ready = daysRecorded >= rule.minObservedDays;

  const parcels = {};
  if (ready && latestNum != null) {
    // Index observed date numbers for accurate coverage calculation even if a day was missed
    const obsNums = dates.map(dayNumber);
    for (const [tid, dateMap] of byToken.entries()) {
      const qual = [...dateMap.values()]
        .filter((r) => typeof r.vsModel === 'number' && r.vsModel >= rule.minVsModel)
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      if (!qual.length) continue;

      const first = qual[0];
      const last = qual[qual.length - 1];
      const firstNum = dayNumber(first.date);
      const lastNum = dayNumber(last.date);
      const spanDays = lastNum - firstNum + 1;
      const staleDays = latestNum - lastNum;
      if (spanDays < rule.minSpanDays) continue;
      if (staleDays > rule.maxStaleDays) continue;

      // Denominator: how many observed snapshot days fell between firstSeen and latestDate
      let observedInWindow = 0;
      for (const n of obsNums) if (n >= firstNum && n <= latestNum) observedInWindow++;
      const coverage = observedInWindow > 0 ? qual.length / observedInWindow : 0;
      if (coverage < rule.minCoverage) continue;

      const makers = new Set();
      for (const r of qual) if (r.bestMaker) makers.add(String(r.bestMaker).toLowerCase());
      const medVs = median(qual.map((r) => r.vsModel));
      parcels[String(tid)] = {
        days: qual.length,
        observedInWindow,
        spanDays,
        coverage: Math.round(coverage * 1000) / 1000,
        medianVsModel: Math.round(medVs * 1000) / 1000,
        latestBid: Math.round(last.bestBid * 1000) / 1000,
        distinctMakers: makers.size,
        firstSeen: first.date,
        lastSeen: last.date,
      };
    }
  }

  return {
    rule,
    recordingSince,
    latestDate,
    daysRecorded,
    ready,
    parcels,
  };
}

let CACHED = null;
function loadDesirableParcels() {
  if (CACHED) return CACHED;
  try {
    CACHED = require('./desirable-parcels.json');
  } catch {
    CACHED = { rule: DEFAULT_RULE, recordingSince: null, latestDate: null, daysRecorded: 0, ready: false, parcels: {} };
  }
  return CACHED;
}

function desirableFor(tokenId, data = loadDesirableParcels()) {
  if (!data?.ready || !data.parcels) return null;
  const hit = data.parcels[String(Number(tokenId))];
  if (!hit) return null;
  const pct = Math.round((hit.medianVsModel || 0) * 100);
  return {
    ...hit,
    label: 'Uniquely desirable',
    text: `Sustained item offers well above model (+${pct}% median across ${hit.days} days since ${hit.firstSeen})`,
  };
}

module.exports = {
  DEFAULT_RULE,
  evaluateDesirable,
  loadDesirableParcels,
  desirableFor,
};
