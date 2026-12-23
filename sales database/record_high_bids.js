#!/usr/bin/env node
'use strict';

// record_high_bids.js — record daily standing item offers above the raw hedonic
// model valuation so we can identify parcels with long-term (3-month+) high-bid
// demand ("Uniquely desirable" tag, 2026-12-23).
//
// Why this is separate from sale-bids.json / intel.db:
//   - Records live OpenSea item offers verified on-chain (WETH balance + OpenSea
//     conduit allowance via Multicall3, owner self-bids excluded via Alchemy
//     getOwnersForContract) alongside the exact raw model valuation on that day.
//   - Appends compact per-day records (all item offers > modelOn, so thresholds
//     can be adjusted later without restarting the clock) to local
//     "sales database/high-bid-history.jsonl" (untracked).
//   - Summarises qualifying parcels into tracked backend/src/desirable-parcels.json
//     (stays ready: false with parcels: {} until 90 observed days accumulate).
//
// Run nightly by ops/daily-refit.sh (non-fatal).
//   node record_high_bids.js                 # fetch live book, record today, update JSON
//   node record_high_bids.js --recompute     # rebuild desirable-parcels.json from history only
//   node record_high_bids.js --dry-run       # print summary without writing files

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const BACKEND = path.join(REPO, 'backend');
const SRC = path.join(BACKEND, 'src');
const ENV_FILE = path.join(BACKEND, '.env');
const HISTORY_PATH = path.join(__dirname, 'high-bid-history.jsonl');
const OUT_PATH = path.join(SRC, 'desirable-parcels.json');

const dryRun = process.argv.includes('--dry-run');
const recomputeOnly = process.argv.includes('--recompute');

// Load backend/.env if needed without overwriting existing process.env
if (fs.existsSync(ENV_FILE)) {
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
}

const { ethers } = require(path.join(BACKEND, 'node_modules', 'ethers'));
const parcelOffers = require(path.join(SRC, 'parcelOffers'));
const { snapshotTraits } = require(path.join(SRC, 'snapshotTraits'));
const { estimateHedonic, HEDONIC_MODEL_VERSION } = require(path.join(SRC, 'hedonicModel'));
const { evaluateDesirable } = require(path.join(SRC, 'desirableParcels'));

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const TERRAFORMS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const multicallIface = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
]);
const wethIface = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

async function fetchJson(url, opts = {}, retries = 4) {
  for (let i = 0; i < retries; i++) {
    const res = await fetch(url, opts);
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      continue;
    }
    throw new Error(`HTTP ${res.status}`);
  }
  throw new Error('request failed after retries');
}

