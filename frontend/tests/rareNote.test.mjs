// One note for every rare-type estimate (2026-12-18; src/lib/rareNote.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rareNote, rareTitle, rareName, GRAIL_MISS } from '../src/lib/rareNote.mjs';

const NOT_ENOUGH = 'not enough sales data to give a high confidence price estimate.';

test('the model\'s estimates carry no note', () => {
  assert.equal(rareNote(null), null);
  assert.equal(rareNote({ tier: 'tier1', off: 1, on: 1.18 }), null);
  assert.equal(rareNote({ tier: 'tier1', off: 5, on: 5, offerFloor: 5, modelOff: 1 }), null, 'an offer sets a model parcel\'s figure');
});

test('every rare type gets the same note, with the measured miss', () => {
  for (const group of ['Godmode', 'Plague', 'Lith0', 'Seed', 'Level 1/20']) {
    const n = rareNote({ tier: 'grail', tierReason: group, grail: { group } });
    assert.equal(n.text, `${group === 'Seed' ? 'X/Y-Seed' : group} — ${NOT_ENOUGH}`);
    assert.equal(n.miss, GRAIL_MISS);
  }
});

test('the same when a WETH offer sets the figure', () => {
  const plain = rareNote({ tier: 'grail', off: 4, on: 4.7, grail: { group: 'Seed' } });
  const offer = rareNote({ tier: 'grail', off: 6, on: 6, offerFloor: 6, modelOff: 4, grail: { group: 'Seed' } });
  assert.deepEqual(offer, plain);
});

test('biome-0 Flow keeps its own wording and has no measured miss', () => {
  const n = rareNote({ tier: 'grail', grail: { group: 'Biome 0 Flow' } });
  assert.equal(n.text, 'biome0 sales are few and highly variable, collectors should assess each parcel on a standalone basis');
  assert.equal(n.miss, null);
});

test('the fallback for a type with no usable sale: the note, no miss', () => {
  const n = rareNote({ tier: 'tier2', tierReason: 'Plague', off: 9, on: 9 });
  assert.equal(n.text, `Plague — ${NOT_ENOUGH}`);
  assert.equal(n.miss, null);
});

test('a sales row carries { tier, group }', () => {
  assert.equal(rareNote({ tier: 'grail', group: 'Lith0' }).text, `Lith0 — ${NOT_ENOUGH}`);
  assert.equal(rareNote({ tier: 'grail' }), null, 'no group, no note');
});

test('hover title and names', () => {
  assert.equal(rareTitle(rareNote({ tier: 'grail', grail: { group: 'Godmode' } })), `Godmode — ${NOT_ENOUGH} Average miss: ${GRAIL_MISS}.`);
  assert.equal(rareTitle(null), undefined);
  assert.equal(rareName('Seed'), 'X/Y-Seed');
  assert.equal(rareName('Godmode'), 'Godmode');
});
