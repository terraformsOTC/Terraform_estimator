// The ultra-rare parcel types, valued from their own latest sale in ETH.
//
// the maintainer, 2026-12-08: "For these ultra rare parcel types, the latest sale is the
// only thing that really matters. We should pin 90% of the value to the latest
// ETH sale." Until then each was a multiple of the live floor (X-Seed 15x, Godmode
// 60x, ...), so when the floor halved (0.44 in mid-2025 to 0.20) every one of them
// halved with it, while their buyers kept paying in ETH: #8057, an X-Seed the site
// read at 3.04, sold for 4.0 WETH that day ("a bargain").
//
// So the value is the latest sale's price, moved by only a tenth of the floor's
// change since: value = sale x (0.9 + 0.1 x floor now / floor then). Both floors are
// on the floor-index basis the fit uses (the live floor x floor_calibration).
//
// The groups, and how a parcel in one relates to the parcel that last sold:
// - Seed: X-Seeds and Y-Seeds together (Y-Seeds valued as X-Seeds, the maintainer
//   2026-10-20). v1's seed structure stays: the zone tier (1x-2.5x) on Terrain and
//   Origin parcels, Daydream/Terraform at 0.72 with no zone tier. A Mythical-zone
//   X-Seed is 2.5x the price a Floor-zone one sold for.
// - Godmode, Lith0, Plague: one value for every parcel of the type.
// - Level 1/20: one value for all 26 (the maintainer: "Level 1 parcels have the same value
//   as level 20 even though we have no sales, and vice versa").
// Level 2/19 are not here: they trade as ordinary parcels (112 of them, 0.23-0.55
// most sales) and stay on the model, with one premium for both levels
// (hedonicModel.js MIRROR_LEVELS).
//
// The anchors are picked nightly from the sales DB by
// "sales database/build_grail_anchors.js" into grail-anchors.json.

const { estimatePrice } = require('./pricingModel');

// Share of the value that still follows the floor (the maintainer: 90% pinned to the sale).
const FLOOR_SHARE = 0.1;

// A sale under this many floors is not a price for one of these parcels (a mistake
// or a transfer dressed as a sale: #4028, an X-Seed, went for 1.0x in 2022, #9246,
// a Plague, for 1.2x in 2021). Such a sale is skipped and the one before it stands.
const MIN_FLOOR_MULTIPLE = 2;

const GROUPS = ['Godmode', 'Plague', 'Lith0', 'Seed', 'Level 1/20'];

// First match wins: a Y-Seed on level 2 is a seed, the Godmodes are X-Seeds too.
function grailGroupOf(traits) {
  if (!traits) return null;
  if (traits.isGodmode) return 'Godmode';
  if (traits.specialType === 'Plague') return 'Plague';
  if (traits.specialType === 'Lith0') return 'Lith0';
  if (traits.specialType === 'X-Seed' || traits.specialType === 'Y-Seed') return 'Seed';
  const level = Number(traits.level);
  if (level === 1 || level === 20) return 'Level 1/20';
  return null;
}

// How a parcel's price relates to others in its group. Only seeds differ: v1's
// zone tier x Daydream/Terraform discount, read from v1 itself (its X-Seed
// multiple, which is 15 x those two factors) so the two can't drift apart.
function relativeFactor(group, traits) {
  if (group !== 'Seed') return 1;
  const v1 = estimatePrice({ ...traits, specialType: 'X-Seed', isGodmode: false }, 1);
  return v1.specialMultiple;
}

/**
 * The estimate for a parcel in a group, from the group's anchor sale.
 * @param anchor        { group, tokenId, price, side: 'BID'|'ASK', floorIndex, zone, mode, date }
 * @param traits        the parcel's traits
 * @param effectiveFloor the floor now, on the floor-index basis
 * @param askPremium    the model's ask / bid ratio
 * @returns { off, on, bidAtSale, relative, floorTerm }
 */
function grailValue(anchor, traits, effectiveFloor, askPremium) {
  // A taken listing is the ask side, an accepted offer the bid side; the other
  // end of the range is the model's usual spread.
  const bidAtSale = anchor.side === 'ASK' ? anchor.price / askPremium : anchor.price;
  const relative = relativeFactor(anchor.group, traits)
    / relativeFactor(anchor.group, { zone: anchor.zone, mode: anchor.mode, level: anchor.level });
  const floorTerm = (1 - FLOOR_SHARE) + FLOOR_SHARE * (effectiveFloor / anchor.floorIndex);
  const off = bidAtSale * relative * floorTerm;
  return { off, on: off * askPremium, bidAtSale, relative, floorTerm };
}

/**
 * The latest qualifying sale of each group. Pure, for the nightly builder and tests.
 * @param rows     v_model_sales rows: { token_id, event_unix, event_ts, price_native,
 *                 side, floor_at_sale, mode, zone, is_wash, is_bundle, tx_hash, seller }
 * @param groupOf  tokenId -> group name or null
 * @param ownPrice (rows, floorOf) -> the rows bought at their own price, excluded
 *                 sales removed (own-price.js ownPriceSales)
 * @returns { anchors: {group: anchor}, skipped: [{group, tokenId, date, price, why}] }
 */
function pickGrailAnchors(rows, groupOf, ownPrice) {
  const usable = ownPrice(rows.filter((r) => !r.is_wash), (r) => r.floor_at_sale);
  const anchors = {};
  const skipped = [];
  for (const r of usable) {
    const group = groupOf(Number(r.token_id));
    if (!group) continue;
    const price = Number(r.price_native);
    const floor = Number(r.floor_at_sale);
    const date = String(r.event_ts).slice(0, 10);
    if (!(price > 0) || !(floor > 0) || (r.side !== 'BID' && r.side !== 'ASK')) {
      skipped.push({ group, tokenId: Number(r.token_id), date, price, why: 'no price, floor or side' });
      continue;
    }
    if (price < MIN_FLOOR_MULTIPLE * floor) {
      skipped.push({ group, tokenId: Number(r.token_id), date, price, why: `under ${MIN_FLOOR_MULTIPLE}x the floor` });
      continue;
    }
    const cur = anchors[group];
    if (cur && (cur.ts > r.event_unix || (cur.ts === r.event_unix && cur.price >= price))) continue;
    anchors[group] = {
      group,
      tokenId: Number(r.token_id),
      date,
      ts: Number(r.event_unix),
      price,
      side: r.side,
      floorIndex: floor,
      zone: r.zone,
      mode: r.mode,
      tx: r.tx_hash,
    };
  }
  return { anchors, skipped };
}

module.exports = {
  FLOOR_SHARE,
  MIN_FLOOR_MULTIPLE,
  GROUPS,
  grailGroupOf,
  relativeFactor,
  grailValue,
  pickGrailAnchors,
};
