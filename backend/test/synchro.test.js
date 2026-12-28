const test = require('node:test');
const assert = require('node:assert/strict');

const { SYNCHRO_IDS, SPECIAL_TOKEN_LOOKUP, ONE_OF_ONE_IDS, snapshotTraits } = require('../src/snapshotTraits');
const { TRAIT_TYPES, matchesTrait } = require('../src/traitTypes');
const synchroList = require('../src/synchro-ids.json');
const minted = require('../src/minted-traits.json');
const unminted = require('../src/unminted-parcels.json');

const mintedById = new Map(minted.map((r) => [Number(r.tokenId), r]));

test('synchro is registered in TRAIT_TYPES and matchesTrait agrees with isSynchro', () => {
  const entry = TRAIT_TYPES.find((t) => t.type === 'synchro');
  assert.deepEqual(entry, { type: 'synchro', label: 'Synchro', group: 'visual' });
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(5989)), 'synchro'), true);
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(3951)), 'synchro'), true);
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(343)), 'synchro'), true);
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(658)), 'synchro'), true);
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(4078)), 'synchro'), false);
  assert.equal(matchesTrait(snapshotTraits(mintedById.get(1649)), 'synchro'), false);
  assert.equal(matchesTrait(unminted.find((u) => u.id === 1), 'synchro'), true);
});

test('synchro-ids.json holds 463 sorted, unique minted token IDs', () => {
  assert.equal(synchroList.length, 463);
  assert.equal(SYNCHRO_IDS.size, 463);
  for (let i = 0; i < synchroList.length; i++) {
    assert.ok(Number.isInteger(synchroList[i]) && synchroList[i] >= 1 && synchroList[i] <= 9911);
    if (i > 0) assert.ok(synchroList[i] > synchroList[i - 1], 'IDs must be strictly sorted');
  }
});

test('unminted-parcels.json marks exactly 72 unminted parcels as isSynchro', () => {
  const unmSynchro = unminted.filter((u) => u.isSynchro === true);
  assert.equal(unmSynchro.length, 72);
  assert.equal(unminted.find((u) => u.id === 1).isSynchro, true);
});

test('special-tokens.json no longer holds Synchro and keeps priced special types orthogonal', () => {
  const legacySynchro = Object.entries(SPECIAL_TOKEN_LOOKUP).filter(([, v]) => v === 'Synchro');
  assert.deepEqual(legacySynchro, []);

  // Kept references
  assert.equal(snapshotTraits(mintedById.get(5989)).isSynchro, true);
  assert.equal(snapshotTraits(mintedById.get(343)).isSynchro, true);
  const t3951 = snapshotTraits(mintedById.get(3951));
  assert.equal(t3951.isSynchro, true);
  assert.equal(t3951.specialType, '1of1');
  assert.equal(t3951.isOneOfOne, true);
  assert.ok(ONE_OF_ONE_IDS.has(3951));

  // Excluded parcels
  assert.equal(snapshotTraits(mintedById.get(4078)).isSynchro, false);
  assert.equal(snapshotTraits(mintedById.get(1649)).isSynchro, false); // Intro Forest excluded

  // Priced special types keep their specialType alongside isSynchro
  const expectedSpecials = [
    [658, 'Lith0'],
    [867, 'Spine'],
    [1855, 'Y-Seed'],
    [2321, 'Spine'],
    [3584, 'Y-Seed'],
    [3855, 'X-Seed'],
    [4911, 'Spine'],
    [6468, 'Spine'],
    [8474, 'Spine'],
    [9086, 'Y-Seed'],
    [9138, 'X-Seed'],
  ];
  for (const [id, spec] of expectedSpecials) {
    const t = snapshotTraits(mintedById.get(id));
    assert.equal(t.specialType, spec, `#${id} must keep specialType=${spec}`);
    assert.equal(t.isSynchro, true, `#${id} must carry isSynchro=true`);
  }
});
