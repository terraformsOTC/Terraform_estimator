// The parcel store handoff between instances (parcelHandoff.js): round trip, access,
// and a receiver that treats everything it is sent as untrusted.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const express = require('express');
const { ParcelStore, startParcelEventPoller } = require('../src/parcelStore');
const { handoffToken, handoffHandler, receiveHandoff, MAGIC } = require('../src/parcelHandoff');

const quiet = { log() {}, warn() {} };
const TOKEN = handoffToken({ HANDOFF_SECRET: 'test-secret' });

function storeWith(n, { total = 9911, svgBytes = 600 } = {}) {
  const s = new ParcelStore({ fetchTokenURI: async () => { throw new Error('no RPC in tests'); }, totalSupply: total, log: quiet });
  for (let id = 1; id <= n; id++) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${crypto.randomBytes(svgBytes).toString('hex')}</svg>`;
    s.docs.set(id, {
      name: id === 3 ? 'Terraforms #3 — “quoted” ☀' : `Terraforms #${id}`,
      attributes: [{ trait_type: 'Zone', value: `Z${id % 7}` }, { trait_type: 'Level', value: id % 20 + 1 }],
      svgGz: id === 2 ? null : Buffer.from(zlib.gzipSync(svg, { level: 1 })),
      fetchedAt: 1_700_000_000_000 + id,
    });
  }
  s.warmedAt = 1_700_000_999_000;
  return s;
}

