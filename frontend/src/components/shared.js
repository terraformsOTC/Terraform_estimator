// Shared constants and micro-components used across multiple files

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
// 2026-12-08; 3 sales since 12-09), and the line under the figure names them. Tier-2 is the older fallback for a type with no
// usable sale: one number, rendered as one.
const GRAIL_MISS = '28%';   // 15 sales since 2023, each priced from the 3 before it (2026-12-17); half were within 12%
// The biome-0 Flow group has two sales behind it, too few to measure a miss:
// its figure carries an asterisk and this note instead (2026-12-18).
const STARRED_GROUPS = new Set(['Biome 0 Flow']);
const STAR_NOTE = 'biome0 sales are few and highly variable, collectors should assess each parcel on a standalone basis';
const GRAIL_NAMES = { Seed: 'X/Y-Seed', 'Level 1/20': 'level 1/20', 'Biome 0 Flow': 'Rare or Mythical zone biome 0 Flow' };
const saleDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});

export function HedonicEstimate({ pricingV2, evidence, fallback, floor, ethUsd, listing }) {
  const collapsed = !pricingV2 || pricingV2.tier === 'tier2' || pricingV2.off === pricingV2.on;
  const low = pricingV2 ? pricingV2.off : fallback;
  const high = pricingV2 ? pricingV2.on : fallback;
  const starred = STARRED_GROUPS.has(pricingV2?.grail?.group);

  return (
    <div>
      <p className="text-xs opacity-60 uppercase tracking-widest mb-1">estimated value</p>
      <div className="flex items-center gap-2 flex-wrap">
        <EthIcon />
        <span className="text-3xl">
          {collapsed ? high.toFixed(3) : `${low.toFixed(3)} – ${high.toFixed(3)}`}{starred && '*'}
        </span>
      </div>
      {floor != null && (
        <p className="text-xs opacity-55 mt-1">
          floor: {floor} ETH{ethUsd ? ` / $${Math.round(floor * ethUsd).toLocaleString('en-US')}` : ''}
        </p>
      )}
      {/* When a WETH offer sets the figure rather than the model (the rule of
          2026-12-08: max(model, highest bid)), say so, name the bidder and the
          expiry, and show the model's own value under it (2026-12-11):
          anyone can bid on a parcel they own from another wallet to lift it. */}
      {pricingV2?.modelOff != null && pricingV2.offerFloor != null && (
        <OfferSetLine pricingV2={pricingV2} />
      )}
      {pricingV2?.grail?.sales?.length > 0 && (
        <p className="text-xs opacity-55 mt-1">
          from the last {pricingV2.grail.sales.length > 1 ? `${pricingV2.grail.sales.length} ` : ''}
          {GRAIL_NAMES[pricingV2.grail.group] ?? pricingV2.grail.group}{' '}
          {pricingV2.grail.sales.length > 1 ? 'sales' : 'sale'}:{' '}
          {pricingV2.grail.sales.map((s, i) => (
            <span key={`${s.tokenId}-${s.date}`}>
              {i > 0 && '; '}
              <a href={`/?token=${s.tokenId}`}>#{s.tokenId}</a>,{' '}
              {s.extra
                ? <>{s.paid} ETH + <a href={`/?token=${s.extra.tokenId}`}>#{s.extra.tokenId}</a></>
                : `${s.price} ETH`}, {saleDate(s.date)}
            </span>
          ))}
        </p>
      )}
      {starred && <p className="text-xs opacity-75 mt-1">* {STAR_NOTE}</p>}
      {pricingV2?.grail?.sales?.length > 0 && !starred && (
        <p className="text-xs opacity-75 mt-1">few sales behind it. <MissLink>Average miss: {GRAIL_MISS}</MissLink></p>
      )}
      {evidence && <EvidenceLine evidence={evidence} />}
      {collapsed && !starred && pricingV2?.tierReason && (
        <p className="text-xs opacity-45 mt-1">
          {pricingV2.tierReason} — not enough sales data to give a high confidence price estimate.
        </p>
      )}
      {listing !== undefined && <ListingRow listing={listing} />}
    </div>
  );
}

// How many sales an estimate rests on, trait by trait, and how far estimates with that
// much behind them have typically been from the sale (hedonicModel.js evidenceFor).
function EvidenceLine({ evidence }) {
  const { sales, few, typicalMiss } = evidence;
  const count = ({ kind, name, n }) => `${n.toLocaleString('en-US')} ${kind === 'zone' ? `in ${name}` : kind === 'biome' ? `in B${name}` : `on L${name}`}`;
  return (
    <p className={`text-xs mt-1 ${few ? 'opacity-75' : 'opacity-55'}`}>
      {few ? 'few sales behind it' : 'sales behind it'}: {sales.map(count).join(', ')}.{' '}
      <MissLink>Typical miss: {Math.round(typicalMiss * 100)}%</MissLink>
    </p>
  );
}