async function fetchAllOpenSeaOffers(apiKey) {
  const offers = [];
  let next = null;
  for (let page = 0; page < 80; page++) {
    const url = new URL('https://api.opensea.io/api/v2/offers/collection/terraforms/all');
    url.searchParams.set('limit', '100');
    if (next) url.searchParams.set('next', next);
    const body = await fetchJson(url.toString(), {
      headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
    });
    offers.push(...(body.offers || []));
    next = body.next;
    if (!next) return offers;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('offer book exceeded 80 pages');
}

async function fetchMakerFunds(makers, rpcUrl) {
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const funds = new Map();
  const BATCH = 100;
  for (let i = 0; i < makers.length; i += BATCH) {
    const chunk = makers.slice(i, i + BATCH);
    const calls = chunk.flatMap((m) => [
      { target: parcelOffers.WETH, allowFailure: true, callData: wethIface.encodeFunctionData('balanceOf', [m]) },
      { target: parcelOffers.WETH, allowFailure: true, callData: wethIface.encodeFunctionData('allowance', [m, parcelOffers.OPENSEA_CONDUIT]) },
    ]);
    const data = multicallIface.encodeFunctionData('aggregate3', [calls]);
    const raw = await provider.call({ to: MULTICALL3, data });
    const [results] = multicallIface.decodeFunctionResult('aggregate3', raw);
    chunk.forEach((m, k) => {
      const [b, a] = [results[2 * k], results[2 * k + 1]];
      if (!b.success || !a.success) return;
      const weth = Number(wethIface.decodeFunctionResult('balanceOf', b.returnData)[0]) / 1e18;
      const allowance = Number(wethIface.decodeFunctionResult('allowance', a.returnData)[0]) / 1e18;
      funds.set(m, { weth, allowance });
    });
  }
  return funds;
}

async function fetchOwners(alchemyKey) {
  const url = `https://eth-mainnet.g.alchemy.com/nft/v3/${alchemyKey}/getOwnersForContract?contractAddress=${TERRAFORMS}&withTokenBalances=true`;
  const body = await fetchJson(url, { headers: { accept: 'application/json' } });
  const owners = new Map();
  for (const o of body.owners || []) {
    const addr = o.ownerAddress.toLowerCase();
    for (const b of o.tokenBalances || []) {
      const id = Number(b.tokenId);
      if (Number.isInteger(id) && id >= 1 && id <= 9911) owners.set(id, addr);
    }
  }
  return owners;
}

function latestFloor() {
  const hist = JSON.parse(fs.readFileSync(path.join(SRC, 'floor-history.json'), 'utf8'));
  const sorted = hist.filter((e) => typeof e?.ts === 'number' && typeof e?.floor === 'number').sort((a, b) => a.ts - b.ts);
  if (!sorted.length) throw new Error('floor-history.json has no samples');
  return sorted[sorted.length - 1].floor;
}

function readHistory() {
  if (!fs.existsSync(HISTORY_PATH)) return [];
  const rows = [];
  for (const line of fs.readFileSync(HISTORY_PATH, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
  }
  return rows;
}

async function main() {
  const existing = readHistory();
  let allRows = existing;

  if (!recomputeOnly) {
    const apiKey = process.env.OPENSEA_API_KEY;
    const alchemyKey = process.env.ALCHEMY_API_KEY;
    const rpcUrl = process.env.RPC_URL || (alchemyKey ? `https://eth-mainnet.g.alchemy.com/v2/${alchemyKey}` : null);
    if (!apiKey || !alchemyKey || !rpcUrl) {
      console.log('[high-bids] missing OPENSEA_API_KEY or ALCHEMY_API_KEY — skipping live capture');
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const date = new Date(now * 1000).toISOString().slice(0, 10);
    const floor = latestFloor();
    const minted = JSON.parse(fs.readFileSync(path.join(SRC, 'minted-traits.json'), 'utf8'));
    const traitsById = new Map(minted.map((rec) => [Number(rec.tokenId), snapshotTraits(rec)]));

    const [rawOffers, owners] = await Promise.all([
      fetchAllOpenSeaOffers(apiKey),
      fetchOwners(alchemyKey),
    ]);

    const itemOffers = [];
    const makers = new Set();
    for (const raw of rawOffers) {
      const o = parcelOffers.normaliseOffer(raw);
      if (!o || o.scope !== 'item') continue;
      if (o.expires && o.expires <= now) continue;
      itemOffers.push(o);
      makers.add(o.maker);
    }

    const funds = await fetchMakerFunds([...makers], rpcUrl);
    const byToken = new Map();
    let fundedCount = 0;
    for (const o of itemOffers) {
      const f = funds.get(o.maker);
      if (!f || f.weth + 1e-12 < o.price || f.allowance + 1e-12 < o.price) continue;
      const tid = o.tokens[0];
      if (owners.get(tid) === o.maker) continue;
      fundedCount++;
      let list = byToken.get(tid);
      if (!list) { list = []; byToken.set(tid, list); }
      list.push(o);
    }

    const todayRows = [];
    let plus50 = 0;
    for (const [tid, list] of byToken.entries()) {
      const t = traitsById.get(tid);
      if (!t) continue;
      const est = estimateHedonic(t, floor);
      if (!(est?.on > 0)) continue;

      // Best offer per distinct maker on this parcel
      const bestByMaker = new Map();
      for (const o of list) {
        const prev = bestByMaker.get(o.maker);
        if (!prev || o.price > prev.price) bestByMaker.set(o.maker, o);
      }
      const ranked = [...bestByMaker.values()].sort((a, b) => b.price - a.price);
      const best = ranked[0];
      const vsModel = (best.price - est.on) / est.on;
      if (vsModel <= 0) continue;

      const makersAboveModel = ranked.filter((o) => o.price > est.on).length;
      const makersPlus25 = ranked.filter((o) => (o.price - est.on) / est.on >= 0.25).length;
      const makersPlus50 = ranked.filter((o) => (o.price - est.on) / est.on >= 0.50).length;
      if (vsModel >= 0.50) plus50++;

      todayRows.push({
        date,
        ts: now,
        floor: Math.round(floor * 1e5) / 1e5,
        modelVersion: HEDONIC_MODEL_VERSION,
        tokenId: tid,
        modelOff: est.off,
        modelOn: est.on,
        bestBid: Math.round(best.price * 1e5) / 1e5,
        vsModel: Math.round(vsModel * 1e4) / 1e4,
        bestMaker: best.maker,
        makersAboveModel,
        makersPlus25,
        makersPlus50,
      });
    }
    todayRows.sort((a, b) => b.vsModel - a.vsModel);

    const dayMarker = {
      type: 'day',
      date,
      ts: now,
      floor: Math.round(floor * 1e5) / 1e5,
      modelVersion: HEDONIC_MODEL_VERSION,
      fundedItemOffers: fundedCount,
      parcelsAboveModel: todayRows.length,
      parcelsPlus50: plus50,
    };

    // Replace any existing rows for `date` so same-day re-runs are idempotent.
    const prior = existing.filter((r) => r.date !== date);
    allRows = [...prior, dayMarker, ...todayRows];
    console.log(`[high-bids] ${date}: floor=${floor.toFixed(4)}, ${fundedCount} funded item offers, ${todayRows.length} parcels > model (${plus50} >= +50%)`);

    if (!dryRun) {
      fs.writeFileSync(HISTORY_PATH, allRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
  }

  const summary = evaluateDesirable(allRows);
  const out = {
    note: 'Parcels with sustained standing item offers well above raw model valuation (2026-12-23). Stays ready: false until 90 observed days accumulate. See "sales database/record_high_bids.js" and backend/src/desirableParcels.js.',
    ...summary,
  };
  console.log(`[high-bids] history: ${summary.daysRecorded} day(s) recorded since ${summary.recordingSince ?? 'n/a'} | ready=${summary.ready} | tagged=${Object.keys(summary.parcels).length}`);

  if (dryRun) {
    console.log('[high-bids] --dry-run: nothing written');
  } else {
    fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + '\n');
    console.log(`[high-bids] wrote ${path.relative(REPO, OUT_PATH)}`);
  }
}

main().catch((err) => {
  console.error(`[high-bids] FAILED: ${err.message}`);
  process.exit(1);
});
