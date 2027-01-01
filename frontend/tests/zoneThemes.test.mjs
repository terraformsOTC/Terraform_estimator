import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const zoneThemesMod = await import(path.join(ROOT, 'src/lib/zoneThemes.js'));
const zoneThemesJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/zoneThemes.json'), 'utf8'));
const { default: zoneThemesDataJs } = await import(path.join(ROOT, 'src/data/zoneThemesData.js'));

function relativeLuminance(hex) {
  const h = hex.replace(/^#/, '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(h.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('zone themes default to Standard (chess icons) and 10 on-chain zones use only contract hexes', () => {
  assert.deepEqual(zoneThemesDataJs, zoneThemesJson);
  assert.equal(zoneThemesJson.source.terraformsZones, '0x1baa1a790de69893b48932a151ef9bdb914bfbae');
  assert.equal(zoneThemesMod.DEFAULT_ZONE_THEME, 'standard');
  assert.equal(zoneThemesMod.ZONE_THEME_QUERY_PARAM, 'theme');
  assert.equal(zoneThemesMod.ZONE_THEME_LIST.length, 11);
  assert.ok(zoneThemesMod.ZONE_THEMES.standard?.chessIcon);
  assert.equal(zoneThemesMod.ZONE_THEMES.standard?.swatch, null);

  const onChainThemes = zoneThemesMod.ZONE_THEME_LIST.filter((t) => !t.isStandard);
  assert.equal(onChainThemes.length, 10);
  for (const theme of onChainThemes) {
    const allowed = new Set(theme.rawColors.map((c) => c.toLowerCase()));
    for (const [k, hex] of Object.entries(theme.vars)) {
      assert.match(hex, /^#[0-9a-f]{6}$/, `${theme.id}.${k}: expected hex, got ${hex}`);
      assert.ok(allowed.has(hex.toLowerCase()), `${theme.id}.${k} (${hex}) not in on-chain palette`);
    }
    assert.ok(contrastRatio(theme.vars['--text-primary'], theme.vars['--bg-primary']) >= 7.0);
    assert.ok(contrastRatio(theme.vars['--text-disabled'], theme.vars['--bg-primary']) >= 4.0);
    assert.ok(contrastRatio(theme.vars['--btn-active-fg'], theme.vars['--btn-active-bg']) >= 7.0);
  }
  assert.match(zoneThemesMod.ZONE_THEME_INIT_SCRIPT, /searchParams/);
});

test('production CSP does not allow unsafe-eval', async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const configPath = path.join(ROOT, 'next.config.js');
  delete require.cache[require.resolve(configPath)];
  try {
    const nextConfig = require(configPath);
    const rules = await nextConfig.headers();
    const siteRule = rules.find((r) => r.source === '/((?!img/).*)');
    const csp = siteRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value || '';
    assert.ok(csp.length > 0);
    assert.doesNotMatch(csp, /unsafe-eval/);
  } finally {
    process.env.NODE_ENV = prev;
    delete require.cache[require.resolve(configPath)];
  }
});
