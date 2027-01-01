// Shared constants and micro-components used across multiple files

import { lowConfidenceNote, rareTitle, LIST_NOTE } from '../lib/rareNote.mjs';

export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

// Parcel SVGs go through the app's own /img proxy instead of straight to the
// backend: same origin (the browser reuses the page's connection) and cached on
// Vercel's edge network, which the Render origin is not. Bytes are identical.
// See src/app/img/[tokenId]/route.js.
export const parcelImage = (tokenId) => `/img/${tokenId}`;

// The estimate, as the model actually produces it: a range, not a point.
//
// The two ends are the same parcel priced on the two sides it can change hands
// on — an accepted offer (what a seller nets) and a taken listing (what a buyer
// pays). The gap between them is one fitted coefficient, so the range is always
// the same relative width; it is one quantity with a width, not two competing
// estimates. The ultra-rare types (seeds, Godmode, Lith0, Plague, levels 1 and 20,
// and since 2026-12-18 biome-0 Flow Terrain parcels in Rare and Mythical zones)
// are valued from the average of their own last 3 sales (tier 'grail', since
// 2026-12-08; 3 sales since 12-09). Tier-2 is the older fallback for a type with no
// usable sale: one number, rendered as one. Every rare-type figure carries an
// asterisk and one note (lib/rareNote.mjs, 2026-12-18).

// The figure and the ETH logo always share one line: the figure's size shrinks to
// fit its column (container query units, the column is the container), never past
// text-3xl, which stays as the fallback. 0.62em is a monospace character's width
// with room to spare (2026-12-18).
const fitFont = (text) => `min(1.875rem, calc((100cqw - 24px) / ${(text.length * 0.62).toFixed(2)}))`;

export function HedonicEstimate({ pricingV2, traits, evidence, fallback, floor, ethUsd, listing }) {
  const collapsed = !pricingV2 || pricingV2.tier === 'tier2' || pricingV2.off === pricingV2.on;
  const low = pricingV2 ? pricingV2.off : fallback;
  const high = pricingV2 ? pricingV2.on : fallback;
  const lowConf = lowConfidenceNote(pricingV2, traits, evidence);
  const figure = collapsed ? high.toFixed(2) : `${low.toFixed(2)} – ${high.toFixed(2)}`;

  return (
    <div style={{ containerType: 'inline-size' }}>
      <p className="text-xs opacity-60 uppercase tracking-widest mb-1">estimated value</p>
      <div className="flex flex-nowrap items-center gap-2 whitespace-nowrap">
        <span className="shrink-0 flex"><EthIcon /></span>
        <span className="text-3xl" style={{ fontSize: fitFont(figure), lineHeight: 1.2 }}>{figure}</span>
      </div>
      {floor != null && (
        <p className="text-xs opacity-55 mt-1">
          floor: {Number(floor).toFixed(2)} ETH{ethUsd ? ` / $${Math.round(floor * ethUsd).toLocaleString('en-US')}` : ''}
        </p>
      )}
      {/* When a WETH offer sets the figure rather than the model (the rule of
          2026-12-08: max(model, highest bid)), say so, name the bidder and the
          expiry, and show the model's own value under it (2026-12-11):
          anyone can bid on a parcel they own from another wallet to lift it. */}
      {pricingV2?.modelOff != null && pricingV2.offerFloor != null && (
        <OfferSetLine pricingV2={pricingV2} />
      )}
      {lowConf && <LowConfidenceTag note={lowConf} />}
      {pricingV2?.desirable && <UniquelyDesirableTag desirable={pricingV2.desirable} />}
      {listing !== undefined && <ListingRow listing={listing} />}
    </div>
  );
}

// Inline tag replacing all previous low-confidence / high-variance copy on parcel
// pages (2026-12-23). Styled in the standard muted text gray so badge and
// bottom asterisk note share one quiet visual register.
export function LowConfidenceTag({ note }) {
  if (!note) return null;
  return (
    <p className="mt-1.5">
      <span
        className="inline-block text-xs px-1 opacity-55"
        style={{ border: '1px solid currentColor', borderRadius: '3px' }}
        title={rareTitle(note)}
      >
        Low confidence estimate*
      </span>
    </p>
  );
}

