'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Header from '@/components/Header';
import ParcelArt from '@/components/ParcelArt';
import { EthIcon, Footer, connectAndRedirect, parcelImage } from '@/components/shared';
import sealed from './sealed.json';

// Password-locked page. The repo is public, so all this page ships is
// sealed.json: AES-256-GCM under a key derived from the password with
// PBKDF2-SHA-256 (sealed.iterations rounds), sealed offline. Nothing readable
// about what it holds is in this file or anywhere in the repo.
//
// The derived key (not the password) is kept in sessionStorage, so a reload in
// the same tab stays open; a re-seal changes the salt and the old key simply
// stops working.

const KEY_STORE = 'bundles:key';
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (u8) => btoa(String.fromCharCode(...u8));

async function keyFromPassword(password) {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(sealed.salt), iterations: sealed.iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    true,
    ['decrypt'],
  );
}

async function unseal(key) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(sealed.iv) }, key, fromB64(sealed.ct),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

const eth = (n, digits) => (
  <span className="inline-flex items-center gap-1 whitespace-nowrap">
    <EthIcon width={8} height={13} />
    {n.toFixed(digits)}
  </span>
);

const traitLine = (p) => `${p.zone}/B${p.biome}/${p.chroma}/L${p.level}`;

const byEstimate = (parcels) => (a, b) => parcels[b].est - parcels[a].est || a - b;

const GAP_X = 16;
const TILE_W = 190;