function serve(handler) {
  const app = express();
  app.get('/internal/parcel-handoff', handler);
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

function rawServer(onReq) {
  return new Promise((resolve) => {
    const srv = http.createServer(onReq).listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const headerOf = (o) => { const h = Buffer.from(JSON.stringify({ total: 9911, ...o })); return Buffer.concat([MAGIC, u32(h.length), h]); };
const docBytes = (id, meta, svg) => { const m = Buffer.from(JSON.stringify(meta)); return Buffer.concat([u16(id), u32(m.length), m, u32(svg ? svg.length : 0xffffffff), ...(svg ? [svg] : [])]); };
const GZ = zlib.gzipSync('<svg/>');

test('token: derived from HANDOFF_SECRET first, else an API key; none without a secret', () => {
  assert.strictEqual(handoffToken({}), null);
  assert.match(TOKEN, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(handoffToken({ HANDOFF_SECRET: 'other' }), TOKEN);
  assert.strictEqual(handoffToken({ HANDOFF_SECRET: 'test-secret', OPENSEA_API_KEY: 'k' }), TOKEN);
  assert.strictEqual(handoffToken({ OPENSEA_API_KEY: 'k' }), handoffToken({ OPENSEA_API_KEY: 'k', ETHERSCAN_API_KEY: 'e' }));
});

test('round trip: every parcel arrives byte for byte, with the block to resume from', async () => {
  const a = storeWith(500);
  const { srv, url } = await serve(handoffHandler({ store: a, token: TOKEN, asOfBlock: () => 26_578_000, log: quiet }));
  try {
    const b = storeWith(0);
    const r = await receiveHandoff({ store: b, url, token: TOKEN, log: quiet });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.count, 500);
    assert.strictEqual(r.asOfBlock, 26_578_000);
    for (const [id, d] of a.docs) {
      const e = b.docs.get(id);
      assert.strictEqual(e.name, d.name);
      assert.deepStrictEqual(e.attributes, d.attributes);
      assert.strictEqual(e.fetchedAt, d.fetchedAt);
      if (d.svgGz === null) assert.strictEqual(e.svgGz, null);
      else assert.ok(e.svgGz.equals(d.svgGz), `#${id} svg`);
    }
  } finally { srv.close(); }
});

test('the whole collection at real size (~61MB) crosses in seconds', async () => {
  const a = storeWith(9911, { svgBytes: 5600 });
  const { srv, url } = await serve(handoffHandler({ store: a, token: TOKEN, log: quiet }));
  try {
    const b = storeWith(0);
    const r = await receiveHandoff({ store: b, url, token: TOKEN, log: quiet });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(b.docs.size, 9911);
    assert.ok(r.bytes > 55e6, `${r.bytes} bytes`);
    assert.ok(r.ms < 30_000, `${r.ms} ms`);
    console.log(`    full collection: ${(r.bytes / 1048576).toFixed(1)}MB in ${r.ms}ms`);
  } finally { srv.close(); }
});

test('access: wrong token, no token, or a server without a secret all get a plain 404 and nothing', async () => {
  const a = storeWith(20);
  const { srv, url } = await serve(handoffHandler({ store: a, token: TOKEN, log: quiet }));
  const { srv: srv2, url: url2 } = await serve(handoffHandler({ store: a, token: null, log: quiet }));
  try {
    for (const [u, t] of [[url, handoffToken({ HANDOFF_SECRET: 'wrong' })], [url2, TOKEN]]) {
      const b = storeWith(0);
      const r = await receiveHandoff({ store: b, url: u, token: t, log: quiet });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.reason, 'peer answered 404');
      assert.strictEqual(b.docs.size, 0);
    }
    for (const auth of [undefined, '', 'Bearer ', `Bearer ${TOKEN}x`, `bearer ${TOKEN}`, TOKEN]) {
      const res = await fetch(`${url}/internal/parcel-handoff`, auth === undefined ? {} : { headers: { authorization: auth } });
      assert.strictEqual(res.status, 404, `auth ${JSON.stringify(auth)}`);
      assert.doesNotMatch(await res.text(), /TFHANDOFF/);
    }
  } finally { srv.close(); srv2.close(); }
});

test('not configured: no URL or no token means no request at all', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; throw new Error('should not be called'); };
  for (const [url, token] of [[undefined, TOKEN], ['http://x', null]]) {
    const r = await receiveHandoff({ store: storeWith(0), url, token, log: quiet, fetchImpl });
    assert.deepStrictEqual([r.ok, r.reason], [false, 'not configured']);
  }
  assert.strictEqual(called, 0);
});

test('one stream at a time: a second request while one is streaming gets 429', async () => {
  const a = storeWith(9911, { svgBytes: 3000 });
  const { srv, url } = await serve(handoffHandler({ store: a, token: TOKEN, log: quiet }));
  try {
    const first = await fetch(`${url}/internal/parcel-handoff`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(first.status, 200);
    const second = await fetch(`${url}/internal/parcel-handoff`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(second.status, 429);
    await first.arrayBuffer();
    const third = await fetch(`${url}/internal/parcel-handoff`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(third.status, 200);
    await third.arrayBuffer();
  } finally { srv.close(); }
});

test('the receiver keeps what it already holds', async () => {
  const a = storeWith(10);
  const { srv, url } = await serve(handoffHandler({ store: a, token: TOKEN, log: quiet }));
  try {
    const b = storeWith(0);
    const mine = { name: 'mine', attributes: [], svgGz: null, fetchedAt: 1 };
    b.docs.set(5, mine);
    const r = await receiveHandoff({ store: b, url, token: TOKEN, log: quiet });
    assert.strictEqual(r.count, 9);
    assert.strictEqual(b.docs.get(5), mine);
  } finally { srv.close(); }
});

test('a peer that never answers costs at most the header timeout', async () => {
  const { srv, url } = await rawServer(() => { /* never respond */ });
  try {
    const t0 = Date.now();
    const r = await receiveHandoff({ store: storeWith(0), url, token: TOKEN, headersTimeoutMs: 300, log: quiet });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /no answer in time/);
    assert.ok(Date.now() - t0 < 2000);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('a stream that stalls mid-way is cut at the body timeout; what arrived intact is kept', async () => {
  const { srv, url } = await rawServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(Buffer.concat([headerOf({ count: 3 }), docBytes(1, { name: 'a', attributes: [], fetchedAt: 1 }, GZ), docBytes(2, { name: 'b', attributes: [], fetchedAt: 1 }, GZ)]));
  });
  try {
    const b = storeWith(0);
    const r = await receiveHandoff({ store: b, url, token: TOKEN, bodyTimeoutMs: 400, log: quiet });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /too long/);
    assert.deepStrictEqual([...b.docs.keys()], [1, 2]);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('hostile or broken streams are refused before anything bad is held', async () => {
  const meta = { name: 'x', attributes: [], fetchedAt: 1 };
  const cases = [
    ['an HTML error page', Buffer.from('<html>502 Bad Gateway</html>'), /not a handoff stream/],
    ['another collection', headerOf({ total: 10000 }), /collection of 10000/],
    ['a huge header', Buffer.concat([MAGIC, u32(1e9)]), /header too large/],
    ['parcel id past the supply', Buffer.concat([headerOf({}), docBytes(9912, meta, GZ)]), /bad or repeated parcel id 9912/],
    ['a repeated id', Buffer.concat([headerOf({}), docBytes(7, meta, GZ), docBytes(7, meta, GZ)]), /repeated parcel id 7/],
    ['a 4GB meta length', Buffer.concat([headerOf({}), u16(1), u32(0xfffffff0)]), /meta too large/],
    ['meta that is not JSON', Buffer.concat([headerOf({}), u16(1), u32(3), Buffer.from('{{{')]), /JSON|Unexpected|Expected/],
    ['attributes not an array', Buffer.concat([headerOf({}), docBytes(1, { name: 'x', attributes: 'Zone', fetchedAt: 1 }, GZ)]), /bad attributes/],
    ['a name that is an object', Buffer.concat([headerOf({}), docBytes(1, { name: { a: 1 }, attributes: [], fetchedAt: 1 }, GZ)]), /bad name/],
    ['an SVG that is not gzip', Buffer.concat([headerOf({}), docBytes(1, meta, Buffer.from('<svg onload=alert(1)>xxxxxxxxxxxxxxxx'))]), /not gzip/],
    ['a wrong count at the end', Buffer.concat([headerOf({}), docBytes(1, meta, GZ), u16(0), u32(5)]), /5 sent, 1 received/],
    ['a stream cut short', Buffer.concat([headerOf({}), docBytes(1, meta, GZ).subarray(0, 9)]), /bytes short/],
  ];
  for (const [label, body, reason] of cases) {
    const { srv, url } = await rawServer((req, res) => { res.writeHead(200); res.end(body); });
    try {
      const b = storeWith(0);
      const r = await receiveHandoff({ store: b, url, token: TOKEN, log: quiet });
      assert.strictEqual(r.ok, false, label);
      assert.match(r.reason, reason, `${label}: ${r.reason}`);
      for (const d of b.docs.values()) assert.ok(d.svgGz === null || (d.svgGz[0] === 0x1f && d.svgGz[1] === 0x8b), label);
    } finally { srv.close(); }
  }
  // a 3GB SVG length is refused before any read of that size
  const m = Buffer.from(JSON.stringify(meta));
  const { srv, url } = await rawServer((req, res) => { res.writeHead(200); res.end(Buffer.concat([headerOf({}), u16(1), u32(m.length), m, u32(0xc0000000)])); });
  try {
    const r = await receiveHandoff({ store: storeWith(0), url, token: TOKEN, log: quiet });
    assert.match(r.reason, /#1: svg too large/);
  } finally { srv.close(); }
});

test('redirects are refused (the stream must come from the service itself)', async () => {
  const { srv, url } = await rawServer((req, res) => { res.writeHead(302, { location: 'http://example.com/' }); res.end(); });
  try {
    const r = await receiveHandoff({ store: storeWith(0), url, token: TOKEN, log: quiet });
    assert.strictEqual(r.ok, false);
  } finally { srv.close(); }
});

test('event poller resumes after the handed-over block, and reports where it is', async () => {
  const calls = [];
  const provider = { getBlockNumber: async () => 26_578_010, getLogs: async (q) => { calls.push(q); return []; } };
  const p = startParcelEventPoller({ provider, addresses: ['0x0'], startBlock: 26_578_000, intervalMs: 1e9, onLogs: () => {}, log: quiet });
  await new Promise((r) => setTimeout(r, 20));
  p.stop();
  assert.deepStrictEqual(calls.map((q) => [q.fromBlock, q.toBlock]), [[26_578_001, 26_578_010]]);
  assert.strictEqual(p.lastBlock(), 26_578_010);
  // without a start block it begins at the head, as before
  const calls2 = [];
  const p2 = startParcelEventPoller({ provider: { ...provider, getLogs: async (q) => { calls2.push(q); return []; } }, addresses: ['0x0'], intervalMs: 1e9, onLogs: () => {}, log: quiet });
  await new Promise((r) => setTimeout(r, 20));
  p2.stop();
  assert.deepStrictEqual(calls2, []);
  assert.strictEqual(p2.lastBlock(), 26_578_010);
});

test('aborted receiver under backpressure releases the busy lock for subsequent handoffs', async () => {
  const { EventEmitter } = require('events');
  const store = storeWith(20);
  const handler = handoffHandler({ store, token: TOKEN, log: quiet });

  // Fake response that signals backpressure on the second write and then closes.
  const mkRes = () => {
    const res = new EventEmitter();
    res.writableFinished = false;
    res.destroyed = false;
    res.statusCode = 200;
    res.writes = 0;
    res.status = (c) => { res.statusCode = c; return res; };
    res.set = () => res;
    res.json = (b) => { res.body = b; return res; };
    res.write = () => { res.writes++; return res.writes < 2; }; // false on 2nd write -> waits for drain/close
    res.end = () => { res.writableFinished = true; };
    res.destroy = () => { res.destroyed = true; };
    return res;
  };
  const req = { get: (h) => (h.toLowerCase() === 'authorization' ? `Bearer ${TOKEN}` : undefined) };

  const res1 = mkRes();
  const p1 = handler(req, res1);
  // While stalled waiting on drain, emit close (simulating receiver timeout/abort).
  await new Promise((r) => setImmediate(r));
  res1.emit('close');
  await p1;

  // Next handoff must NOT be stuck on HTTP 429.
  const { srv, url } = await serve(handler);
  try {
    const dst = storeWith(0);
    const r = await receiveHandoff({ store: dst, url, token: TOKEN, log: quiet });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.count, 20);
  } finally { srv.close(); }
});