// Footnote rendered at the bottom of parcel pages whenever LowConfidenceTag
// appears, spelling out why the estimate is low confidence.
export function LowConfidenceFooter({ note, className = '' }) {
  if (!note) return null;
  return <p className={`text-xs opacity-55 mt-4 ${className}`}>* {rareTitle(note)}</p>;
}

// Long-term high-bid tag (2026-12-23): shown once 90+ days of daily snapshots
// confirm sustained standing item offers well above raw model valuation.
export function UniquelyDesirableTag({ desirable }) {
  if (!desirable) return null;
  return (
    <p className="mt-1.5">
      <span
        className="inline-block text-xs px-1 est-badge"
        data-badge-kind="good"
        style={{ '--std-color': '#7dd3a0', opacity: 0.9 }}
        title={desirable.text}
      >
        {desirable.label || 'Uniquely desirable'}
      </span>
    </p>
  );
}

// The asterisk on a low-confidence estimate in a list, with its reason on hover;
// the list's footnote says what it means (RareListNote).
export function RareStar({ est, traits, evidence = null }) {
  const note = lowConfidenceNote(est, traits, evidence);
  return note ? <span title={rareTitle(note)}>*</span> : null;
}

export function RareListNote({ show, className = '' }) {
  return show ? <p className={`text-xs opacity-55 mt-3 ${className}`}>* {LIST_NOTE}</p> : null;
}

const OFFER_SCOPE = {
  item: 'on this parcel',
  collection: 'on the collection',
};

