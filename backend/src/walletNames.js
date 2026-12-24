// walletNames.js — what to call a wallet: its primary ENS name, else its OpenSea
// username, else nothing (the page then shows the address).
//
// Why: 29 of the 39 wallets on the first page of /sales had no primary ENS name and
// showed as raw addresses; 28 of those have an OpenSea username (2026-12-16).
//
// ENS is verified (the name resolves back to the address). An OpenSea username is
// free text its owner chose, so cleanOpenSeaName drops any that would pass for an
// ENS name or an address, and the page's tooltip says where the name came from.
// OpenSea is asked only once ENS has answered "no name", so a failed ENS lookup can
// never put an OpenSea name where an ENS name belongs.
//
// OpenSea has no batch endpoint: one request per wallet, 120 a minute on our key
// (x-ratelimit-limit, 2026-12-16), shared with listings, sales and offers. So the
// names come from one paced queue, the wallets somebody is looking at first, and a
// background pass (fill) covers every wallet in the sales history, newest first:
// about 8,300 wallets once. After that names pass from instance to instance on each
// deploy (namesHandoffHandler / receiveNames) and only old ones are asked for again.
// They live in memory only, never in the repo.

const { tokenMatches } = require('./parcelHandoff');

const ENS_TTL_MS = 6 * 60 * 60 * 1000;
const OPENSEA_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FILL_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // the background pass re-asks after a week
const RETRY_MS = 10 * 60 * 1000;              // after a failed lookup
const ENS_CONCURRENCY = 6;
const FILL_CONCURRENCY = 2;                   // of the server's 8 RPC slots
const PENDING_MAX = 300;                      // lookups queued by page views
const CACHE_MAX = 20_000;
const NAME_MAX = 40;
const ADDRESS = /^0x[0-9a-f]{40}$/;

/** An OpenSea username fit to show beside verified names, or null. */
function cleanOpenSeaName(raw) {
  if (typeof raw !== 'string') return null;
  // Control, zero-width and text-direction characters can disguise a name.
  const name = raw.normalize('NFC').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  if (/\.eth\W*$/i.test(name)) return null;       // reads as an ENS name nobody verified
  if (/^0x[0-9a-f]{6,}/i.test(name)) return null; // reads as an address
  const chars = [...name];
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : name;
}

/** address -> { name: string|null, ts } with an age limit and a size limit. */
class NameCache {
  constructor(ttlMs, now) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = new Map();
  }

  get(addr) { return this.map.get(addr); }

  isFresh(addr, ttlMs = this.ttlMs) {
    const hit = this.map.get(addr);
    return !!hit && this.now() - hit.ts < ttlMs;
  }

  set(addr, name, ts = this.now()) {
    this.map.delete(addr); // re-insert, so the oldest entries stay first
    this.map.set(addr, { name, ts });
    if (this.map.size > CACHE_MAX) {
      for (const k of this.map.keys()) {
        this.map.delete(k);
        if (this.map.size <= CACHE_MAX * 0.9) break;
      }
    }
  }
}

/**
 * @param lookupEns        async (address) -> name | null; throws when it couldn't tell
 * @param fetchOpenSeaName async (address) -> raw username | null; throws otherwise, with
 *                         err.retryAfterMs when OpenSea says to slow down. Omit without a key.
 */
