// Unified low-confidence rule (updated 2026-12-23; src/lib/rareNote.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lowConfidenceNote, rareNote, rareTitle, LIST_NOTE } from '../src/lib/rareNote.mjs';

const RARE_SUFFIX = 'limited sales data; assess standalone';
const BIOME0_NOTE = 'Biome 0 — few and highly variable sales; assess standalone';

test('high-confidence model estimates carry no note', () => {
  assert.equal(lowConfidenceNote(null), null);
  assert.equal(lowConfidenceNote({ tier: 'tier1', off: 1, on: 1.18 }, { biome: 42 }), null);
  assert.equal(lowConfidenceNote({ tier: 'tier1', off: 5, on: 5, offerFloor: 5, modelOff: 1 }, { biome: 42 }), null, 'an offer sets a model parcel\'s figure');
});

test('every rare type gets a low-confidence note, and no miss figure', () => {
  for (const group of ['Godmode', 'Plague', 'Lith0', 'Seed', 'Level 1/20']) {
    const n = rareNote({ tier: 'grail', tierReason: group, grail: { group } });
    assert.equal(n.kind, 'rare');
    assert.equal(n.text, `${group === 'Seed' ? 'X/Y-Seed' : group} — ${RARE_SUFFIX}`);
    assert.ok(!/miss/i.test(n.text) && !('miss' in n));
  }
});

test('the note names the parcel\'s own level or seed, not its group', () => {
  const lv = { tier: 'grail', grail: { group: 'Level 1/20' } };
  assert.equal(rareNote(lv, { level: 20 }).text, `Level 20 — ${RARE_SUFFIX}`);
  assert.equal(rareNote(lv, { level: 1 }).text, `Level 1 — ${RARE_SUFFIX}`);
  assert.equal(rareNote(lv, { level: '20' }).text, `Level 20 — ${RARE_SUFFIX}`, 'a level given as text');
  const seed = { tier: 'grail', grail: { group: 'Seed' } };
  assert.equal(rareNote(seed, { specialType: 'X-Seed' }).text, `X-Seed — ${RARE_SUFFIX}`);
  assert.equal(rareNote(seed, { specialType: 'Y-Seed' }).text, `Y-Seed — ${RARE_SUFFIX}`);
  assert.equal(rareNote(seed).text, `X/Y-Seed — ${RARE_SUFFIX}`, 'without traits, the group');
  assert.equal(rareNote({ tier: 'grail', grail: { group: 'Godmode' } }, { level: 17 }).text, `Godmode — ${RARE_SUFFIX}`);
});

test('the same when a WETH offer sets the figure', () => {
  const plain = rareNote({ tier: 'grail', off: 4, on: 4.7, grail: { group: 'Seed' } });
  const offer = rareNote({ tier: 'grail', off: 6, on: 6, offerFloor: 6, modelOff: 4, grail: { group: 'Seed' } });
  assert.deepEqual(offer, plain);
});

test('all Biome 0 parcels and Origin Terraforms are flagged as low confidence', () => {
  assert.equal(rareNote({ tier: 'grail', grail: { group: 'Biome 0 Flow' } }).text, BIOME0_NOTE);
  assert.equal(lowConfidenceNote({ tier: 'tier1', off: 1, on: 1.2 }, { biome: 0 }).text, BIOME0_NOTE);
  const ot = lowConfidenceNote({ tier: 'tier1', off: 0.9, on: 1.0 }, { biome: 21, mode: 'Origin Terraform' });
  assert.equal(ot.kind, 'rare');
  assert.match(ot.text, /^Origin Terraform/);
});

test('thin-evidence parcels (< 120 sales) and backend lowConfidence payloads are flagged', () => {
  const fromEv = lowConfidenceNote(
    { tier: 'tier1' },
    { biome: 42 },
    { few: true, thin: [{ kind: 'zone', name: 'Avidana', n: 56 }] },
  );
  assert.equal(fromEv.kind, 'thin');
  assert.equal(fromEv.text, 'Limited sales data: 56 Avidana zone sales');

  const fromApi = lowConfidenceNote({ lowConfidence: { kind: 'thin', text: 'Limited sales data: 59 level 19 sales' } });
  assert.equal(fromApi.kind, 'thin');
  assert.equal(fromApi.text, 'Limited sales data: 59 level 19 sales');
});

test('the fallback for a type with no usable sale gets the note', () => {
  assert.equal(rareNote({ tier: 'tier2', tierReason: 'Plague', off: 9, on: 9 }).text, `Plague — ${RARE_SUFFIX}`);
});

test('a sales row carries { tier, group } or { lowConfidence }', () => {
  assert.equal(rareNote({ tier: 'grail', group: 'Lith0' }).text, `Lith0 — ${RARE_SUFFIX}`);
  assert.equal(rareNote({ tier: 'grail' }), null, 'no group, no note');
});

test('hover title is the note and list footnote reflects Low confidence estimate', () => {
  assert.equal(rareTitle(rareNote({ tier: 'grail', grail: { group: 'Godmode' } })), `Godmode — ${RARE_SUFFIX}`);
  assert.equal(rareTitle(null), undefined);
  assert.match(LIST_NOTE, /^Low confidence estimate/);
});