function OfferSetLine({ pricingV2 }) {
  const src = pricingV2.offerFloorSource || {};
  const whole = pricingV2.off === pricingV2.on;
  const where = src.scope === 'trait'
    ? `on its trait${src.traits ? ` (${src.traits})` : ''}`
    : OFFER_SCOPE[src.scope] ?? '';
  const expires = src.expires
    ? new Date(src.expires * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    : null;
  const model = pricingV2.modelOff === pricingV2.modelOn
    ? pricingV2.modelOn.toFixed(2)
    : `${pricingV2.modelOff.toFixed(2)} – ${pricingV2.modelOn.toFixed(2)}`;
  return (
    <>
      <p className="text-xs opacity-75 mt-1">
        {whole ? 'estimate set by an offer' : 'low end set by an offer'}{where ? ` ${where}` : ''}: {pricingV2.offerFloor.toFixed(2)} WETH
        {src.maker && <>{' '}from <a href={`/?address=${src.maker}`}>{`${src.maker.slice(0, 4)}…${src.maker.slice(-3)}`}</a></>}
        {expires && `, expires ${expires}`}
      </p>
      <p className="text-xs opacity-55 mt-0.5">model value: {model}</p>
    </>
  );
}

// Whether this parcel is for sale right now. `listing` is null when it is not,
// so an explicit "not listed" is shown rather than silence — absence of a row
// would read as missing data rather than as an answer.
function ListingRow({ listing }) {
  if (!listing) {
    return <p className="text-xs opacity-40 mt-3">not currently listed</p>;
  }
  return (
    <p className="text-xs mt-3">
      <span className="opacity-55">listed at </span>
      <a
        href={listing.url}
        target="_blank"
        rel="noopener noreferrer"
        className="no-underline"
        style={{ color: 'var(--est-listing-link)' }}
      >
        {listing.price.toFixed(2)} {listing.currency} ↗
      </a>
    </p>
  );
}

// Used by secondary pages (bargains, glossary) that don't manage wallet state themselves.
// Connects via MetaMask and redirects to the main page with the address in the URL.
export async function connectAndRedirect() {
  if (typeof window.ethereum === 'undefined') return;
  try {
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    if (accounts[0]) window.location.href = `/?address=${accounts[0]}`;
  } catch (err) {
    // 4001 = user rejected — silent. Other codes are infrastructure failures worth logging.
    if (err?.code !== 4001) console.warn('[connectAndRedirect]', err?.message || err);
  }
}

export function Footer() {
  return (
    <footer className="px-6 mt-16 mb-6 text-xs opacity-40">
      Maintained with enthusiasm by{' '}
      <a href="https://x.com/TerraformsOTC" target="_blank" rel="noopener noreferrer">
        TerraformsOTC
      </a>
      . Want help buying or selling a parcel, or have a bug or security issue to report? Contact{' '}
      <a href="mailto:terraformsotc@protonmail.com">
        terraformsotc@protonmail.com
      </a>
    </footer>
  );
}

export function MysteryBadge({ outlier, opacity = 0.8 }) {
  if (!outlier) return null;
  const color = outlier === 'high' ? '#ffd700' : '#f87171';
  return (
    <span
      className="text-xs px-1 est-badge"
      data-badge-kind={outlier === 'high' ? 'warn' : 'bad'}
      style={{ '--std-color': color, opacity }}
    >
      {outlier === 'high' ? 'high ???' : 'low ???'}
    </span>
  );
}


// Maps on-chain zone name → slug at https://www.terraformlore.xyz/zones/<slug>.
// Zones not in this map have no lore page (e.g. [HOME], Valeria, Dynacrypts,
// Cradle, pfpfpfpbbx80, [BOSS], [WEN]) — getZoneLoreUrl returns null for them.
// Slugs match the lore site's URL structure scraped 2026-05-15; most are
// lowercase(strip-brackets, spaces→hyphens), but Kippsun is spelled "kippsunn".
const ZONE_LORE_SLUGS = {
  'Shahra': 'shahra', 'Antenna': 'antenna', 'Aetherking': 'aetherking',
  'Gemina': 'gemina', '[SOON]': 'soon', 'Dread': 'dread', '[SUN]': 'sun',
  'Royal': 'royal', 'Killscreen': 'killscreen', '[NOV]': 'nov', 'Avidana': 'avidana',
  'Mould': 'mould', 'First Earth': 'first-earth', 'Tetsu': 'tetsu', 'Aria': 'aria', 'Xleph': 'xleph',
  'Uwo': 'uwo', 'Mori': 'mori', 'Radiant': 'radiant', 'Venmon': 'venmon', 'Promiselands': 'promiselands',
  'Greysunn': 'greysunn', 'Treasure': 'treasure',
  'Dhampir': 'dhampir', 'Rocket': 'rocket', 'Mt Zuka': 'mt-zuka', 'Jadeite': 'jadeite',
  'Intro Forest': 'intro-forest',
  'Bubble': 'bubble', 'Kippsun': 'kippsunn', 'Everglades': 'everglades', 'Cradle': 'cradle',
  'Muxtai X1': 'muxtai-x1', 'Toad': 'toad', 'Angel': 'angel',
  'Pepo': 'pepo', 'Wastelands': 'wastelands', '[BLOOD]': 'blood',
  'Blushing': 'blushing', 'Ender': 'ender', 'Akileaf': 'akileaf',
  '[NEON]': 'neon', 'Calyx': 'calyx', 'Zerinia': 'zerinia', 'Palace': 'palace',
  '[CUR2]': 'cur2', '[DARK]': 'dark', 'Warp': 'warp', 'Blossom': 'blossom', 'Linosim': 'linosim',
  '[HYCA]': 'hyca', '[YUNA]': 'yuna', '[MENU]': 'menu', 'Alto': 'alto', 'Kairo': 'kairo',
  '[MOON]': 'moon', '[SEP]': 'sep', 'Shiro': 'shiro', 'Mirage': 'mirage', 'Grove': 'grove',
  'Hyphae': 'hyphae', 'Mecha': 'mecha', 'Riso': 'riso', 'Exduo': 'exduo', 'Arc': 'arc',
  'Nightrose': 'nightrose', 'Hypermage': 'hypermage', 'Holo': 'holo', 'Ouallada': 'ouallada',
  // No known reference yet — their lore pages say so.
  '[BOSS]': 'boss', '[HOME]': 'home', '[WEN]': 'wen', 'Dynacrypts': 'dynacrypts',
  'Valeria': 'valeria', 'pfpfpfpbbx80': 'pfpfpfpbbx80',
};

export function getZoneLoreUrl(zone) {
  const slug = ZONE_LORE_SLUGS[zone];
  return slug ? `https://www.terraformlore.xyz/zones/${slug}` : null;
}

// discount > 0 → bargain (green), discount < 0 → overpriced (red)
// Mirrors errorColor in SalesView: pass -discount so positive = over-estimate = red.
// Shared by ListingsView and BestTerrainCarousel — both rank listings against the
// model's ask side, so they must agree on what a given gap looks like.
export function vsModelColor(discount) {
  const sig = -discount; // positive when overpriced
  const mag = Math.abs(sig);
  if (mag < 0.05) return 'var(--est-delta-neutral)';
  if (sig < 0) {
    if (mag >= 0.4) return 'var(--est-delta-good-strong)';
    if (mag >= 0.2) return 'var(--est-delta-good-mid)';
    return 'var(--est-delta-good-soft)';
  }
  if (mag >= 0.4) return 'var(--est-delta-bad-strong)';
  if (mag >= 0.2) return 'var(--est-delta-bad-mid)';
  return 'var(--est-delta-bad-soft)';
}

export const CATEGORY_COLORS = {
  Mythical: 'var(--tier-mythical)',
  Rare: 'var(--tier-rare)',
  Premium: 'var(--tier-premium)',
  'Uncommon': 'var(--tier-uncommon)',
  Floor: 'currentColor',
};

// Badge config for all special token types — shared between ParcelResult and WalletView
export const SPECIAL_TYPE_BADGES = {
  'Godmode':          { label: 'godmode',           color: '#f5eee8' },
  'Origin Daydream':  { label: 'origin daydream',  color: '#ffaa00' },
  'Origin Terraform': { label: 'origin terraform', color: '#f95738' },
  'Plague':           { label: 'plague',            color: '#da709a' },
  'X-Seed':           { label: 'x-seed',            color: '#62d840' },
  'Y-Seed':           { label: 'y-seed',            color: '#3dddb0' },
  'Lith0':            { label: 'lith0',             color: '#8e918c' },
  'Spine':            { label: 'spine',             color: '#ff4538' },
  '1of1':             { label: '1 of 1',            color: '#cb8175' },
  'Biome0':           { label: 'biome 0',           color: '#30e7ff' },
  'Lith0like':        { label: 'lith-0like',         color: '#9ff240' },
  'Matrix':           { label: 'matrix',             color: '#369e40' },
  'Mesa':             { label: 'mesa',               color: '#fc5602' },
  'gm':               { label: 'gm',                 color: '#f7c948' },
  'Synchro':          { label: 'synchro',            color: '#c4a675' },
  'Heartbeat':        { label: 'heartbeat',          color: '#ee0000' },
  'Basement':         { label: 'basement',          color: '#bbbbbb' },
  'Penthouse':        { label: 'penthouse',         color: '#d77c11' },
  'S0':               { label: 's0',                color: '#9ebbc1' },
  'Unminted':         { label: 'unminted',          color: '#eee8de' },
};

// The headline badges for a parcel: its origin mode and its special type. An
// origin parcel can also be an X-Seed, Spine or 1of1 (#83 is both an Origin
// Daydream and an X-Seed), so the two are listed together, never one in place
// of the other.
export function headlineBadges(mode, specialType) {
  const out = [];
  if (mode === 'Origin Daydream' || mode === 'Origin Terraform') out.push(SPECIAL_TYPE_BADGES[mode]);
  if (SPECIAL_TYPE_BADGES[specialType]) out.push(SPECIAL_TYPE_BADGES[specialType]);
  return out;
}

// Reusable badge chip — use type (key into SPECIAL_TYPE_BADGES) or config ({ color, label })
export function SpecialBadge({ type, config: cfg, opacity = 0.85 }) {
  const config = cfg ?? SPECIAL_TYPE_BADGES[type];
  if (!config) return null;
  return (
    <span className="text-xs px-1 est-badge" style={{ '--std-color': config.color, opacity }}>
      {config.label}
    </span>
  );
}

// Shared badge stack — renders all applicable special badges for a parcel.
// Used in ParcelResult (special + standard views) and WalletView (card grid).
export function AutoBadgeStack({ traits, opacity = 0.85 }) {
  const { mode, specialType, biome, level, zone, chroma, isOneOfOne, isGodmode, isS0, isLith0like, isGm, isSynchro, mysteryOutlier, mysteryValue } = traits;
  const isTerrain = mode === 'Terrain';
  return (
    <>
      {isGodmode                                        && <SpecialBadge type="Godmode" opacity={opacity} />}
      {isOneOfOne && specialType && specialType !== '1of1' && <SpecialBadge type="1of1" opacity={opacity} />}
      {isS0                                             && <SpecialBadge type="S0" opacity={opacity} />}
      {biome === 0 && specialType !== 'Lith0'           && <SpecialBadge type="Biome0" opacity={opacity} />}
      {isLith0like                                      && <SpecialBadge type="Lith0like" opacity={opacity} />}
      {isGm                                             && <SpecialBadge type="gm" opacity={opacity} />}
      {isTerrain && zone === '[BLOOD]' && chroma === 'Pulse' && <SpecialBadge type="Heartbeat" opacity={opacity} />}
      {isTerrain && biome === 58 && zone === 'Intro Forest'  && <SpecialBadge type="Matrix" opacity={opacity} />}
      {/* 30000: manually determined from parcel animations — independent of MYSTERY_P5 (20000) */}
      {isTerrain && biome === 39 && mysteryValue != null && mysteryValue < 30000 && <SpecialBadge type="Mesa" opacity={opacity} />}
      {isSynchro                                        && <SpecialBadge type="Synchro" opacity={opacity} />}
      {level === 1                                      && <SpecialBadge type="Basement" opacity={opacity} />}
      {level === 20                                     && <SpecialBadge type="Penthouse" opacity={opacity} />}
    </>
  );
}

export function hasBadges(traits) {
  const { mode, specialType, biome, level, zone, chroma, isOneOfOne, isGodmode, isS0, isLith0like, isGm, isSynchro, mysteryValue } = traits;
  const isTerrain = mode === 'Terrain';
  return isGodmode
    || isOneOfOne
    || isS0
    || (biome === 0 && specialType !== 'Lith0')
    || isLith0like
    || isGm
    || isSynchro
    || (isTerrain && zone === '[BLOOD]' && chroma === 'Pulse')
    || (isTerrain && biome === 58 && zone === 'Intro Forest')
    || (isTerrain && biome === 39 && mysteryValue != null && mysteryValue < 30000)
    || level === 1
    || level === 20;
}

export function getLevelCategory(level) {
  if (level === 1 || level === 20) return 'Mythical';
  if (level === 2 || level === 3 || level === 18 || level === 19) return 'Rare';
  return null;
}

const CATEGORY_ORDER = { Mythical: 0, Rare: 1, Premium: 2, Uncommon: 3, Floor: 4 };

// A parcel's headline tier: the best of its zone, biome and level tiers. A level
// 20 parcel in a Floor zone is Mythical on the level alone.
export function topCategory(zoneCategory, biomeCategory, level) {
  return [zoneCategory, biomeCategory, getLevelCategory(level)]
    .filter(Boolean)
    .sort((a, b) => CATEGORY_ORDER[a] - CATEGORY_ORDER[b])[0] ?? null;
}


// ─── Shared trait row components ─────────────────────────────────────────────
// Used in both ParcelResult and UnmintedResult

export function TraitRow({ label, value, category }) {
  const color = CATEGORY_COLORS[category] || 'inherit';
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'var(--border-subtle)' }}>
      <span className="text-sm opacity-65">{label}</span>
      <div className="flex items-center gap-2">
        <span className="text-sm">{value}</span>
        {category && category !== 'Floor' && (
          <span className="text-xs px-1 est-badge" data-badge-kind="tier" style={{ '--std-color': color, opacity: 0.85 }}>
            {category}
          </span>
        )}
      </div>
    </div>
  );
}

