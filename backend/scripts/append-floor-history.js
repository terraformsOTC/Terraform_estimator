// append-floor-history.js — Append current Terraforms floor price (Alchemy NFT API)
// to backend/src/floor-history.json. Invoked by .githooks/pre-push so every push
// to main carries a fresh floor sample. Render redeploys on push, so the deployed
// API always reads the latest history at boot.
//
// Usage:
//   node --env-file=backend/.env backend/scripts/append-floor-history.js
//
// Exits 0 on success, 1 on hard failure. Soft failures (Alchemy unreachable,
// quota exceeded) log a warning and exit 0 so a failed network call doesn't
// block the user's push.

const fs = require('fs');
const path = require('path');
const { bestCollectionOffer } = require('../src/parcelOffers');

const CONTRACT = '0x4E1f41613c9084FdB9E34E11fAE9412427480e56';
const HISTORY_PATH = path.join(__dirname, '..', 'src', 'floor-history.json');
// Shared with ops/daily-refit.sh so the hourly floor-sample launchd job never
// races with daily-refit's checkout/merge of floor-history.json.
const LOCK_DIR = '/tmp/terraforms-floor-history.lock';

// Skip a write if the most recent entry is younger than this. Time-only
// dedupe — Alchemy returns slightly different floor values across calls
// (e.g. 0.31212 vs 0.3121025), so an exact-equality check on floor never
// triggered when the hook fired twice in quick succession from re-pushes.
const MIN_GAP_SECONDS = 60;

async function acquireLock(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.mkdirSync(LOCK_DIR);
      fs.writeFileSync(path.join(LOCK_DIR, 'pid'), String(process.pid));
      return () => { try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {} };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const pid = Number(fs.readFileSync(path.join(LOCK_DIR, 'pid'), 'utf8').trim());
        if (pid > 0) {
          try { process.kill(pid, 0); } catch (e) {
            if (e.code === 'ESRCH') { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); continue; }
          }
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error('Timed out waiting for floor-history lock');
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

// The best collection-wide WETH bid: what a holder could sell into right now,
// without waiting for a buyer.
//
// Recorded alongside the floor because the pricing model currently has no bid-side
// anchor with any history. Soft: a missing bid records as null rather than
// dropping the floor sample.
async function fetchTopCollectionBid() {
  const key = process.env.OPENSEA_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch('https://api.opensea.io/api/v2/offers/collection/terraforms', {
      headers: { 'X-API-KEY': key, accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`OpenSea offers HTTP ${res.status}`);
    const { offers = [] } = await res.json();
    return bestCollectionOffer(offers, null, Math.floor(Date.now() / 1000));
  } catch (err) {
    console.warn(`[floor-history] Top bid lookup failed: ${err.message} — recording floor only.`);
    return null;
  }
}

async function fetchFloorPrice() {
  const alchemyKey = process.env.ALCHEMY_API_KEY;
  const openseaKey = process.env.OPENSEA_API_KEY;
  const errors = [];

  if (alchemyKey) {
    try {
      const res = await fetch(
        `https://eth-mainnet.g.alchemy.com/nft/v3/${alchemyKey}/getFloorPrice?contractAddress=${CONTRACT}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!res.ok) throw new Error(`Alchemy HTTP ${res.status}`);
      const data = await res.json();
      // OpenSea's floor only — never LooksRare (stale 1 ETH listings poisoned the 0.2 floor on 2026-11-12).
      const floor = data?.openSea?.floorPrice;
      if (typeof floor === 'number' && floor > 0) return floor;
      throw new Error('Alchemy returned no OpenSea floorPrice');
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (openseaKey) {
    try {
      const res = await fetch('https://api.opensea.io/api/v2/collections/terraforms/stats', {
        headers: { 'X-API-KEY': openseaKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`OpenSea stats HTTP ${res.status}`);
      const data = await res.json();
      const floor = data?.total?.floor_price;
      if (typeof floor === 'number' && floor > 0) return floor;
      throw new Error('OpenSea stats returned no floor_price');
    } catch (err) {
      errors.push(err.message);
    }
  }

  throw new Error(errors.length ? errors.join('; ') : 'neither ALCHEMY_API_KEY nor OPENSEA_API_KEY set');
}

async function main() {
  let floor;
  try {
    floor = await fetchFloorPrice();
  } catch (err) {
    console.warn(`[floor-history] Floor fetch failed: ${err.message} — skipping append.`);
    return;
  }

  // `bid` is additive: every existing sample lacks it, and readers must treat a
  // missing value as unknown rather than zero.
  const bid = await fetchTopCollectionBid();

  const release = await acquireLock();
  try {
    let history = [];
    try {
      history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
      if (!Array.isArray(history)) throw new Error('floor-history.json is not an array');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`[floor-history] Failed to read existing history: ${err.message}`);
        process.exit(1);
      }
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const last = history[history.length - 1];
    if (last && nowSeconds - last.ts < MIN_GAP_SECONDS) {
      console.log(`[floor-history] Skipping (last sample ${nowSeconds - last.ts}s ago, current floor ${floor}).`);
      return;
    }

    history.push(bid != null ? { ts: nowSeconds, floor, bid } : { ts: nowSeconds, floor });
    const tmp = `${HISTORY_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(history, null, 0).replace(/},{/g, '},\n{') + '\n');
    fs.renameSync(tmp, HISTORY_PATH);
    console.log(`[floor-history] Appended floor ${floor} ETH at ${new Date(nowSeconds * 1000).toISOString()} (${history.length} total).`);
  } finally {
    release();
  }
}

main().catch(err => {
  console.error('[floor-history] Fatal:', err);
  process.exit(1);
});
