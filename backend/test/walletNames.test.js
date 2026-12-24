// Wallet names: ENS first, OpenSea second, address last; and the pacing, failure and
// handoff rules behind them (walletNames.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWalletNames, cleanOpenSeaName, openSeaNameFetcher, namesHandoffHandler, receiveNames } = require('../src/walletNames');

const quiet = { log() {}, warn() {} };
const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const settle = async (n = 50) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** A walletNames whose clock moves only when it sleeps or the test says so. */
function setup({ ens = {}, openSea = {}, ...opts } = {}) {
  const clock = { t: 1_000_000_000_000 };
  const calls = { ens: [], openSea: [] };
  const answer = (table, kind) => async (a) => {
    calls[kind].push({ a, t: clock.t });
    const v = typeof table === 'function' ? table(a) : table[a] ?? null;
    if (v instanceof Error) throw v;
    return v;
  };
  const w = createWalletNames({
    lookupEns: answer(ens, 'ens'),
    fetchOpenSeaName: answer(openSea, 'openSea'),
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    log: quiet,
    ...opts,
  });
  return { w, clock, calls };
}

test('order: ENS name, then OpenSea username, then nothing', async () => {
  const { w, calls } = setup({
    ens: { [addr(1)]: 'one.eth' },
    openSea: { [addr(1)]: 'OneOnOpenSea', [addr(2)]: 'sampleuser' },
  });
  const all = [addr(1), addr(2), addr(3), null];
  w.names(all);
  await settle();
  assert.deepEqual(w.names(all), {
    [addr(1)]: { ens: 'one.eth', openSea: null },
    [addr(2)]: { ens: null, openSea: 'sampleuser' },
    [addr(3)]: { ens: null, openSea: null },
  });
  assert.deepEqual(calls.openSea.map((c) => c.a), [addr(2), addr(3)], 'OpenSea is not asked about a wallet with an ENS name');
});

test('a shorter OpenSea age limit asks again sooner, showing the old name meanwhile', async () => {
  let name = 'OldName';
  const { w, clock, calls } = setup({ openSea: () => name });
  w.names([addr(7)]);
  await settle();
  name = 'NewName';
  clock.t += 2 * 60 * 60 * 1000;                       // two hours: fresh by the week's rule
  assert.equal(w.names([addr(7)])[addr(7)].openSea, 'OldName');
  await settle();
  assert.equal(calls.openSea.length, 1, 'not asked again within the week');
  assert.equal(w.names([addr(7)], { openSeaTtlMs: 60 * 60 * 1000 })[addr(7)].openSea, 'OldName', 'the old name while it is asked');
  await settle();
  assert.equal(calls.openSea.length, 2);
  assert.equal(w.names([addr(7)])[addr(7)].openSea, 'NewName');
});

test('addresses match whatever their case', async () => {
  const mixed = '0xAbCdEf0000000000000000000000000000000001';
  const { w } = setup({ openSea: { [mixed.toLowerCase()]: 'mixed' } });
  w.names([mixed]);
  await settle();
  assert.equal(w.names([mixed])[mixed.toLowerCase()].openSea, 'mixed');
});

test('a failed ENS lookup neither shows an OpenSea name nor sticks', async () => {
  let down = true;
  const { w, clock, calls } = setup({
    ens: () => (down ? new Error('RPC busy') : 'real.eth'),
    openSea: () => 'NotTheEnsName',
  });
  w.names([addr(1)]);
  await settle();
  assert.deepEqual(w.names([addr(1)])[addr(1)], { ens: null, openSea: null });
  assert.equal(calls.openSea.length, 0);
  await settle();
  assert.equal(calls.ens.length, 1, 'not retried at once');
  down = false;
  clock.t += 11 * 60_000;
  w.names([addr(1)]);
  await settle();
  assert.equal(w.names([addr(1)])[addr(1)].ens, 'real.eth');
});

test('an old name is shown while it is looked up again, and survives a failure', async () => {
  let reply = 'old.eth';
  const { w, clock } = setup({ ens: () => reply });
  await w.resolveEns([addr(1)]);
  clock.t += 7 * 60 * 60_000;
  reply = new Error('timeout');
  assert.equal(w.names([addr(1)])[addr(1)].ens, 'old.eth');
  await settle();
  assert.equal(w.names([addr(1)])[addr(1)].ens, 'old.eth');
  clock.t += 11 * 60_000;
  reply = 'new.eth';
  w.names([addr(1)]);
  await settle();
  assert.equal(w.names([addr(1)])[addr(1)].ens, 'new.eth');
});

test('OpenSea is asked at most burst + perMinute times in any minute', async () => {
  const { w, calls } = setup({ perMinute: 40, burst: 30 });
  await w.fill(Array.from({ length: 200 }, (_, i) => addr(i + 1)));
  await settle(2000);
  assert.equal(calls.openSea.length, 200);
  const times = calls.openSea.map((c) => c.t);
  const busiest = Math.max(...times.map((t) => times.filter((u) => u >= t && u < t + 60_000).length));
  assert.ok(busiest <= 71, `${busiest} in a minute`);
});