export function SimpleRow({ label, value }) {
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'var(--border-subtle)' }}>
      <span className="text-sm opacity-65">{label}</span>
      <span className="text-sm">{value}</span>
    </div>
  );
}

export function MysteryRow({ value, outlier }) {
  const isHigh = outlier === 'high';
  const isLow  = outlier === 'low';
  const accent = isHigh ? '#ffd700' : isLow ? '#f87171' : null;
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'var(--border-subtle)' }}>
      <span className="text-sm" style={{ opacity: accent ? 0.8 : 0.5 }}>???</span>
      <div className="flex items-center gap-2">
        <span className="text-sm" style={{ opacity: accent ? 1 : 0.5 }}>{value.toLocaleString('en-US')}</span>
        {accent && (
          <span
            className="text-xs px-1 est-badge"
            data-badge-kind={isHigh ? 'warn' : 'bad'}
            style={{ '--std-color': accent, opacity: 0.85 }}
          >
            {isHigh ? 'high ???' : 'low ???'}
          </span>
        )}
      </div>
    </div>
  );
}

export function EthIcon({ width = 10, height = 16 }) {
  return (
    <svg width={width} height={height} viewBox="0 0 10 16" fill="currentColor" style={{ opacity: 0.8 }}>
      <path d="M5 0L0 8.15L5 11L10 8.15L5 0Z" />
      <path d="M0 9.1L5 16L10 9.1L5 12L0 9.1Z" />
    </svg>
  );
}

