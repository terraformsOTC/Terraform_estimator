const test = require('node:test');
const assert = require('node:assert/strict');

const {
  deriveAnimationParams,
  parseUnmintedCoords,
  buildUnmintedSvg,
  buildUnmintedHtml,
} = require('../src/unmintedRenderer');
const animData = require('../src/unminted-animation.json');
const fonts = require('../src/unminted-fonts.json');

const byCoords = new Map(animData.map((a) => [`${a.level}-${a.x}-${a.y}`, a]));

test('all 1,193 unminted animation records match on-chain animationParameters(movingId, 10196)', () => {
  assert.equal(animData.length, 1193);
  let steps = 0;
  let linear = 0;
  let plagues = 0;

  for (const entry of animData) {
    const derived = deriveAnimationParams(entry.movingId);
    assert.deepEqual(
      entry.animClasses,
      derived.animClasses,
      `animClasses mismatch for ${entry.level}-${entry.x}-${entry.y}`,
    );
    assert.equal(
      entry.easing,
      derived.easing,
      `easing mismatch for ${entry.level}-${entry.x}-${entry.y}`,
    );
    if (derived.easing === 'steps(1)') steps += 1;
    else linear += 1;

    if (derived.isPlague) {
      plagues += 1;
      assert.equal(entry.isPlague, true);
      assert.deepEqual(entry.altColors, derived.altColors);
      assert.equal(entry.bgDuration, derived.bgDuration);
      assert.equal(entry.bgDelay, derived.bgDelay);
    }
  }

  assert.equal(steps, 299);
  assert.equal(linear, 894);
  assert.equal(plagues, 2);
});

test('parseUnmintedCoords accepts canonical slugs and human-readable coordinate formats', () => {
  assert.deepEqual(parseUnmintedCoords('1-0-3'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('1/0/3'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('Level 1 at {0, 3}'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('Level 13 {36,44}'), { level: 13, x: 36, y: 44, slug: '13-36-44', key: '13/36/44' });
  assert.deepEqual(parseUnmintedCoords('L1/X0/Y3'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });

  // Out of bounds for Level 1 (4x4 grid: 0..3) and invalid inputs
  assert.equal(parseUnmintedCoords('1-4-0'), null);
  assert.equal(parseUnmintedCoords('0-0-0'), null);
  assert.equal(parseUnmintedCoords('21-0-0'), null);
  assert.equal(parseUnmintedCoords('9912'), null);
  assert.equal(parseUnmintedCoords('not-coords'), null);
});

test('buildUnmintedHtml emits exact on-chain steps(1) for 1-0-3 (Hyper) and 2-2-1 (Pulse stepped)', () => {
  const p103 = byCoords.get('1-0-3');
  const html103 = buildUnmintedHtml(p103, fonts[p103.fontIndex]);
  assert.ok(html103.includes("<meta name='darkreader-lock'>"));
  assert.ok(html103.includes('font-size:24px;font-weight:bold;'));
  assert.ok(html103.includes('.b{animation:x 300ms 0ms steps(1) infinite;}'));
  assert.ok(html103.includes('.c{animation:x 300ms 42ms steps(1) infinite;}'));
  assert.ok(html103.includes('.h{animation:x 300ms 252ms steps(1) infinite;}'));
  assert.ok(!html103.includes('linear alternate both'));
  assert.ok(html103.includes('let MODE=0;let RESOURCE=33178;let DIRECTION=0;const SEED=6664;'));
  assert.equal((html103.match(/<p class='/g) || []).length, 1024);

  const p221 = byCoords.get('2-2-1');
  const html221 = buildUnmintedHtml(p221, fonts[p221.fontIndex]);
  assert.ok(html221.includes('.c{animation:x 800ms 0ms steps(1) infinite;}'));
  assert.ok(!html221.includes('linear alternate both'));
});

test('buildUnmintedHtml emits linear alternate both for Pulse linear (3-0-7) and Flow (1-1-3)', () => {
  const p307 = byCoords.get('3-0-7');
  const html307 = buildUnmintedHtml(p307, fonts[p307.fontIndex]);
  assert.ok(html307.includes('.b{animation:x 800ms 0ms linear alternate both infinite;}'));
  assert.ok(!html307.includes('steps(1)'));

  const p113 = byCoords.get('1-1-3');
  const html113 = buildUnmintedHtml(p113, fonts[p113.fontIndex]);
  assert.ok(html113.includes('.b{animation:x 8000ms 0ms linear alternate both infinite;}'));
});

test('buildUnmintedHtml emits Plague keyframes for unminted Plague parcel 13-36-44', () => {
  const plague = byCoords.get('13-36-44');
  const html = buildUnmintedHtml(plague, fonts[plague.fontIndex]);
  assert.ok(html.includes('.a{animation:x 273ms 0ms steps(1) infinite;}'));
  assert.ok(html.includes('@keyframes x{0%{color:#ffb8ff ;}50%{color:#202020}}'));
  assert.ok(html.includes('@keyframes z{0%{background-color:#ffb8ff ;}50%{background-color:#202020}}'));
});

test('buildUnmintedSvg emits static frame-0 SVG with zero scripts and zero keyframes', () => {
  const p103 = byCoords.get('1-0-3');
  const svg = buildUnmintedSvg(p103, fonts[p103.fontIndex]);
  assert.ok(svg.startsWith("<svg version='2.0'"));
  assert.ok(svg.endsWith('</style></svg>'));
  assert.ok(!svg.includes('<script'));
  assert.ok(!svg.includes('@keyframes'));
  assert.ok(!svg.includes('animation:'));
  assert.ok(svg.includes('font-size:24px;font-weight:bold;'));
  assert.equal((svg.match(/<p class='/g) || []).length, 1024);
});
