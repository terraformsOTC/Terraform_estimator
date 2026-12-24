// Repo rules, checked instead of written down as prose for agents to read.
// Each test names the rule and why it exists; a failure says what to fix.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tracked = (...paths) => {
  try { return execFileSync('git', ['ls-files', '--', ...paths], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean); }
  catch { return null; } // not a git checkout (e.g. an exported tree): nothing to check
};

// The repo is public. /otc (/bundles until 2026-12-24) is a private sale page:
// when a deal is open it ships only the sealed payload (AES-GCM under a
// password-derived key); the plaintext and the password stay in ~/ops/sale-pack.
// With no deal open (since 2026-12-24) it ships only a notice, and no sealed files.
test('otc page: only the sealed payload is committed, never the plaintext', (t) => {
  const files = tracked('frontend/src/app/otc', 'frontend/public/otc', 'frontend/src/app/bundles', 'frontend/public/bundles');
  if (!files) return t.skip('not a git checkout');
  const allowed = [
    'frontend/public/otc/voice.bin',
    'frontend/src/app/otc/layout.js',
    'frontend/src/app/otc/page.js',
    'frontend/src/app/otc/sealed.json',
  ];
  const extra = files.filter(f => !allowed.includes(f));
  assert.deepEqual(extra, [], 'a new file under /otc (or the old /bundles): if it holds deal data it must go in sealed.json');
  if (files.includes('frontend/src/app/otc/sealed.json')) {
    const sealed = JSON.parse(read('frontend/src/app/otc/sealed.json'));
    assert.deepEqual(Object.keys(sealed).sort(), ['ct', 'iterations', 'iv', 'kdf', 'salt', 'v']);
    assert.match(sealed.ct, /^[A-Za-z0-9+/=_-]{200,}$/, 'sealed.json ct must be ciphertext');
  }
  // Field names only the plaintext sale pack uses (~/ops/sale-pack/bundles.json).
  let leaks = '';
  try {
    leaks = execFileSync('git', ['grep', '-l', '-e', '"heroNote"', '-e', '"pinnedPrices"', '--', '.', ':!backend/test/repo-rules.test.js'], { cwd: ROOT, encoding: 'utf8' });
  } catch (e) {
    if (e.status !== 1) throw e; // 1 = no match
  }
  assert.deepEqual(leaks.split('\n').filter(Boolean), [], 'plaintext sale-pack fields committed');
});

// A parcel's tokenURI changes when it is dreamt, terraformed or its antenna is
// switched, so no parcel image or data may be cached as immutable. Only the 94
// unminted fonts are truly static.
test('cache headers: immutable only on the static unminted fonts', () => {
  const allowed = new Set(['/unminted/font/:idx']);
  const src = read('backend/src/server.js').split('\n');
  let route = null;
  const offenders = [];
  src.forEach((line, i) => {
    const r = line.match(/app\.(?:get|use|post)\(\s*'([^']+)'/);
    if (r) route = r[1];
    // any string holding 'immutable', header constants included, outside the allowed route
    if (!/^\s*\/\//.test(line) && /['"`][^'"`]*\bimmutable\b[^'"`]*['"`]/.test(line) && !allowed.has(route)) offenders.push(`server.js:${i + 1} (${route ?? 'top level'})`);
  });
  const routeFiles = execFileSync('git', ['ls-files', 'frontend/src/app/**/route.js'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const f of routeFiles) {
    read(f).split('\n').forEach((line, i) => {
      if (/['"`][^'"`]*immutable/.test(line) && !/^\s*\/\//.test(line)) offenders.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], 'parcel images change on-chain: use max-age + stale-while-revalidate, not immutable');
});

// /sales counts its filter chips from the API's facets: every attribute the shared
// filter offers must exist in salesHistory's FILTER_ATTRS too.
test('sales filters: every ParcelFilters attribute has a FILTER_ATTRS entry', () => {
  const ui = [...read('frontend/src/components/ParcelFilters.js').matchAll(/^\s*key: '(\w+)'/gm)].map(m => m[1]);
  const block = read('backend/src/salesHistory.js').match(/const FILTER_ATTRS = \{([\s\S]*?)\n\};/)[1];
  const api = [...block.matchAll(/^\s{2}(\w+)\s*:/gm)].map(m => m[1]);
  assert.ok(ui.length >= 6, 'ParcelFilters keys not found: update this check');
  assert.deepEqual(ui.filter(k => !api.includes(k)), []);
});

// The helper's blade and glyph-set formulas mirror the site's (lib/parcelGlyphs.js).
test('blades and glyph sets: backend and frontend agree on all 9911 parcels', () => {
  const src = read('frontend/src/lib/parcelGlyphs.js').replace(/^export\s+/gm, '');
  const fe = new Function(`${src}\nreturn { BLADES, latentBlade, customGlyphs };`)();
  const { bladeOf, glyphSetOf } = require('../src/collectionHelper');
  const constants = require('../src/parcel-constants.json');
  const minted = Object.values(require('../src/minted-traits.json'));
  let checked = 0;
  for (const r of minted) {
    const c = constants[r.tokenId];
    if (!Array.isArray(c)) continue;
    const t = { seed: c[0], biome: r.biome, mode: r.mode };
    const b = bladeOf(t);
    assert.equal(fe.latentBlade(t.mode, t.biome, t.seed), b == null ? null : fe.BLADES[b], `#${r.tokenId} blade`);
    const g = glyphSetOf(t);
    const cg = fe.customGlyphs(t.mode, t.seed);
    assert.equal(cg?.kind === 'origin' ? cg.set : null, g, `#${r.tokenId} glyph set`);
    checked++;
  }
  assert.ok(checked > 9800);
});

// Server-rendered pages format with a fixed locale so the server HTML and the
// browser's first render agree; a local time needs suppressHydrationWarning.
test('server-rendered pages: no locale-dependent formatting outside suppressHydrationWarning', () => {
  const files = ['stats/StatsPage', 'sales/SalesPage', 'listings/ListingsPage', 'collectors/CollectorsPage']
    .map(p => `frontend/src/app/${p}.js`)
    .concat(['ListingsView', 'SalesView', 'ParcelFilters', 'Header', 'shared'].map(c => `frontend/src/components/${c}.js`));
  const offenders = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      if (/\.toLocale(?:String|DateString|TimeString)\(\s*\)|new Intl\.\w+Format\(\s*\)/.test(line) && !/suppressHydrationWarning/.test(line)) offenders.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, [], "pass 'en-US', or render it inside an element with suppressHydrationWarning");
});
