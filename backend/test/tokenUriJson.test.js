// The v2 renderer's unescaped animation_url (from 2026-12-17 19:04:09 UTC): see src/tokenUriJson.js.
// Real post-switch documents captured on a mainnet fork are in ~/ops/terraforms/tokenuri-dec17/fixtures on the mini;
// this test uses one shaped like them (the HTML's quotes, a `\s`, the keys in the renderer's order and spacing).
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { parseTokenUriJson, tokenUriDocument } = require('../src/tokenUriJson');
const { decodeTokenURI } = require('../src/parcelStore');

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><text>x</text></svg>';
const HTML = '<html><head><meta charset="UTF-8"><style>.r{color:#fff}</style></head><body><svg id="a"><script>let s="a\\s b";const p=\'%10\';</script></svg></body></html>';
const ATTRS = [{ trait_type: 'Version', value: '2.0' }, { trait_type: 'Level', value: 13 }, { trait_type: 'Mode', value: 'Terraform' }];
const broken = () => '{"name":"Level 13 at {9, 5}","description": "Terraforms by Mathcastles.",'
  + `"animation_url":"data:text/html;charset=utf-8,${HTML}", "aspect_ratio":0.6929, "version":"Version 2.0", `
  + `"attributes": ${JSON.stringify(ATTRS)},"image":"data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}"}`;
const uri = (json) => 'data:application/json;base64,' + Buffer.from(json).toString('base64');

test('the broken v2 document is not JSON, and parses tolerantly', () => {
  assert.throws(() => JSON.parse(broken()));
  const doc = parseTokenUriJson(broken());
  assert.equal(doc.name, 'Level 13 at {9, 5}');
  assert.deepEqual(doc.attributes, ATTRS);
  assert.equal(doc.version, 'Version 2.0');
  assert.equal(doc.animation_url, `data:text/html;charset=utf-8,${HTML}`);
});

test('valid JSON parses as before', () => {
  const ok = { name: 'Level 7 at {7, 7}', animation_url: 'https://tokens.mathcastles.xyz/terraforms/token-html/4767', attributes: ATTRS };
  assert.deepEqual(parseTokenUriJson(JSON.stringify(ok)), ok);
  assert.deepEqual(tokenUriDocument(uri(JSON.stringify(ok))), ok);
  assert.equal(tokenUriDocument('ipfs://x'), null);
});

test('other broken JSON still throws the original error', () => {
  assert.throws(() => parseTokenUriJson('{"name":"x",'), SyntaxError);
  assert.throws(() => parseTokenUriJson('{"animation_url":"<html>"x"</body>", "name": }'), SyntaxError);
});

test('the parcel store reads a broken v2 parcel: name, attributes and image', () => {
  const doc = decodeTokenURI(uri(broken()));
  assert.equal(doc.name, 'Level 13 at {9, 5}');
  assert.deepEqual(doc.attributes, ATTRS);
  assert.equal(zlib.gunzipSync(doc.svgGz).toString(), SVG);
});
