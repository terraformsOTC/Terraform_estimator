// The ultra-rare parcel types, valued from their own last 3 sales in ETH.
//
// 2026-12-09: "Yes last 3 sales for rare type pricing is better." Tested out
// of sample on 15 rare sales over 3 years, each from the sales before it, the latest
// sale alone missed by a median 30% and the average of the last 3 by 21%. Each of the
// 3 sales is moved as below, and the value is their average.
//
// 2026-12-08: "For these ultra rare parcel types, the latest sale is the
// only thing that really matters. We should pin 90% of the value to the latest
// ETH sale." Until then each was a multiple of the live floor (X-Seed 15x, Godmode
// 60x, ...), so when the floor halved (0.44 in mid-2025 to 0.20) every one of them
// halved with it, while their buyers kept paying in ETH: #8057, an X-Seed the site
// read at 3.04, sold for 4.0 WETH that day ("a bargain").
//
// So each sale's price is moved by only a tenth of the floor's change since:
// sale x (0.9 + 0.1 x floor now / floor then). Both floors are
// on the floor-index basis the fit uses (the live floor x floor_calibration).
//
// The groups, and how a parcel in one relates to the parcel that last sold:
// - Seed: X-Seeds and Y-Seeds together (Y-Seeds valued as X-Seeds,
//   2026-10-20). v1's seed structure stays: the zone tier (1x-2.5x) on Terrain and
//   Origin parcels, Daydream/Terraform at 0.72 with no zone tier. A Mythical-zone
//   X-Seed is 2.5x the price a Floor-zone one sold for.
// - Godmode, Lith0, Plague: one value for every parcel of the type.
// - Level 1/20: one value for all 26 ("Level 1 parcels have the same value
//   as level 20 even though we have no sales, and vice versa").
// - Biome 0 Flow (2026-12-18): biome-0 Flow parcels in Terrain mode in a Rare or
//   Mythical zone (trait-tiers.json), nine parcels, one value for all. The model
//   multiplies the zone's premium by biome 0's and Flow's, which these parcels don't
//   follow: it read the Rare-zone ones at 1.7-2.1 ETH against 2026 sales of 2.8 and
//   6.0 and standing offers of 3.5-5.0, and the Mythical-zone one (Dread) at 9.8
//   against an offer of 5.0 ("this is closer to the market reality at the moment";
//   Terrain mode only). Its sales count from 2025: the two of early 2024 came at a
//   floor of 1.3-1.5 ETH. Out of sample this rule could be tried on one sale only (it
//   missed #9061 by 44%, the model by 31%), so it rests on the offers. In Floor and
//   Uncommon zones comparable sales did worse than the model (typical miss 40% against
//   27%, 6 sales); in Premium zones better (21% against 59%, 4 sales), too few to act on.
// Level 2/19 are not here: they trade as ordinary parcels (112 of them, 0.23-0.55
// most sales) and stay on the model, with one premium for both levels
// (hedonicModel.js MIRROR_LEVELS).
//
// The anchors are picked nightly from the sales DB by
// "sales database/build_grail_anchors.js" into grail-anchors.json.

const { estimatePrice } = require('./pricingModel');
const ZONE_TIERS = require('./trait-tiers.json').zone;

// Share of the value that still follows the floor (90% pinned to the sale).
const FLOOR_SHARE = 0.1;

// A sale under this many floors is not a price for one of these parcels (a mistake
// or a transfer dressed as a sale: #4028, an X-Seed, went for 1.0x in 2022, #9246,
// a Plague, for 1.2x in 2021). Such a sale is skipped and the one before it stands.
const MIN_FLOOR_MULTIPLE = 2;

const GROUPS = ['Godmode', 'Plague', 'Lith0', 'Seed', 'Level 1/20', 'Biome 0 Flow'];

// How many of a group's latest qualifying sales set its value.
const SALES_PER_GROUP = 3;

// Sales before this date are left out: 2021-22 prices belong to a market that is
// gone (2026-12-09, on Plague's 135 and 95.55 of Dec 2022: "ignore the bull
// market prices"). A group can then have fewer than SALES_PER_GROUP sales; with
// none, it falls back to the model.
const SALES_SINCE = '2023-01-01';
// Groups that start later (see the group list above).
const GROUP_SALES_SINCE = { 'Biome 0 Flow': '2025-01-01' };
const salesSinceFor = (group) => GROUP_SALES_SINCE[group] || SALES_SINCE;
const BIOME0_FLOW_TIERS = new Set(['Rare', 'Mythical']);

