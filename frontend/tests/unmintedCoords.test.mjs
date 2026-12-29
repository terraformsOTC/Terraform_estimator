import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseUnmintedCoords,
  isUnmintedSlug,
  parseParcelInput,
  formatUnmintedSlug,
  formatUnmintedTitle,
  formatUnmintedShort,
  formatParcelAlt,
} from '../src/lib/unmintedCoords.mjs';

test('parseUnmintedCoords accepts canonical slugs and human-readable coordinate strings', () => {
  assert.deepEqual(parseUnmintedCoords('1-0-3'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('1/0/3'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('Level 1 at {0, 3}'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('Level 1 {0,3}'), { level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3' });
  assert.deepEqual(parseUnmintedCoords('L13/X36/Y44'), { level: 13, x: 36, y: 44, slug: '13-36-44', key: '13/36/44' });

  // Bounds validation: level 1 is 4x4 (0..3), level 13 is 48x48 (0..47)
  assert.equal(parseUnmintedCoords('1-4-3'), null);
  assert.equal(parseUnmintedCoords('13-48-0'), null);
  assert.equal(parseUnmintedCoords('0-0-0'), null);
  assert.equal(parseUnmintedCoords('21-0-0'), null);
});

test('isUnmintedSlug matches strict canonical L-x-y slugs only', () => {
  assert.equal(isUnmintedSlug('1-0-3'), true);
  assert.equal(isUnmintedSlug('13-36-44'), true);
  assert.equal(isUnmintedSlug('01-0-3'), false);
  assert.equal(isUnmintedSlug('1/0/3'), false);
  assert.equal(isUnmintedSlug('Level 1 at {0, 3}'), false);
  assert.equal(isUnmintedSlug('1-4-0'), false);
  assert.equal(isUnmintedSlug('5989'), false);
});

test('parseParcelInput handles minted IDs, unminted coordinates, and legacy 9912–11104 fallbacks', () => {
  assert.deepEqual(parseParcelInput('5989'), { kind: 'minted', tokenId: 5989, canonical: '5989' });
  assert.deepEqual(parseParcelInput(1), { kind: 'minted', tokenId: 1, canonical: '1' });
  assert.deepEqual(parseParcelInput('9911'), { kind: 'minted', tokenId: 9911, canonical: '9911' });

  assert.deepEqual(parseParcelInput('1-0-3'), {
    kind: 'unminted-coords', level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3', canonical: '1-0-3',
  });
  assert.deepEqual(parseParcelInput('Level 1 at {0, 3}'), {
    kind: 'unminted-coords', level: 1, x: 0, y: 3, slug: '1-0-3', key: '1/0/3', canonical: '1-0-3',
  });

  assert.deepEqual(parseParcelInput('9912'), { kind: 'unminted-legacy', tokenId: 9912, unmintedId: 1 });
  assert.deepEqual(parseParcelInput('11104'), { kind: 'unminted-legacy', tokenId: 11104, unmintedId: 1193 });

  assert.equal(parseParcelInput('0'), null);
  assert.equal(parseParcelInput('11105'), null);
  assert.equal(parseParcelInput('0x0000000000000000000000000000000000000000'), null);
  assert.equal(parseParcelInput('vitalik.eth'), null);
});

test('formatting helpers match terraforms.art naming', () => {
  assert.equal(formatUnmintedSlug(1, 0, 3), '1-0-3');
  assert.equal(formatUnmintedTitle(1, 0, 3), 'Level 1 at {0, 3}');
  assert.equal(formatUnmintedShort(1, 0, 3), 'Level 1 {0,3}');
  assert.equal(formatParcelAlt('1-0-3'), 'Unminted parcel Level 1 at {0, 3}');
  assert.equal(formatParcelAlt(5989), 'Parcel 5989');
});