// Two across on a phone, measured from the gallery itself (the site's rem is
// 16.8px, so padding in rem doesn't add up to round pixels); a fixed width on
// anything wider, so the art keeps its scale as the rows wrap.
function useTileWidth(ref) {
  const [w, setW] = useState(TILE_W);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const fit = () => {
      // Fractional width: clientWidth rounds 339.6 up to 340, and two tiles
      // sized from the rounded figure wrap onto separate rows.
      const cw = el.getBoundingClientRect().width;
      setW(cw < 2 * TILE_W + GAP_X ? Math.floor((cw - GAP_X) / 2) : TILE_W);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

function Unlock({ onOpen }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setWrong(false);
    try {
      const key = await keyFromPassword(password.trim());
      const data = await unseal(key);
      try {
        const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
        sessionStorage.setItem(KEY_STORE, toB64(raw));
      } catch { /* private mode: it just asks again next time */ }
      onOpen(data);
    } catch {
      setWrong(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 w-full max-w-xs mt-16">
      <input
        type="password"
        value={password}
        onChange={(e) => { setPassword(e.target.value); setWrong(false); }}
        placeholder="password"
        autoComplete="current-password"
        autoFocus
        aria-label="Password"
        className="bg-transparent px-3 py-2 text-base outline-none"
        style={{ border: '1px solid var(--border-color)', color: 'inherit', fontFamily: 'inherit' }}
      />
      <button type="submit" className="btn-primary px-3 py-2 text-sm" disabled={busy}>
        {busy ? '[opening…]' : '[open]'}
      </button>
      {wrong && <p className="text-sm m-0" style={{ color: '#f87171' }}>Wrong password.</p>}
    </form>
  );
}

function Tile({ id, p, others, width, onZoom }) {
  return (
    <div style={{ width, minWidth: 0, flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => onZoom(id)}
        aria-label={`Parcel ${id}, open`}
        className="block p-0 m-0 bg-transparent border-none cursor-pointer"
      >
        <ParcelArt tokenId={id} width={width} height={Math.round((width * 400) / 277)} style={{ border: 'none' }} />
      </button>
      <div className="flex justify-between items-center mt-1 text-sm">
        <a href={`/?token=${id}`} target="_blank" rel="noopener noreferrer">{id}</a>
        {eth(p.est, 3)}
      </div>
      <p className="text-xs opacity-75 mt-0.5 mb-0" style={{ overflowWrap: 'anywhere' }}>{traitLine(p)}</p>
      {p.notes.length > 0 && <p className="text-xs mt-0.5 mb-0">{p.notes.join(' · ')}</p>}
      {others.length > 0 && <p className="text-xs opacity-45 mt-0.5 mb-0">also in {others.join(', ')}</p>}
    </div>
  );
}

function BundleView({ bundle, data, memberOf, onZoom }) {
  const gallery = useRef(null);
  const width = useTileWidth(gallery);
  const ids = useMemo(() => [...bundle.tokens].sort(byEstimate(data.parcels)), [bundle, data]);
  const total = ids.reduce((s, id) => s + data.parcels[id].est, 0);

  return (
    <section>
      <div className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
        <h1 className="text-xl md:text-2xl font-normal m-0">{bundle.label} · {bundle.name}</h1>
        <div className="text-xl md:text-2xl">
          <span className="text-sm opacity-50 mr-3">quote</span>
          {eth(bundle.quote, bundle.quote % 1 ? 1 : 0)}
        </div>
      </div>
      <p className="text-sm opacity-60 mt-1 mb-0">
        {ids.length} parcels · estimates total {eth(total, 2)}
      </p>
      <div className="max-w-2xl mt-5 text-sm leading-relaxed space-y-3">
        {bundle.blurb.map((para, i) => (
          <p key={i} className={`m-0 ${i === 0 ? '' : 'opacity-75'}`}>{para}</p>
        ))}
      </div>
      <div ref={gallery} className="flex flex-wrap mt-8" style={{ columnGap: GAP_X, rowGap: 24 }}>
        {ids.map((id) => (
          <Tile
            key={id}
            id={id}
            p={data.parcels[id]}
            others={memberOf[id].filter((l) => l !== bundle.label)}
            width={width}
            onZoom={(tid) => onZoom(tid, ids)}
          />
        ))}
      </div>
    </section>
  );
}

function Compare({ data, memberOf, onZoom }) {
  const [sort, setSort] = useState('estimate');
  const ids = useMemo(() => {
    const all = Object.keys(data.parcels).map(Number).sort(byEstimate(data.parcels));
    if (sort === 'bundles') all.sort((a, b) => memberOf[b].length - memberOf[a].length);
    return all;
  }, [data, memberOf, sort]);
  const cell = 'py-1.5 px-2 text-left font-normal';

  return (
    <section>
      <div className="flex gap-4 text-sm mb-4">
        <span className="opacity-50">sort</span>
        {['estimate', 'bundles'].map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setSort(s)}
            className={`bg-transparent border-none p-0 cursor-pointer font-inherit text-sm switch-option-link ${sort === s ? 'switch-option-link--selected' : 'switch-option-link--unselected'}`}
            style={{ color: 'inherit' }}
          >
            [{s}]
          </button>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="text-sm w-full" style={{ borderCollapse: 'collapse', minWidth: 640 }}>
          <thead>
            <tr className="opacity-50 text-xs" style={{ borderBottom: '1px solid var(--border-color)' }}>
              <th className={cell}>parcel</th>
              <th className={cell}>traits</th>
              <th className={cell} />
              <th className={`${cell} text-right`}>estimate</th>
              {data.bundles.map((b) => <th key={b.label} className={`${cell} text-center`}>{b.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {ids.map((id) => {
              const p = data.parcels[id];
              return (
                <tr
                  key={id}
                  onClick={() => onZoom(id, ids)}
                  className="cursor-pointer hover:bg-white/5"
                  style={{ borderBottom: '1px solid rgba(232,232,232,0.06)' }}
                >
                  <td className={cell}>
                    <span className="inline-flex items-center gap-2">
                      <img src={parcelImage(id)} alt="" width={21} height={30} loading="lazy" style={{ display: 'block' }} />
                      {id}
                    </span>
                  </td>
                  <td className={`${cell} opacity-75 whitespace-nowrap`}>{traitLine(p)}</td>
                  <td className={`${cell} text-xs`}>{p.notes.join(' · ')}</td>
                  <td className={`${cell} text-right`}>{p.est.toFixed(3)}</td>
                  {data.bundles.map((b) => (
                    <td key={b.label} className={`${cell} text-center`}>
                      {memberOf[id].includes(b.label) ? '●' : <span className="opacity-20">·</span>}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="opacity-60" style={{ borderTop: '1px solid var(--border-color)' }}>
              <td className={cell} colSpan={4}>parcels</td>
              {data.bundles.map((b) => <td key={b.label} className={`${cell} text-center`}>{b.tokens.length}</td>)}
            </tr>
            <tr>
              <td className={cell} colSpan={4}>quote (ETH)</td>
              {data.bundles.map((b) => <td key={b.label} className={`${cell} text-center`}>{b.quote}</td>)}
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

// The Hypercastle's levels are square grids; side length per level, 1 to 20.
// Fixed at deploy (they sum to the 11,104 parcels), so a constant, not data.
const LEVEL_SIDES = [4, 8, 8, 16, 16, 24, 24, 24, 16, 32, 32, 16, 48, 48, 24, 24, 16, 8, 8, 4];
const WIDEST = Math.max(...LEVEL_SIDES);

// The castle from the side: each level a row of squares, one per x column,
// centred like the stacked plates of the real structure. A square lights up
// where a parcel in the bundles stands in that column.
function Castle({ data, caption, onZoom }) {
  const [hover, setHover] = useState(null);
  const ids = useMemo(() => Object.keys(data.parcels).map(Number).sort((a, b) => (
    data.parcels[b].level - data.parcels[a].level || data.parcels[a].x - data.parcels[b].x || a - b
  )), [data]);
  const cells = useMemo(() => {
    const m = new Map();
    for (const id of ids) {
      const { level, x } = data.parcels[id];
      const k = `${level}:${x}`;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(id);
    }
    return m;
  }, [ids, data]);

  const CELL = 10;
  const STEP = 12;
  const ROW = 15;
  const LABEL = 34;
  const width = LABEL + WIDEST * STEP;
  const height = LEVEL_SIDES.length * ROW;
  const shown = hover && cells.get(hover);

  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" style={{ maxWidth: width, display: 'block' }} role="img" aria-label="The Hypercastle from the side">
        {LEVEL_SIDES.map((side, i) => {
          const level = i + 1;
          const y = (LEVEL_SIDES.length - level) * ROW;
          const left = LABEL + ((WIDEST - side) / 2) * STEP;
          return (
            <g key={level}>
              <text x={0} y={y + CELL - 1} fontSize={9} fill="currentColor" opacity={0.4} fontFamily="inherit">L{level}</text>
              {Array.from({ length: side }, (_, x) => {
                const k = `${level}:${x}`;
                const here = cells.get(k);
                return (
                  <rect
                    key={x}
                    x={left + x * STEP}
                    y={y}
                    width={CELL}
                    height={CELL}
                    fill={here ? '#e8e8e8' : 'rgba(232,232,232,0.1)'}
                    opacity={here && hover && hover !== k ? 0.55 : 1}
                    style={here ? { cursor: 'pointer' } : undefined}
                    onMouseEnter={here ? () => setHover(k) : undefined}
                    onMouseLeave={here ? () => setHover(null) : undefined}
                    onClick={here ? () => onZoom(here[0], ids) : undefined}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
      <figcaption className="text-xs mt-3 opacity-60 min-h-[2.5em]">
        {shown
          ? shown.map((id) => `${id} ${traitLine(data.parcels[id])}`).join(' · ')
          : caption}
      </figcaption>
    </figure>
  );
}

// A parcel running live at a fixed spot on the page. tokenHTML has no
// responsive layout of its own (see ParcelArt), so it renders at its native
// 277x400 and is scaled to the box, rather than stretched by the frame.
function LiveParcel({ tokenId }) {
  const box = useRef(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    const fit = () => setScale(el.getBoundingClientRect().width / 277);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} className="relative w-full overflow-hidden" style={{ aspectRatio: '277 / 400' }}>
      <span className="absolute inset-0 bg-placeholder animate-pulse" />
      <iframe
        src={`https://tokens.mathcastles.xyz/terraforms/token-html/${tokenId}`}
        title={`Parcel ${tokenId}`}
        scrolling="no"
        sandbox="allow-scripts"
        style={{
          position: 'absolute', top: 0, left: 0, width: 277, height: 400, border: 'none', display: 'block',
          transform: `scale(${scale})`, transformOrigin: 'top left',
        }}
      />
    </div>
  );
}

function Welcome({ data, onEnter, onZoom }) {
  const w = data.welcome;
  return (
    <section className="flex flex-col md:flex-row gap-10 md:gap-14 items-start">
      <div className="min-w-0 flex-1 max-w-2xl">
        <h1 className="text-xl md:text-2xl font-normal mt-0 mb-6">{w.title}</h1>
        <div className="text-sm leading-relaxed space-y-4">
          {w.paragraphs.map((para, i) => <p key={i} className="m-0">{para}</p>)}
        </div>
        <div className="mt-10">
          <Castle data={data} caption={w.castleCaption} onZoom={onZoom} />
        </div>
        <button type="button" onClick={onEnter} className="btn-primary px-4 py-2 text-sm mt-10">
          [see the bundles]
        </button>
      </div>
      <figure className="m-0 order-first md:order-none w-[220px] md:w-[300px] shrink-0">
        <LiveParcel tokenId={w.hero} />
        <figcaption className="text-xs mt-2 opacity-60">{w.heroCaption}</figcaption>
      </figure>
    </section>
  );
}

// The live animation, large, over the page. The same frame ParcelResult and the
// wallet zoom use; arrows step through whichever list it was opened from.
function Zoom({ ids, index, data, memberOf, onMove, onClose }) {
  const id = ids[index];
  const p = data.parcels[id];

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') onMove(1);
      else if (e.key === 'ArrowLeft') onMove(-1);
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose, onMove]);

  const link = 'bg-transparent border-none cursor-pointer p-0 font-inherit text-sm opacity-70 hover:opacity-100';

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Parcel ${id}`}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 px-4"
      style={{ background: 'rgba(10, 10, 10, 0.94)' }}
    >
      <div
        className="relative"
        style={{ height: 'min(74vh, calc(80vw * 400 / 277))', aspectRatio: '277 / 400', maxWidth: '100%' }}
      >
        <span className="absolute inset-0 bg-placeholder animate-pulse" />
        <iframe
          key={id}
          src={`https://tokens.mathcastles.xyz/terraforms/token-html/${id}`}
          title={`Parcel ${id}`}
          scrolling="no"
          sandbox="allow-scripts"
          className="absolute inset-0 w-full h-full"
          style={{ border: 'none', display: 'block' }}
        />
      </div>
      <div className="flex flex-col items-center gap-1 text-sm" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <span>{id}</span>
          <span className="opacity-75">{traitLine(p)}</span>
          {eth(p.est, 3)}
        </div>
        {(p.notes.length > 0 || memberOf[id].length > 0) && (
          <div className="text-xs opacity-60">
            {[...p.notes, `in ${memberOf[id].join(', ')}`].join(' · ')}
          </div>
        )}
        <div className="flex items-center gap-4 mt-1">
          <button type="button" className={link} onClick={() => onMove(-1)} aria-label="Previous parcel">[‹]</button>
          <span className="text-xs opacity-50">{index + 1} / {ids.length}</span>
          <button type="button" className={link} onClick={() => onMove(1)} aria-label="Next parcel">[›]</button>
          <a href={`/?token=${id}`} target="_blank" rel="noopener noreferrer" className="text-sm opacity-70 hover:opacity-100">[estimate ↗]</a>
          <button type="button" className={link} onClick={onClose}>[close]</button>
        </div>
      </div>
    </div>
  );
}

const COMPARE = 'compare';
const WELCOME = 'welcome';

export default function BundlesPage() {
  const [state, setState] = useState('checking');
  const [data, setData] = useState(null);
  const [tab, setTab] = useState(null);
  const [zoom, setZoom] = useState(null);

  const open = useCallback((d) => {
    setData(d);
    // Everyone lands on the welcome unless the link names a bundle.
    const want = decodeURIComponent(window.location.hash.slice(1));
    setTab(d.bundles.some((b) => b.label === want) || want === COMPARE ? want : WELCOME);
    setState('open');
  }, []);

  useEffect(() => {
    let raw = null;
    try { raw = sessionStorage.getItem(KEY_STORE); } catch { /* no storage */ }
    if (!raw || !globalThis.crypto?.subtle) { setState('locked'); return; }
    crypto.subtle.importKey('raw', fromB64(raw), 'AES-GCM', false, ['decrypt'])
      .then(unseal)
      .then(open)
      .catch(() => {
        try { sessionStorage.removeItem(KEY_STORE); } catch { /* ignore */ }
        setState('locked');
      });
  }, [open]);

  const memberOf = useMemo(() => {
    const m = {};
    if (!data) return m;
    for (const id of Object.keys(data.parcels)) m[id] = [];
    for (const b of data.bundles) for (const id of b.tokens) m[id].push(b.label);
    return m;
  }, [data]);

  const pick = (label) => {
    setTab(label);
    window.history.replaceState(null, '', `#${label}`);
    if (label === WELCOME || tab === WELCOME) window.scrollTo(0, 0);
  };

  const lock = () => {
    try { sessionStorage.removeItem(KEY_STORE); } catch { /* ignore */ }
    window.history.replaceState(null, '', window.location.pathname);
    setData(null);
    setState('locked');
  };

  const onZoom = useCallback((id, ids) => setZoom({ ids, index: ids.indexOf(id) }), []);
  const onMove = useCallback((step) => setZoom((z) => z && ({ ...z, index: (z.index + step + z.ids.length) % z.ids.length })), []);
  const onClose = useCallback(() => setZoom(null), []);

  const bundle = data?.bundles.find((b) => b.label === tab);
  const asOf = data && new Date(`${data.asOf}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });

  return (
    <div className="content-wrapper">
      <Header onConnect={connectAndRedirect} onDisconnect={() => {}} />
      <main className="flex-1 px-6">
        <div className="mb-8">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            <a href="/" className="no-underline opacity-60 hover:opacity-100">Estimate</a>
            <span> / </span>
            <span>[bundles]</span>
          </span>
        </div>

        {state === 'locked' && <Unlock onOpen={open} />}

        {state === 'open' && data && tab === WELCOME && (
          <Welcome data={data} onEnter={() => pick(data.bundles[0].label)} onZoom={onZoom} />
        )}

        {state === 'open' && data && tab !== WELCOME && (
          <>
            <nav className="flex flex-wrap gap-x-5 gap-y-2 text-sm mb-10">
              {[{ key: WELCOME, text: WELCOME }, ...data.bundles.map((b) => ({ key: b.label, text: `${b.label} ${b.tab}` })), { key: COMPARE, text: COMPARE }].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => pick(t.key)}
                  className={`bg-transparent border-none p-0 cursor-pointer font-inherit text-sm switch-option-link ${tab === t.key ? 'switch-option-link--selected' : 'switch-option-link--unselected'}`}
                  style={{ color: 'inherit' }}
                >
                  [{t.text}]
                </button>
              ))}
            </nav>

            {bundle && <BundleView bundle={bundle} data={data} memberOf={memberOf} onZoom={onZoom} />}
            {tab === COMPARE && <Compare data={data} memberOf={memberOf} onZoom={onZoom} />}

            <p className="text-xs opacity-45 mt-14 max-w-2xl">
              Quotes are indicative and for each bundle as a whole. Estimates are this site&apos;s, as of {asOf}, with the floor at {data.floor} ETH.{' '}
              <button type="button" onClick={lock} className="bg-transparent border-none p-0 cursor-pointer font-inherit text-xs underline" style={{ color: 'inherit' }}>
                lock
              </button>
            </p>
          </>
        )}
      </main>
      <Footer />
      {zoom && data && (
        <Zoom ids={zoom.ids} index={zoom.index} data={data} memberOf={memberOf} onMove={onMove} onClose={onClose} />
      )}
    </div>
  );
}