function createWalletNames({
  lookupEns, fetchOpenSeaName = null, perMinute = 40, burst = 30,
  fillPauseMs = 250, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()), log = console,
}) {
  const ens = new NameCache(ENS_TTL_MS, now);
  const openSea = new NameCache(OPENSEA_TTL_MS, now);
  const failedAt = new Map();    // `${kind}:${address}` -> when a lookup last failed

  const recentlyFailed = (kind, addr) => now() - (failedAt.get(`${kind}:${addr}`) ?? -Infinity) < RETRY_MS;
  function noteFailure(kind, addr) {
    if (failedAt.size > CACHE_MAX) failedAt.clear();
    failedAt.set(`${kind}:${addr}`, now());
  }
  const unique = (addresses) => [...new Set((addresses || []).filter(Boolean).map((a) => a.toLowerCase()))];

  // ── ENS ────────────────────────────────────────────────────────────────────
  async function lookUpEns(addrs, concurrency) {
    for (let i = 0; i < addrs.length; i += concurrency) {
      const batch = addrs.slice(i, i + concurrency);
      const settled = await Promise.allSettled(batch.map((a) => lookupEns(a)));
      settled.forEach((r, j) => {
        // A failed lookup says nothing about the name: keep what is held.
        if (r.status === 'fulfilled') ens.set(batch[j], r.value || null);
        else noteFailure('ens', batch[j]);
      });
    }
  }

  /** { lowercased address: ENS name | null }, waiting for names it doesn't hold. */
  async function resolveEns(addresses) {
    const addrs = unique(addresses);
    await lookUpEns(addrs.filter((a) => !ens.isFresh(a) && !recentlyFailed('ens', a)), ENS_CONCURRENCY);
    return Object.fromEntries(addrs.map((a) => [a, ens.get(a)?.name ?? null]));
  }

  // ── OpenSea queue ──────────────────────────────────────────────────────────
  const viewed = new Set();   // wallets on a page somebody opened
  const backlog = new Set();  // wallets from the background pass
  let tokens = burst;
  let refilledAt = now();
  let pausedUntil = 0;
  let pumping = false;

  function needsOpenSea(addr, ttlMs) {
    return !!fetchOpenSeaName && ens.get(addr)?.name === null
      && !openSea.isFresh(addr, ttlMs) && !recentlyFailed('openSea', addr);
  }

  async function takeTurn() {
    for (;;) {
      const t = now();
      tokens = Math.min(burst, tokens + ((t - refilledAt) / 60_000) * perMinute);
      refilledAt = t;
      if (t < pausedUntil) { await sleep(pausedUntil - t); continue; }
      if (tokens >= 1) { tokens -= 1; return; }
      await sleep(Math.ceil(((1 - tokens) / perMinute) * 60_000));
    }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (viewed.size || backlog.size) {
        await takeTurn();
        const queue = viewed.size ? viewed : backlog;
        const [addr] = queue;
        if (!addr) continue;
        viewed.delete(addr);
        backlog.delete(addr);
        try {
          openSea.set(addr, cleanOpenSeaName(await fetchOpenSeaName(addr)));
        } catch (err) {
          if (err.retryAfterMs) {
            pausedUntil = now() + err.retryAfterMs;
            queue.add(addr);
            log.warn(`[names] OpenSea says slow down: pausing ${Math.round(err.retryAfterMs / 1000)}s`);
          } else {
            noteFailure('openSea', addr);
          }
        }
      }
    } finally {
      pumping = false;
    }
  }

  function wantOpenSea(addrs, queue, ttlMs) {
    for (const a of addrs) {
      if (queue === viewed && viewed.size >= PENDING_MAX) break;
      if (needsOpenSea(a, ttlMs)) queue.add(a);
    }
    pump().catch((err) => log.warn(`[names] queue stopped: ${err.message}`));
  }

  // ── What the pages read ────────────────────────────────────────────────────
  const ensPending = new Set();

  /**
   * { lowercased address: { ens, openSea } } from memory, at once: paging through
   * thousands of sales never waits on lookups. Names not held, or old, are looked up
   * behind the response and appear on the next load; an old name is shown meanwhile.
   * openSeaTtlMs: how old an OpenSea name may be before it is asked for again, for a
   * short list whose owners rename (/collectors, 2026-12-24); the default is a week.
   */
  function names(addresses, { openSeaTtlMs } = {}) {
    const addrs = unique(addresses);
    const ask = [];
    for (const a of addrs) {
      if (ens.isFresh(a) || recentlyFailed('ens', a) || ensPending.has(a)) continue;
      if (ensPending.size >= PENDING_MAX) break;
      ensPending.add(a);
      ask.push(a);
    }
    wantOpenSea(addrs, viewed, openSeaTtlMs);
    if (ask.length) {
      lookUpEns(ask, ENS_CONCURRENCY)
        .then(() => wantOpenSea(ask, viewed, openSeaTtlMs))
        .catch((err) => log.warn(`[names] ENS lookups failed: ${err.message}`))
        .finally(() => { for (const a of ask) ensPending.delete(a); });
    }
    return Object.fromEntries(addrs.map((a) => {
      const ensName = ens.get(a)?.name ?? null;
      return [a, { ens: ensName, openSea: ensName ? null : openSea.get(a)?.name ?? null }];
    }));
  }

  /** Background pass over every address given, in order. Gentle: 2 lookups at a time. */
  async function fill(addresses) {
    const addrs = unique(addresses);
    let asked = 0;
    for (let i = 0; i < addrs.length; i += FILL_CONCURRENCY) {
      const batch = addrs.slice(i, i + FILL_CONCURRENCY);
      const misses = batch.filter((a) => !ens.isFresh(a, FILL_TTL_MS) && !recentlyFailed('ens', a));
      if (misses.length) {
        await lookUpEns(misses, FILL_CONCURRENCY);
        asked += misses.length;
        await sleep(fillPauseMs);
      }
      wantOpenSea(batch, backlog, FILL_TTL_MS);
    }
    log.log(`[names] ENS pass done: ${asked} of ${addrs.length} wallets looked up, ${backlog.size} waiting for OpenSea`);
  }

  // ── Handoff between instances ──────────────────────────────────────────────
  function exportNames() {
    return {
      v: 1,
      rows: [...ens.map].map(([a, e]) => {
        const o = openSea.get(a);
        return [a, e.name, e.ts, o?.name ?? null, o?.ts ?? 0];
      }),
    };
  }

  /** Takes another instance's names, checking each row; returns how many it kept. */
  function importNames(data) {
    if (data?.v !== 1 || !Array.isArray(data.rows)) throw new Error('not a names handoff');
    const okName = (n) => n === null || (typeof n === 'string' && n.length > 0 && n.length <= 255);
    const okTs = (t) => Number.isFinite(t) && t >= 0 && t <= now() + 60_000;
    let kept = 0;
    for (const row of data.rows.slice(0, CACHE_MAX)) {
      if (!Array.isArray(row)) continue;
      const [a, ensName, ensTs, osName, osTs] = row;
      if (!ADDRESS.test(a) || !okName(ensName) || !okTs(ensTs) || !okName(osName) || !okTs(osTs)) continue;
      if (!ens.get(a)) { ens.set(a, ensName, ensTs); kept++; }
      if (osTs > 0 && !openSea.get(a)) openSea.set(a, cleanOpenSeaName(osName), osTs);
    }
    return kept;
  }

  function stats() {
    const named = (c) => { let n = 0; for (const e of c.map.values()) if (e.name) n++; return n; };
    return {
      wallets: ens.map.size, ens: named(ens), openSea: named(openSea),
      waiting: viewed.size + backlog.size, paused: now() < pausedUntil,
    };
  }

  return { resolveEns, names, fill, exportNames, importNames, stats };
}