// First match wins: a Y-Seed on level 2 is a seed, the Godmodes are X-Seeds too.
function grailGroupOf(traits) {
  if (!traits) return null;
  if (traits.isGodmode) return 'Godmode';
  if (traits.specialType === 'Plague') return 'Plague';
  if (traits.specialType === 'Lith0') return 'Lith0';
  if (traits.specialType === 'X-Seed' || traits.specialType === 'Y-Seed') return 'Seed';
  const level = Number(traits.level);
  if (level === 1 || level === 20) return 'Level 1/20';
  if (Number(traits.biome) === 0 && traits.chroma === 'Flow' && traits.mode === 'Terrain'
    && BIOME0_FLOW_TIERS.has(ZONE_TIERS[traits.zone]?.tier)) return 'Biome 0 Flow';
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

// What one sale says this parcel is worth today (bid side).
function saleValue(sale, group, traits, effectiveFloor, askPremium) {
  // A taken listing is the ask side, an accepted offer the bid side; the other
  // end of the range is the model's usual spread.
  const bidAtSale = sale.side === 'ASK' ? sale.price / askPremium : sale.price;
  const relative = relativeFactor(group, traits)
    / relativeFactor(group, { zone: sale.zone, mode: sale.mode, level: sale.level });
  const floorTerm = (1 - FLOOR_SHARE) + FLOOR_SHARE * (effectiveFloor / sale.floorIndex);
  return { off: bidAtSale * relative * floorTerm, bidAtSale, relative, floorTerm };
}

/**
 * The estimate for a parcel in a group: the average of what each of the group's
 * last sales says it is worth today.
 * @param anchor        { group, sales: [{ tokenId, price, side: 'BID'|'ASK', floorIndex, zone, mode, date }] },
 *                      or one sale with its group (the shape before 2026-12-09)
 * @param traits        the parcel's traits
 * @param effectiveFloor the floor now, on the floor-index basis
 * @param askPremium    the model's ask / bid ratio
 * @returns { off, on, each: [per-sale { off, bidAtSale, relative, floorTerm }] }
 */
function grailValue(anchor, traits, effectiveFloor, askPremium) {
  const sales = anchor.sales || [anchor];
  const each = sales.map((s) => saleValue(s, anchor.group, traits, effectiveFloor, askPremium));
  const off = each.reduce((sum, v) => sum + v.off, 0) / each.length;
  return { off, on: off * askPremium, each };
}

/**
 * The last SALES_PER_GROUP qualifying sales of each group, newest first. Pure, for
 * the nightly builder and tests.
 * @param rows     v_model_sales rows: { token_id, event_unix, event_ts, price_native,
 *                 side, floor_at_sale, mode, zone, is_wash, is_bundle, tx_hash, seller }
 * @param groupOf  tokenId -> group name or null
 * @param ownPrice (rows, floorOf) -> the rows bought at their own price, excluded
 *                 sales removed (own-price.js ownPriceSales)
 * @param extras   { [tx hash, lower case]: { forToken, tokenId, value, note } }: a parcel
 *                 the buyer gave as well (tokenId), valued in ETH and added to the
 *                 price paid for forToken
 * @returns { anchors: {group: { group, sales }}, skipped: [{group, tokenId, date, price, why}] }
 */
function pickGrailAnchors(rows, groupOf, ownPrice, extras = {}) {
  const usable = ownPrice(rows.filter((r) => !r.is_wash), (r) => r.floor_at_sale);
  const found = {};
  const skipped = [];
  for (const r of usable) {
    const group = groupOf(Number(r.token_id));
    if (!group) continue;
    const extra = extras[String(r.tx_hash).toLowerCase()];
    const withExtra = extra && Number(extra.forToken) === Number(r.token_id) ? extra : null;
    const paid = Number(r.price_native);
    const price = paid + (withExtra ? Number(withExtra.value) : 0);
    const floor = Number(r.floor_at_sale);
    const date = String(r.event_ts).slice(0, 10);
    if (!(price > 0) || !(floor > 0) || (r.side !== 'BID' && r.side !== 'ASK')) {
      skipped.push({ group, tokenId: Number(r.token_id), date, price, why: 'no price, floor or side' });
      continue;
    }
    if (date < salesSinceFor(group)) {
      skipped.push({ group, tokenId: Number(r.token_id), date, price, why: `before ${salesSinceFor(group)}` });
      continue;
    }
    if (price < MIN_FLOOR_MULTIPLE * floor) {
      skipped.push({ group, tokenId: Number(r.token_id), date, price, why: `under ${MIN_FLOOR_MULTIPLE}x the floor` });
      continue;
    }
    (found[group] ||= []).push({
      tokenId: Number(r.token_id),
      date,
      ts: Number(r.event_unix),
      price,
      side: r.side,
      floorIndex: floor,
      zone: r.zone,
      mode: r.mode,
      tx: r.tx_hash,
      ...(withExtra ? { paid, extra: { tokenId: withExtra.tokenId, value: Number(withExtra.value), note: withExtra.note } } : {}),
    });
  }
  const anchors = {};
  for (const [group, list] of Object.entries(found)) {
    list.sort((a, b) => b.ts - a.ts || b.price - a.price);
    anchors[group] = { group, sales: list.slice(0, SALES_PER_GROUP) };
  }
  return { anchors, skipped };
}

module.exports = {
  FLOOR_SHARE,
  MIN_FLOOR_MULTIPLE,
  SALES_PER_GROUP,
  SALES_SINCE,
  GROUP_SALES_SINCE,
  GROUPS,
  grailGroupOf,
  relativeFactor,
  grailValue,
  pickGrailAnchors,
};