test('the wallets on a page go before the background pass', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const { w, calls } = setup({
    burst: 1,
    openSea: () => { if (first) { first = false; return gate; } return null; },
  });
  await w.fill([addr(1), addr(2), addr(3), addr(4)]); // the first request hangs until released
  w.names([addr(9)]);
  await settle();
  release('slow');
  await settle(200);
  assert.deepEqual(calls.openSea.map((c) => c.a), [1, 9, 2, 3, 4].map(addr));
});

test('a 429 pauses the queue and the wallet is asked again', async () => {
  let n = 0;
  const { w, calls } = setup({
    openSea: () => (++n === 1 ? Object.assign(new Error('rate limit'), { retryAfterMs: 60_000 }) : 'later'),
  });
  w.names([addr(1)]);
  await settle(100);
  assert.equal(w.names([addr(1)])[addr(1)].openSea, 'later');
  assert.ok(calls.openSea[1].t - calls.openSea[0].t >= 60_000);
});

test('without an OpenSea key, ENS still works', async () => {
  const { w } = setup({ ens: { [addr(1)]: 'one.eth' }, fetchOpenSeaName: openSeaNameFetcher(undefined) });
  w.names([addr(1), addr(2)]);
  await settle();
  assert.equal(w.names([addr(1)])[addr(1)].ens, 'one.eth');
  assert.equal(w.stats().waiting, 0);
});

test('OpenSea usernames that pass for something verified are dropped', () => {
  assert.equal(cleanOpenSeaName('  sampleuser '), 'sampleuser');
  assert.equal(cleanOpenSeaName('0xSample'), '0xSample');
  assert.equal(cleanOpenSeaName('namedoteth'), 'namedoteth');
  assert.equal(cleanOpenSeaName('someone.eth'), null);
  assert.equal(cleanOpenSeaName('someone.ETH '), null);
  assert.equal(cleanOpenSeaName('someone.e​th'), null);
  assert.equal(cleanOpenSeaName('0x12345678…abcdef0'), null);
  assert.equal(cleanOpenSeaName('abc‮def'), 'abcdef');
  assert.equal(cleanOpenSeaName('x'.repeat(60)).length, 40);
  for (const bad of ['', '   ', '​', null, undefined, 42, {}]) assert.equal(cleanOpenSeaName(bad), null);
});

test('the fetcher: username, no account, rate limit, error', async () => {
  const reply = (status, body, headers = {}) => openSeaNameFetcher('key', async () => new Response(JSON.stringify(body), { status, headers }));
  assert.equal(await reply(200, { username: 'sampleuser' })(addr(1)), 'sampleuser');
  assert.equal(await reply(200, { username: null })(addr(1)), null);
  assert.equal(await reply(404, {})(addr(1)), null);
  await assert.rejects(reply(429, {}, { 'retry-after': '5' })(addr(1)), (e) => e.retryAfterMs === 5000);
  await assert.rejects(reply(500, {})(addr(1)), (e) => /HTTP 500/.test(e.message) && !e.retryAfterMs);
});

test('handoff: names cross over, only with the token, and bad rows are dropped', async () => {
  const { w } = setup({ ens: { [addr(1)]: 'one.eth' }, openSea: { [addr(2)]: 'sampleuser' } });
  w.names([addr(1), addr(2)]);
  await settle();

  const handler = namesHandoffHandler({ walletNames: w, token: 'secret' });
  const fetchImpl = async (url, { headers }) => {
    assert.equal(url.pathname, '/internal/names-handoff');
    let status = 200; let body;
    const res = { status(s) { status = s; return this; }, set() { return this; }, json(b) { body = b; return this; } };
    handler({ get: () => headers.authorization }, res);
    return new Response(JSON.stringify(body), { status });
  };
  const next = setup();
  assert.equal(await receiveNames({ walletNames: next.w, url: 'https://x.test', token: 'wrong', log: quiet, fetchImpl }), 0);
  assert.equal(await receiveNames({ walletNames: next.w, url: 'https://x.test', token: 'secret', log: quiet, fetchImpl }), 2);
  assert.deepEqual(next.w.names([addr(1), addr(2)]), {
    [addr(1)]: { ens: 'one.eth', openSea: null }, [addr(2)]: { ens: null, openSea: 'sampleuser' },
  });
  await next.w.fill([addr(1), addr(2)]);
  await settle();
  assert.equal(next.calls.ens.length + next.calls.openSea.length, 0, 'names that crossed over are not asked for again');

  const t = 1_000_000_000_000;
  const strict = setup();
  assert.equal(strict.w.importNames({ v: 1, rows: [
    ['nope', 'a.eth', t, null, 0], [addr(1), 7, t, null, 0], [addr(2), 'b.eth', t * 2, null, 0], null,
    [addr(3), null, t, 'fake.eth', t],
  ] }), 1);
  assert.equal(strict.w.names([addr(3)])[addr(3)].openSea, null);
  assert.throws(() => strict.w.importNames({ rows: [] }));
});