/** One wallet's OpenSea username, for createWalletNames. */
function openSeaNameFetcher(apiKey, fetchImpl = fetch) {
  if (!apiKey) return null;
  return async (address) => {
    const res = await fetchImpl(`https://api.opensea.io/api/v2/accounts/${address}`, {
      headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null; // no OpenSea account
    if (res.status === 429) {
      const after = Number(res.headers.get('retry-after'));
      throw Object.assign(new Error('OpenSea rate limit'), { retryAfterMs: Math.min(Math.max(after || 60, 1), 600) * 1000 });
    }
    if (!res.ok) throw new Error(`OpenSea HTTP ${res.status}`);
    return (await res.json())?.username ?? null;
  };
}

/** Serves the names to the instance taking over; same bearer token as the parcel store. */
function namesHandoffHandler({ walletNames, token }) {
  return (req, res) => {
    if (!tokenMatches(req.get('authorization'), token)) return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'no-store').json(walletNames.exportNames());
  };
}

/** Before listening: take the names from the instance being replaced. Never throws. */
async function receiveNames({ walletNames, url, token, timeoutMs = 10_000, log = console, fetchImpl = fetch }) {
  if (!url || !token) return 0;
  try {
    const res = await fetchImpl(new URL('/internal/names-handoff', url), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (res.status !== 200) throw new Error(`peer answered ${res.status}`);
    const kept = walletNames.importNames(await res.json());
    log.log(`[names] took ${kept} wallet names from the previous instance`);
    return kept;
  } catch (err) {
    log.warn(`[names] no handoff (${err.message}): names fill in from ENS and OpenSea`);
    return 0;
  }
}

module.exports = { createWalletNames, cleanOpenSeaName, openSeaNameFetcher, namesHandoffHandler, receiveNames };
