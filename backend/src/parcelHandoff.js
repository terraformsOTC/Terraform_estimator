// parcelHandoff.js — a new instance takes the parcel store from the one it replaces.
//
// Why: Render restarts the API on every deploy, and the nightly refit deploys daily.
// A fresh process held no parcels, and refilling all 9,911 from publicnode within the
// RPC budget took ~51 minutes (03:21 -> 04:12 UTC, 2026-12-07); meanwhile every parcel
// not yet held cost a live RPC read on /image, /estimate and /wallet.
//
// How: during a deploy Render keeps routing all traffic to the old instance until the
// new one opens its port (or passes its health check; up to 15 minutes), then stops the
// old one 60 s later. So before it listens, the new instance asks the service's own
// public URL for the store: that request can only reach the old, warm instance. The
// docs stream across in a few seconds and the new instance opens its port already
// warm. If nothing answers in time (first deploy of this code, a crash restart, no
// secret), it starts as before and warms from chain.
//
// Wire format v1 (binary, big-endian):
//   "TFHANDOFF1\n" | u32 n | header JSON (n bytes: {count, asOfBlock, warmedAt, createdAt, total})
//   per parcel: u16 id (1..total) | u32 m | meta JSON (m bytes: {name, attributes, fetchedAt})
//               | u32 s (0xFFFFFFFF = no SVG) | s bytes of gzipped SVG
//   end:        u16 0 | u32 count sent
// Everything received is validated (ids, sizes, JSON shapes, gzip magic) before it is held.
//
// Access: the parcel documents are public on-chain data, but 61 MB a request is worth
// protecting, so the endpoint answers only a bearer token both instances derive from the
// same Render secret (HANDOFF_SECRET, else an API key the service already has); anyone
// else gets a plain 404. One stream at a time.

const crypto = require('crypto');

const MAGIC = Buffer.from('TFHANDOFF1\n');
const NO_SVG = 0xffffffff;
const MAX_META = 256 * 1024;
const MAX_SVG = 2 * 1024 * 1024;
const MAX_HEADER = 64 * 1024;

/** The bearer token, or null when the service has no secret to derive it from. */
function handoffToken(env = process.env) {
  const material = env.HANDOFF_SECRET || env.OPENSEA_API_KEY || env.ALCHEMY_API_KEY || env.ETHERSCAN_API_KEY;
  if (!material) return null;
  return crypto.createHmac('sha256', material).update('terraforms-estimator parcel handoff v1').digest('hex');
}

