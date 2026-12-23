import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parcelHighlightTier, parcelTierRank } from '../src/lib/walletTier.mjs';

test('Godmode, X-Seed, Y-Seed, Lith0 and Plague are never classed as Floor (2026-12-23)', () => {
  // Exact shape pricingModel.js returns for isSpecial parcels: no zoneCategory or biomeCategory.
  const godmode = {
    traits: { zone: 'Alto', biome: 69, level: 17, mode: 'Origin Terraform', specialType: 'X-Seed', isGodmode: true },
    pricing: { isSpecial: true, specialType: 'X-Seed', estimatedValue: 12.98 },
  };
  const ySeed = {
    traits: { zone: 'Jadeite', biome: 14, level: 7, mode: 'Terrain', specialType: 'Y-Seed', isGodmode: false },
    pricing: { isSpecial: true, specialType: 'Y-Seed', estimatedValue: 3.98 },
  };
  const lith0 = {
    traits: { zone: 'Holo', biome: 0, level: 10, mode: 'Terrain', specialType: 'Lith0' },
    pricing: { isSpecial: true, specialType: 'Lith0' },
  };
  const plague = {
    traits: { zone: 'Holo', biome: 38, level: 14, mode: 'Terrain', specialType: 'Plague' },
    pricing: { isSpecial: true, specialType: 'Plague' },
  };

  for (const p of [godmode, ySeed, lith0, plague]) {
    assert.equal(parcelHighlightTier(p), null);
    assert.ok(parcelTierRank(p) < 0, 'override specials sort above Mythical (rank 0)');
  }
  assert.ok(parcelTierRank(godmode) < parcelTierRank(plague));
  assert.ok(parcelTierRank(plague) < parcelTierRank(lith0));
  assert.ok(parcelTierRank(lith0) < parcelTierRank(ySeed));
});

test('Origin mints and Spine on Floor zone/biome are not classed as Floor, while plain Floor parcels are', () => {
  const originFloor = {
    traits: { zone: 'Holo', biome: 46, level: 10, mode: 'Origin Daydream', specialType: null },
    pricing: { zoneCategory: 'Floor', biomeCategory: 'Floor' },
  };
  const originRare = {
    traits: { zone: 'Avidana', biome: 46, level: 15, mode: 'Origin Daydream', specialType: null },
    pricing: { zoneCategory: 'Rare', biomeCategory: 'Floor' },
  };
  const spineFloor = {
    traits: { zone: 'Holo', biome: 46, level: 10, mode: 'Terrain', specialType: 'Spine' },
    pricing: { zoneCategory: 'Floor', biomeCategory: 'Floor' },
  };
  const plainFloor = {
    traits: { zone: 'Mirage', biome: 51, level: 14, mode: 'Terrain', specialType: null },
    pricing: { zoneCategory: 'Floor', biomeCategory: 'Floor' },
  };
  const penthouse = {
    traits: { zone: 'Alto', biome: 46, level: 20, mode: 'Terrain', specialType: null },
    pricing: { zoneCategory: 'Floor', biomeCategory: 'Floor' },
  };

  assert.equal(parcelHighlightTier(originFloor), null);
  assert.equal(parcelHighlightTier(originRare), 'Rare');
  assert.equal(parcelHighlightTier(spineFloor), null);
  assert.equal(parcelHighlightTier(plainFloor), 'Floor');
  assert.equal(parcelHighlightTier(penthouse), 'Mythical');

  assert.ok(parcelTierRank(originFloor) < parcelTierRank(plainFloor));
  assert.ok(parcelTierRank(penthouse) < parcelTierRank(originFloor));
  assert.equal(parcelTierRank(plainFloor), 4);
});
