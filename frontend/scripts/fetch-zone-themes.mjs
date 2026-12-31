// Queries Ethereum mainnet directly for Terraforms zone palettes and writes
// src/data/zoneThemes.json.
//
// Provenance chain verified on-chain at run time:
//   Terraforms (0x4e1f41613c9084fdb9e34e11fae9412427480e56)
//     -> tokenURIAddresses(0) = TerraformsData (0xa5afc9fe76a28fb12c60954ed6e2e5f8cef64ff2)
//     -> storage slot 380     = TerraformsZones (0x1baa1a790de69893b48932a151ef9bdb914bfbae)
//     -> tokenZone(index)     -> (string[10] colors, string name)
//
// Per TerraformsSVG (0x49957ca2f1e314c2cf70701816bf6283b7215811):
//   colors[0..8] are elevation classes a..i; colors[9] is the zone background (.r).
//
// Usage:
//   node scripts/fetch-zone-themes.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_JSON_PATH = path.join(ROOT, 'src/data/zoneThemes.json');
const OUT_JS_PATH = path.join(ROOT, 'src/data/zoneThemesData.js');

const RPCS = (
  process.env.RPC_URLS ||
  'https://ethereum-rpc.publicnode.com,https://eth.drpc.org,https://1rpc.io/eth'
).split(',');

const TERRAFORMS = '0x4e1f41613c9084fdb9e34e11fae9412427480e56';
const EXPECTED_DATA_CONTRACT = '0xa5afc9fe76a28fb12c60954ed6e2e5f8cef64ff2';
const EXPECTED_ZONES_CONTRACT = '0x1baa1a790de69893b48932a151ef9bdb914bfbae';
const ZONES_STORAGE_SLOT = '0x17c'; // slot 380 in TerraformsData

const SEL = {
  tokenURIAddresses: '73e687a8', // tokenURIAddresses(uint256)
  tokenZone: '7db9b901',         // tokenZone(uint256) -> (string[10], string)
};

// Selected zone indices in TerraformsZones (0..74).
const SELECTED_ZONES = [
  { id: 'wastelands', index: 53 },
  { id: 'alto',       index: 0 },
  { id: 'greysunn',   index: 4 },
  { id: 'ouallada',   index: 1 },
  { id: 'hypermage',  index: 28 },
  { id: 'kippsun',    index: 57 },
  { id: 'gemina',     index: 16 },
  { id: 'pepo',       index: 12 },
  { id: 'home',       index: 36 },
  { id: 'menu',       index: 37 },
];

async function rpc(method, params) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
      if (json.result === undefined) throw new Error('missing result');
      return { result: json.result, rpcUrl: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`All RPCs failed for ${method}: ${lastErr?.message || lastErr}`);
}

function uint256Hex(n) {
  return BigInt(n).toString(16).padStart(64, '0');
}

function readWord(buf, byteOffset) {
  return Number(BigInt('0x' + buf.subarray(byteOffset, byteOffset + 32).toString('hex')));
}

function readAbiString(buf, baseOffset, relOffset) {
  const start = baseOffset + relOffset;
  const len = readWord(buf, start);
  return buf.subarray(start + 32, start + 32 + len).toString('utf8');
}

// Decodes ABI-encoded return value of tokenZone(uint256) -> (string[10], string).
function decodeTokenZone(hexResult) {
  const buf = Buffer.from(hexResult.replace(/^0x/, ''), 'hex');
  const colorsOffset = readWord(buf, 0);
  const nameOffset = readWord(buf, 32);

  const colors = [];
  for (let i = 0; i < 10; i++) {
    const elemRel = readWord(buf, colorsOffset + i * 32);
    colors.push(readAbiString(buf, colorsOffset, elemRel).trim().toLowerCase());
  }
  const name = readAbiString(buf, 0, nameOffset).trim();
  return { name, rawColors: colors };
}

async function main() {
  const { result: blockHex, rpcUrl } = await rpc('eth_blockNumber', []);
  const blockNumber = Number(BigInt(blockHex));

  // Step 1: Verify TerraformsData address from Terraforms.tokenURIAddresses(0)
  const { result: dataAddrWord } = await rpc('eth_call', [
    { to: TERRAFORMS, data: '0x' + SEL.tokenURIAddresses + uint256Hex(0) },
    'latest',
  ]);
  const dataContract = ('0x' + dataAddrWord.slice(-40)).toLowerCase();
  if (dataContract !== EXPECTED_DATA_CONTRACT) {
    throw new Error(`Unexpected TerraformsData address: ${dataContract}`);
  }

  // Step 2: Verify TerraformsZones address from TerraformsData storage slot 380
  const { result: zonesAddrWord } = await rpc('eth_getStorageAt', [
    dataContract,
    ZONES_STORAGE_SLOT,
    'latest',
  ]);
  const zonesContract = ('0x' + zonesAddrWord.slice(-40)).toLowerCase();
  if (zonesContract !== EXPECTED_ZONES_CONTRACT) {
    throw new Error(`Unexpected TerraformsZones address: ${zonesContract}`);
  }

  // Step 3: Query tokenZone(index) for each selected zone
  const zones = {};
  for (const { id, index } of SELECTED_ZONES) {
    const { result } = await rpc('eth_call', [
      { to: zonesContract, data: '0x' + SEL.tokenZone + uint256Hex(index) },
      'latest',
    ]);
    const { name, rawColors } = decodeTokenZone(result);
    if (rawColors.length !== 10 || rawColors.some((c) => !/^#[0-9a-f]{6}$/.test(c))) {
      throw new Error(`Invalid on-chain colors for zone ${index} (${name}): ${JSON.stringify(rawColors)}`);
    }
    const uniqueColors = [...new Set(rawColors)];
    zones[id] = {
      id,
      index,
      name,
      bg: rawColors[9],
      duotone: uniqueColors.length === 2,
      rawColors,
      uniqueColors,
    };
  }

  const output = {
    source: {
      network: 'ethereum-mainnet',
      terraforms: TERRAFORMS,
      terraformsData: dataContract,
      terraformsZones: zonesContract,
      method: 'tokenZone(uint256)',
      blockNumber,
    },
    order: SELECTED_ZONES.map((z) => z.id),
    zones,
  };

  const jsonText = JSON.stringify(output, null, 2) + '\n';
  fs.writeFileSync(OUT_JSON_PATH, jsonText, 'utf8');
  fs.writeFileSync(
    OUT_JS_PATH,
    '// Generated by scripts/fetch-zone-themes.mjs from src/data/zoneThemes.json.\n' +
      '// Plain ES module export so Node 18/20/22 and Next.js load it without JSON import attributes.\n' +
      'const zoneThemesData = ' +
      JSON.stringify(output, null, 2) +
      ';\n\nexport default zoneThemesData;\n',
    'utf8'
  );
  console.log(`Wrote ${path.relative(ROOT, OUT_JSON_PATH)} and ${path.relative(ROOT, OUT_JS_PATH)} from ${zonesContract} at block ${blockNumber} (${rpcUrl}):`);
  for (const id of output.order) {
    const z = zones[id];
    console.log(`  ${z.id.padEnd(11)} #${String(z.index).padStart(2)} ${z.name.padEnd(11)} bg=${z.bg} (${z.uniqueColors.length} colors: ${z.uniqueColors.join(', ')})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