function MissLink({ children }) {
  return (
    <a href="/methodology#accuracy" className="whitespace-nowrap" title="how far past estimates with this much behind them were from the sale price">
      {children}
    </a>
  );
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
    ? pricingV2.modelOn.toFixed(3)
    : `${pricingV2.modelOff.toFixed(3)} – ${pricingV2.modelOn.toFixed(3)}`;
  return (
    <>
      <p className="text-xs opacity-75 mt-1">
        {whole ? 'set by' : 'low end set by'} the highest WETH offer {where}: {pricingV2.offerFloor.toFixed(2)} WETH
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
        style={{ color: '#7dd3a0' }}
      >
        {listing.price.toFixed(3)} {listing.currency} ↗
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
      Built with enthusiasm by{' '}
      <a href="https://x.com/TerraformsOTC" target="_blank" rel="noopener noreferrer">
        TerraformsOTC
      </a>
      {' '}and Claude. Want help buying or selling a parcel? Contact{' '}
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
    <span className="text-xs px-1" style={{ color, border: `1px solid ${color}`, opacity }}>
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
  if (mag < 0.05) return 'rgba(232,232,232,0.5)';
  if (sig < 0) {
    if (mag >= 0.4) return '#4ade80';
    if (mag >= 0.2) return '#86efac';
    return '#d1fae5';
  }
  if (mag >= 0.4) return '#f87171';
  if (mag >= 0.2) return '#fca5a5';
  return '#fecaca';
}

export const CATEGORY_COLORS = {
  Mythical: '#ffe401',
  Rare: '#84488b',
  Premium: '#b0d6fa',
  'Uncommon': '#7ffcc4',
  Floor: 'inherit',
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
    <span className="text-xs px-1" style={{ color: config.color, border: `1px solid ${config.color}`, opacity }}>
      {config.label}
    </span>
  );
}

// Shared badge stack — renders all applicable special badges for a parcel.
// Used in ParcelResult (special + standard views) and WalletView (card grid).
export function AutoBadgeStack({ traits, opacity = 0.85 }) {
  const { mode, specialType, biome, level, zone, chroma, isOneOfOne, isGodmode, isS0, isLith0like, isGm, mysteryOutlier, mysteryValue } = traits;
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
      {level === 1                                      && <SpecialBadge type="Basement" opacity={opacity} />}
      {level === 20                                     && <SpecialBadge type="Penthouse" opacity={opacity} />}
    </>
  );
}

export function hasBadges(traits) {
  const { mode, specialType, biome, level, zone, chroma, isOneOfOne, isGodmode, isS0, isLith0like, isGm, mysteryValue } = traits;
  const isTerrain = mode === 'Terrain';
  return isGodmode
    || isOneOfOne
    || isS0
    || (biome === 0 && specialType !== 'Lith0')
    || isLith0like
    || isGm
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
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <span className="text-sm opacity-65">{label}</span>
      <div className="flex items-center gap-2">
        <span className="text-sm">{value}</span>
        {category && category !== 'Floor' && (
          <span className="text-xs px-1" style={{ color, border: `1px solid ${color}`, opacity: 0.85 }}>
            {category}
          </span>
        )}
      </div>
    </div>
  );
}

export function SimpleRow({ label, value }) {
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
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
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <span className="text-sm" style={{ opacity: accent ? 0.8 : 0.5 }}>???</span>
      <div className="flex items-center gap-2">
        <span className="text-sm" style={{ opacity: accent ? 1 : 0.5 }}>{value.toLocaleString('en-US')}</span>
        {accent && (
          <span className="text-xs px-1" style={{ color: accent, border: `1px solid ${accent}`, opacity: 0.85 }}>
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

// Stacked L / Z / B / C property block used in both feed tables. Trait values are
// tinted by rarity category (zone/biome/level); special + auto badges (godmode,
// plague, basement, biome0, …) — and the mystery outlier flag for listings —
// wrap underneath so no rarity signal is lost in the compact layout.
// position, antennaOn and showMode are for the sales table, which says what the sales
// bot's post says: "17 at {2, 7}", "Daydream Flow [A]". An origin has its own badge.
export function PropertyStack({ traits, pricing, showMystery = false, opacity = 0.85, position = null, antennaOn = false, showMode = false }) {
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
        <Row k="C">{showMode && mode && !mode.startsWith('Origin') ? `${mode} ` : ''}{chroma || 'Flow'}{antennaOn && <span title="antenna on"> [A]</span>}</Row>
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