function tokenMatches(header, token) {
  if (!token || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

/**
 * Express handler serving the store. `asOfBlock()` = the last block the event
 * poller has fully applied (the receiver resumes its poller from there).
 */
function handoffHandler({ store, token, asOfBlock = () => null, instance = null, log = console }) {
  let busy = false;
  return async (req, res) => {
    if (!tokenMatches(req.get('authorization'), token)) return res.status(404).json({ error: 'Not found' });
    if (busy) return res.status(429).json({ error: 'A handoff is already streaming' });
    busy = true;
    const started = Date.now();
    let aborted = false;
    res.on('close', () => { if (!res.writableFinished) aborted = true; });
    try {
      const entries = [...store.docs.entries()].filter(([id]) => store.isValidId(id));
      const header = Buffer.from(JSON.stringify({
        count: entries.length, asOfBlock: asOfBlock(), warmedAt: store.warmedAt, createdAt: Date.now(), total: store.totalSupply,
      }));
      res.status(200).set({
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Handoff-Count': String(entries.length),
        ...(instance ? { 'X-Handoff-Instance': instance } : {}),
      });
      const write = (buf) => new Promise((resolve, reject) => {
        if (aborted || res.destroyed) return resolve();
        if (res.write(buf)) return resolve();
        const done = (err) => {
          res.off('drain', onDrain);
          res.off('close', onClose);
          res.off('error', onError);
          if (err) reject(err); else resolve();
        };
        const onDrain = () => done();
        const onClose = () => { aborted = true; done(); };
        const onError = (err) => { aborted = true; done(err); };
        res.once('drain', onDrain);
        res.once('close', onClose);
        res.once('error', onError);
      });
      await write(Buffer.concat([MAGIC, u32(header.length), header]));
      let sent = 0;
      for (const [id, doc] of entries) {
        if (aborted) break;
        const meta = Buffer.from(JSON.stringify({ name: doc.name ?? null, attributes: doc.attributes || [], fetchedAt: doc.fetchedAt ?? null }));
        const svg = doc.svgGz;
        await write(Buffer.concat([u16(id), u32(meta.length), meta, u32(svg ? svg.length : NO_SVG), ...(svg ? [svg] : [])]));
        sent++;
      }
      if (!aborted) res.end(Buffer.concat([u16(0), u32(sent)]));
      log.log(`[handoff] served ${sent} parcels in ${Date.now() - started}ms${aborted ? ' (receiver went away)' : ''}`);
    } catch (err) {
      log.warn(`[handoff] serving failed: ${err.message}`);
      res.destroy(err);
    } finally {
      busy = false;
    }
  };
}

/** Pulls exact byte counts off a web ReadableStream. */
class ByteReader {
  constructor(stream) {
    this.reader = stream.getReader();
    this.chunks = [];
    this.buffered = 0;
    this.total = 0;
  }

  async read(n) {
    while (this.buffered < n) {
      const { done, value } = await this.reader.read();
      if (done) throw new Error(`stream ended ${n - this.buffered} bytes short`);
      const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      this.chunks.push(b);
      this.buffered += b.length;
      this.total += b.length;
    }
    let out;
    if (this.chunks[0].length >= n) {
      out = this.chunks[0].subarray(0, n);
      this.chunks[0] = this.chunks[0].subarray(n);
      if (this.chunks[0].length === 0) this.chunks.shift();
    } else {
      out = Buffer.alloc(n);
      let o = 0;
      while (o < n) {
        const c = this.chunks[0];
        const take = Math.min(c.length, n - o);
        c.copy(out, o, 0, take);
        o += take;
        if (take === c.length) this.chunks.shift();
        else this.chunks[0] = c.subarray(take);
      }
    }
    this.buffered -= n;
    return out;
  }

  cancel() {
    this.reader.cancel().catch(() => {});
  }
}

function parseMeta(buf) {
  const m = JSON.parse(buf.toString('utf8'));
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('meta is not an object');
  if (m.name !== null && typeof m.name !== 'string') throw new Error('bad name');
  if (!Array.isArray(m.attributes)) throw new Error('bad attributes');
  for (const a of m.attributes) if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('bad attribute');
  if (m.fetchedAt !== null && !Number.isFinite(m.fetchedAt)) throw new Error('bad fetchedAt');
  return m;
}

/**
 * Before listening: take the store from the instance being replaced. Never throws.
 * Fills `store.docs` only with parcels it doesn't hold yet. Returns
 * { ok, count, asOfBlock, ms, bytes, reason }.
 */
async function receiveHandoff({ store, url, token, headersTimeoutMs = 10_000, bodyTimeoutMs = 120_000, log = console, fetchImpl = fetch }) {
  const started = Date.now();
  if (!url || !token) return { ok: false, count: 0, reason: 'not configured' };
  const ac = new AbortController();
  let timer = setTimeout(() => ac.abort(new Error('no answer in time')), headersTimeoutMs);
  let reader = null;
  let count = 0;
  try {
    const res = await fetchImpl(new URL('/internal/parcel-handoff', url), {
      headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'identity' },
      signal: ac.signal,
      redirect: 'error',
    });
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new Error('stream took too long')), bodyTimeoutMs);
    if (res.status !== 200 || !res.body) {
      res.body?.cancel().catch(() => {});
      return { ok: false, count: 0, reason: `peer answered ${res.status}`, ms: Date.now() - started };
    }
    reader = new ByteReader(res.body);
    if (!(await reader.read(MAGIC.length)).equals(MAGIC)) throw new Error('not a handoff stream');
    const hlen = (await reader.read(4)).readUInt32BE();
    if (hlen > MAX_HEADER) throw new Error('header too large');
    const header = JSON.parse((await reader.read(hlen)).toString('utf8'));
    if (header.total !== store.totalSupply) throw new Error(`peer holds a collection of ${header.total}, not ${store.totalSupply}`);
    const seen = new Set();
    for (;;) {
      const id = (await reader.read(2)).readUInt16BE();
      if (id === 0) {
        const sent = (await reader.read(4)).readUInt32BE();
        if (sent !== seen.size) throw new Error(`peer says ${sent} sent, ${seen.size} received`);
        break;
      }
      if (!store.isValidId(id) || seen.has(id)) throw new Error(`bad or repeated parcel id ${id}`);
      seen.add(id);
      const mlen = (await reader.read(4)).readUInt32BE();
      if (mlen > MAX_META) throw new Error(`#${id}: meta too large`);
      const meta = parseMeta(await reader.read(mlen));
      const slen = (await reader.read(4)).readUInt32BE();
      let svgGz = null;
      if (slen !== NO_SVG) {
        if (slen > MAX_SVG) throw new Error(`#${id}: svg too large`);
        const raw = await reader.read(slen);
        if (slen < 18 || raw[0] !== 0x1f || raw[1] !== 0x8b) throw new Error(`#${id}: svg is not gzip`);
        svgGz = Buffer.from(raw); // own copy: don't pin the stream's chunks
      }
      if (!store.docs.has(id)) {
        store.docs.set(id, { name: meta.name, attributes: meta.attributes, svgGz, fetchedAt: meta.fetchedAt ?? Date.now() });
        count++;
      }
    }
    const ms = Date.now() - started;
    log.log(`[handoff] took ${count} parcels from the previous instance in ${ms}ms (${(reader.total / 1048576).toFixed(1)}MB, as of block ${header.asOfBlock})`);
    return { ok: true, count, asOfBlock: Number.isInteger(header.asOfBlock) ? header.asOfBlock : null, ms, bytes: reader.total };
  } catch (err) {
    reader?.cancel();
    const reason = ac.signal.aborted ? (ac.signal.reason?.message || 'aborted') : err.message;
    log.warn(`[handoff] none (${reason}); ${count} parcels kept, the rest warm from chain`);
    return { ok: false, count, reason, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { handoffToken, tokenMatches, handoffHandler, receiveHandoff, MAGIC };