// ─── Feed table helpers (sales + listings) ───────────────────────────────────

export function shortAddr(a) {
  if (!a) return '';
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

// From / To (sales) and Owner (listings). Shows the ENS name when the backend
// reverse-resolved one, else the OpenSea username where the page passes one, else
// a truncated address. Links to the estimator's wallet view (/?address=…).
// An OpenSea username is chosen freely, not verified, so the tooltip names it as one.
// `fit` cuts a long name to its column (sales); the tooltip has it whole.
export function WalletLink({ address, ens, openSea, opacity = 0.9, fit = false }) {
  if (!address) return <span className="opacity-30">—</span>;
  return (
    <a
      href={`/?address=${address}`}
      className={`no-underline hover:underline whitespace-nowrap${fit ? ' inline-block max-w-[8.5rem] min-[1180px]:max-w-full overflow-x-clip text-ellipsis align-baseline' : ''}`}
      style={{ opacity }}
      title={[ens, openSea && !ens && `${openSea} on OpenSea`, address].filter(Boolean).join(', ')}
    >
      {ens || openSea || shortAddr(address)}
    </a>
  );
}

// Stacked L / Z / B / M / C property block used in the feed tables. Trait values are
// tinted by rarity category (zone/biome/level); special + auto badges (godmode,
// plague, basement, biome0, …) — and the mystery outlier flag for listings —
// wrap underneath so no rarity signal is lost in the compact layout.
// Mode has a row of its own (M), never sharing the chroma's: Terrain is not a chroma.
// Origins are named in full there and on the cards, "Origin Daydream" (2026-12-27).
// position and antennaOn are for the sales table.
export function PropertyStack({ traits, pricing, showMystery = false, opacity = 0.85, position = null, antennaOn = false }) {
  const { zone, biome, level, chroma, mode, specialType } = traits || {};
  const { zoneCategory, biomeCategory } = pricing || {};
  const levelCategory = getLevelCategory(level);
  const catColor = (cat) => (cat && cat !== 'Floor' ? CATEGORY_COLORS[cat] : undefined);

  const headline = headlineBadges(mode, specialType);

  const Row = ({ k, color, children }) => (
    <div className="flex items-baseline gap-1.5 whitespace-nowrap">
      <span className="opacity-40 inline-block" style={{ width: '0.75rem' }}>{k}</span>
      <span style={color ? { color } : undefined}>{children}</span>
    </div>
  );

  const showBadgeRow = headline.length > 0 || hasBadges(traits) || (showMystery && traits?.mysteryOutlier);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5 text-xs leading-tight">
        <Row k="L" color={catColor(levelCategory)}>{level}{position && ` at {${position[0]}, ${position[1]}}`}</Row>
        <Row k="Z" color={catColor(zoneCategory)}>{zone}</Row>
        <Row k="B" color={catColor(biomeCategory)}>{biome}</Row>
        <Row k="M">{mode || 'Terrain'}{antennaOn && <span title="antenna on"> [A]</span>}</Row>
        <Row k="C">{chroma || 'Flow'}</Row>
      </div>
      {showBadgeRow && (
        <div className="flex items-center gap-1 flex-wrap">
          {headline.map(b => <SpecialBadge key={b.label} config={b} opacity={opacity} />)}
          <AutoBadgeStack traits={traits} opacity={opacity} />
          {showMystery && <MysteryBadge outlier={traits?.mysteryOutlier} opacity={opacity} />}
        </div>
      )}
    </div>
  );
}
