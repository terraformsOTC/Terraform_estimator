// One note for every rare-type estimate (2026-12-18; src/lib/rareNote.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rareNote, rareTitle } from '../src/lib/rareNote.mjs';

const NOT_ENOUGH = 'not enough sales data to give a high confidence price estimate.';

test('the model\'s estimates carry no note', () => {
  assert.equal(rareNote(null), null);
  assert.equal(rareNote({ tier: 'tier1', off: 1, on: 1.18 }), null);
  assert.equal(rareNote({ tier: 'tier1', off: 5, on: 5, offerFloor: 5, modelOff: 1 }), null, 'an offer sets a model parcel\'s figure');
});

test('every rare type gets the same note, and no miss figure', () => {
  for (const group of ['Godmode', 'Plague', 'Lith0', 'Seed', 'Level 1/20']) {
    const n = rareNote({ tier: 'grail', tierReason: group, grail: { group } });
    assert.equal(n.text, `${group === 'Seed' ? 'X/Y-Seed' : group} — ${NOT_ENOUGH}`);
    assert.ok(!/miss/i.test(n.text) && !('miss' in n));
  }
});

test('the note names the parcel\'s own level or seed, not its group', () => {
  const lv = { tier: 'grail', grail: { group: 'Level 1/20' } };
  assert.equal(rareNote(lv, { level: 20 }).text, `Level 20 — ${NOT_ENOUGH}`);
  assert.equal(rareNote(lv, { level: 1 }).text, `Level 1 — ${NOT_ENOUGH}`);
  assert.equal(rareNote(lv, { level: '20' }).text, `Level 20 — ${NOT_ENOUGH}`, 'a level given as text');
  const seed = { tier: 'grail', grail: { group: 'Seed' } };
  assert.equal(rareNote(seed, { specialType: 'X-Seed' }).text, `X-Seed — ${NOT_ENOUGH}`);
  assert.equal(rareNote(seed, { specialType: 'Y-Seed' }).text, `Y-Seed — ${NOT_ENOUGH}`);
  assert.equal(rareNote(seed).text, `X/Y-Seed — ${NOT_ENOUGH}`, 'without traits, the group');
  assert.equal(rareNote({ tier: 'grail', grail: { group: 'Godmode' } }, { level: 17 }).text, `Godmode — ${NOT_ENOUGH}`);
});

test('the same when a WETH offer sets the figure', () => {
  const plain = rareNote({ tier: 'grail', off: 4, on: 4.7, grail: { group: 'Seed' } });
  const offer = rareNote({ tier: 'grail', off: 6, on: 6, offerFloor: 6, modelOff: 4, grail: { group: 'Seed' } });
  assert.deepEqual(offer, plain);
});

test('biome-0 Flow keeps its own wording', () => {
  assert.equal(rareNote({ tier: 'grail', grail: { group: 'Biome 0 Flow' } }).text,
    'biome0 sales are few and highly variable, collectors should assess each parcel on a standalone basis');
});

test('the fallback for a type with no usable sale gets the note', () => {
  assert.equal(rareNote({ tier: 'tier2', tierReason: 'Plague', off: 9, on: 9 }).text, `Plague — ${NOT_ENOUGH}`);
});

test('a sales row carries { tier, group }', () => {
  assert.equal(rareNote({ tier: 'grail', group: 'Lith0' }).text, `Lith0 — ${NOT_ENOUGH}`);
  assert.equal(rareNote({ tier: 'grail' }), null, 'no group, no note');
});

test('hover title is the note', () => {
  assert.equal(rareTitle(rareNote({ tier: 'grail', grail: { group: 'Godmode' } })), `Godmode — ${NOT_ENOUGH}`);
  assert.equal(rareTitle(null), undefined);
});
