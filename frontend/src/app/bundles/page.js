'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ParcelArt from '@/components/ParcelArt';
import { EthIcon, parcelImage } from '@/components/shared';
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

// Up to two decimals, none that are only trailing zeros: 10.6, 13.25, 16.
const quoteDigits = (q) => {
  const s = q.toFixed(2);
  if (s.endsWith('00')) return 0;
  return s.endsWith('0') ? 1 : 2;
};

const traitLine = (p) => `${p.zone}/B${p.biome}/${p.chroma}/L${p.level}`;

const byEstimate = (parcels) => (a, b) => parcels[b].est - parcels[a].est || a - b;

const GAP_X = 16;
const TILE_MIN = 190;
const MAX_COLS = 6;

// The tiles fill the gallery's width: as many columns as fit at TILE_MIN or
// wider, at most six (the maintainer, 2026-12-08), at least two on a phone. Measured
// from the gallery itself (the site's rem is 16.8px, so padding in rem doesn't
// add up to round pixels).
function useTileWidth(ref) {
  const [w, setW] = useState(TILE_MIN);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const fit = () => {
      // Fractional width: clientWidth rounds 339.6 up to 340, and two tiles
      // sized from the rounded figure wrap onto separate rows.
      const cw = el.getBoundingClientRect().width;
      const cols = Math.min(MAX_COLS, Math.max(2, Math.floor((cw + GAP_X) / (TILE_MIN + GAP_X))));
      setW(Math.floor((cw - (cols - 1) * GAP_X) / cols));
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

function Tile({ id, p, width, onZoom, onPick, picked }) {
  return (
    <div
      style={{
        width, minWidth: 0, flexShrink: 0,
        outline: picked ? '2px solid rgba(232,232,232,0.9)' : onPick ? '1px solid transparent' : undefined,
        outlineOffset: 6,
      }}
    >
      <button
        type="button"
        onClick={() => (onPick ? onPick(id) : onZoom(id))}
        aria-label={onPick ? `Parcel ${id}, ${picked ? 'remove from' : 'add to'} your bundle` : `Parcel ${id}, open`}
        aria-pressed={onPick ? picked : undefined}
        className="block p-0 m-0 bg-transparent border-none cursor-pointer"
      >
        <ParcelArt tokenId={id} width={width} height={Math.round((width * 400) / 277)} style={{ border: 'none' }} />
      </button>
      <div className="flex justify-between items-center mt-1 text-sm">
        <a href={`/?token=${id}`} target="_blank" rel="noopener noreferrer">{id}</a>
        {eth(p.est, 2)}
      </div>
      <p className="text-xs opacity-75 mt-0.5 mb-0" style={{ overflowWrap: 'anywhere' }}>
        {traitLine(p)}
        {onPick && (
          <>
            {' '}
            <button type="button" onClick={() => onZoom(id)} className="bg-transparent border-none p-0 cursor-pointer font-inherit text-xs" style={{ color: 'inherit' }}>[view]</button>
          </>
        )}
      </p>
    </div>
  );
}

const saleText = (sale) => `The last ${sale.type}, #${sale.token}, sold for ${sale.price} ETH on ${sale.date}.`;

function ParcelRefs({ ids, onOpen }) {
  return ids.map((id, i) => (
    <span key={id}>
      {i > 0 && (i === ids.length - 1 ? ' and ' : ', ')}
      <button
        type="button"
        onClick={() => onOpen(id)}
        className="bg-transparent border-none p-0 cursor-pointer font-inherit underline underline-offset-2"
        style={{ color: 'inherit', fontSize: 'inherit' }}
      >
        #{id}
      </button>
    </span>
  ));
}

function BundleView({ bundle, data, onZoom }) {
  const gallery = useRef(null);
  const width = useTileWidth(gallery);
  const ids = useMemo(() => [...bundle.tokens].sort(byEstimate(data.parcels)), [bundle, data]);
  const open = (id) => onZoom(id, ids);
  const { lead, points, rest } = bundle.blurb;

  return (
    <section>
      <div className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
        <h1 className="text-xl md:text-2xl font-normal m-0">{bundle.label} · {bundle.name}</h1>
        <div className="text-xl md:text-2xl">
          <span className="text-sm opacity-50 mr-3">quote</span>
          {eth(bundle.quote, quoteDigits(bundle.quote))}
        </div>
      </div>
      <p className="text-sm opacity-60 mt-1 mb-0">{ids.length} parcels</p>
      <div className="mt-5 text-sm leading-relaxed space-y-3">
        <p className="m-0">{lead}</p>
        {rest?.intro && <p className="m-0 opacity-75">{rest.intro}</p>}
      </div>
      <div ref={gallery} className="flex flex-wrap mt-8" style={{ columnGap: GAP_X, rowGap: 24 }}>
        {ids.map((id) => (
          <Tile key={id} id={id} p={data.parcels[id]} width={width} onZoom={open} />
        ))}
      </div>
      <h2 className="text-base font-normal mt-12 mb-0">Parcel Notes</h2>
      <ul className="list-none p-0 m-0 mt-3 space-y-1.5 text-xs leading-relaxed">
        {points.map((pt) => (
          <li key={pt.ids.join('-')} className="pl-4 relative">
            <span className="absolute left-0 opacity-50">·</span>
            <ParcelRefs ids={pt.ids} onOpen={open} /> {pt.text}{' '}
            <span className="opacity-60">{saleText(pt.sale)}</span>
          </li>
        ))}
        {rest?.rows.map(({ id, sale }) => (
          <li key={id} className="pl-4 relative">
            <span className="absolute left-0 opacity-50">·</span>
            <ParcelRefs ids={[id]} onOpen={open} />{' '}
            <span className="opacity-75">{traitLine(data.parcels[id])}</span>
            <span className="opacity-60">: last {sale.type}, #{sale.token}, {sale.price} ETH on {sale.date}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Compare({ data, memberOf, onZoom }) {
  const [sort, setSort] = useState('estimate');
  const ids = useMemo(() => {
    const all = Object.keys(data.parcels).filter((id) => memberOf[id].length).map(Number).sort(byEstimate(data.parcels));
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
              <th className={cell}>special attribute</th>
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
                      <img src={parcelImage(id)} alt="" width={42} height={60} loading="lazy" style={{ display: 'block' }} />
                      {id}
                    </span>
                  </td>
                  <td className={`${cell} opacity-75 whitespace-nowrap`}>{traitLine(p)}</td>
                  <td className={`${cell} text-xs`}>{p.notes.join(' · ')}</td>
                  <td className={`${cell} text-right`}>{p.est.toFixed(2)}</td>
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

// The buyer's own bundle (the maintainer, 2026-12-11): any parcel left in the seller's
// wallets, picked one by one. The quote is the parcels' values together, on the
// tiles' basis, with the same factor and rounding as the bundles' quotes
// (nearest step; a tie goes up). The pick survives a reload in this tab.
const PICK_STORE = 'bundles:pick';

function customQuote(sum, factor, steps) {
  const x = Math.round(sum * factor * 10000) / 10000;
  const whole = Math.floor(x);
  const grid = [...steps, 1].map((f) => whole + f);
  const best = grid.reduce((b, g) => {
    const d = Math.abs(g - x) - Math.abs(b - x);
    return d < -1e-9 || (Math.abs(d) <= 1e-9 && g > b) ? g : b;
  });
  return Math.round(best * 100) / 100;
}

function BuildYourOwn({ data, memberOf, onZoom }) {
  const { custom } = data;
  const ids = useMemo(() => [...custom.tokens].sort(byEstimate(data.parcels)), [custom, data]);
  const [picked, setPicked] = useState(() => new Set());
  const [copied, setCopied] = useState(false);
  const [view, setView] = useState('cards');
  const gallery = useRef(null);
  const width = useTileWidth(gallery);

  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(PICK_STORE) || '[]');
      setPicked(new Set(saved.filter((id) => custom.tokens.includes(id))));
    } catch { /* no storage */ }
  }, [custom]);

  const save = (next) => {
    setPicked(next);
    setCopied(false);
    try { sessionStorage.setItem(PICK_STORE, JSON.stringify([...next])); } catch { /* ignore */ }
  };
  const toggle = (id) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id); else next.add(id);
    save(next);
  };

  const chosen = ids.filter((id) => picked.has(id));
  const quote = chosen.length
    ? customQuote(chosen.reduce((s, id) => s + data.parcels[id].est, 0), custom.factor, custom.steps)
    : null;
  const summary = `${custom.name}: ${chosen.map((id) => `#${id}`).join(', ')} (${chosen.length} parcels), quote ${quote} ETH`;
  const copy = () => {
    navigator.clipboard?.writeText(summary).then(() => setCopied(true)).catch(() => {});
  };
  const cell = 'py-1.5 px-2 text-left font-normal';

  const all = chosen.length === ids.length;
  const viewLink = (v) => `bg-transparent border-none p-0 cursor-pointer font-inherit text-sm switch-option-link ${view === v ? 'switch-option-link--selected' : 'switch-option-link--unselected'}`;

  return (
    <section>
      {/* The quote stays in view while they pick down a long page. */}
      <div className="sticky top-0 z-10 bg-primary pt-2 pb-3" style={{ borderBottom: '1px solid rgba(232,232,232,0.08)' }}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
          <h1 className="text-xl md:text-2xl font-normal m-0">{custom.name}</h1>
          <div className="text-xl md:text-2xl">
            <span className="text-sm opacity-50 mr-3">quote</span>
            {quote == null ? <span className="opacity-40">–</span> : eth(quote, quoteDigits(quote))}
          </div>
        </div>
        <p className="text-sm opacity-60 mt-1 mb-0">
          {chosen.length} of {ids.length} parcels picked
          {' · '}
          <button type="button" onClick={() => save(all ? new Set() : new Set(ids))} className="bg-transparent border-none p-0 cursor-pointer font-inherit text-sm" style={{ color: 'inherit' }}>{all ? '[clear]' : '[select all]'}</button>
          {chosen.length > 0 && !all && (
            <>
              {' · '}
              <button type="button" onClick={() => save(new Set())} className="bg-transparent border-none p-0 cursor-pointer font-inherit text-sm" style={{ color: 'inherit' }}>[clear]</button>
            </>
          )}
          {chosen.length > 0 && (
            <>
              {' · '}
              <button type="button" onClick={copy} className="bg-transparent border-none p-0 cursor-pointer font-inherit text-sm" style={{ color: 'inherit' }}>{copied ? '[copied]' : '[copy the list]'}</button>
            </>
          )}
        </p>
      </div>
      {custom.lead && <p className="mt-5 mb-0 text-sm leading-relaxed">{custom.lead}</p>}
      <div className="flex gap-4 text-sm mt-5">
        <button type="button" onClick={() => setView('cards')} className={viewLink('cards')} style={{ color: 'inherit' }}>[cards]</button>
        <button type="button" onClick={() => setView('list')} className={viewLink('list')} style={{ color: 'inherit' }}>[pick from a list]</button>
      </div>
      {/* Kept mounted (hidden in the list view) so its width stays measured. */}
      <div ref={gallery} className="flex-wrap mt-8" style={{ display: view === 'cards' ? 'flex' : 'none', columnGap: GAP_X, rowGap: 28 }}>
        {ids.map((id) => (
          <Tile key={id} id={id} p={data.parcels[id]} width={width} onZoom={(z) => onZoom(z, ids)} onPick={toggle} picked={picked.has(id)} />
        ))}
      </div>
      {view === 'list' && (
      <div className="overflow-x-auto mt-8">
        <table className="text-sm w-full" style={{ borderCollapse: 'collapse', minWidth: 640 }}>
          <thead>
            <tr className="opacity-50 text-xs" style={{ borderBottom: '1px solid var(--border-color)' }}>
              <th className={cell}>pick</th>
              <th className={cell}>parcel</th>
              <th className={cell}>traits</th>
              <th className={cell}>special attribute</th>
              <th className={`${cell} text-right`}>estimate</th>
              <th className={cell}>in bundles</th>
            </tr>
          </thead>
          <tbody>
            {ids.map((id) => {
              const p = data.parcels[id];
              const on = picked.has(id);
              return (
                <tr
                  key={id}
                  onClick={() => toggle(id)}
                  aria-selected={on}
                  className="cursor-pointer hover:bg-white/5"
                  style={{ borderBottom: '1px solid rgba(232,232,232,0.06)', background: on ? 'rgba(232,232,232,0.08)' : undefined }}
                >
                  <td className={cell}>{on ? '[x]' : <span className="opacity-40">[ ]</span>}</td>
                  <td className={cell}>
                    <span className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onZoom(id, ids); }}
                        aria-label={`Parcel ${id}, open`}
                        className="block p-0 m-0 bg-transparent border-none cursor-pointer"
                      >
                        <img src={parcelImage(id)} alt="" width={42} height={60} loading="lazy" style={{ display: 'block' }} />
                      </button>
                      {id}
                    </span>
                  </td>
                  <td className={`${cell} opacity-75 whitespace-nowrap`}>{traitLine(p)}</td>
                  <td className={`${cell} text-xs`}>{p.notes.join(' · ')}</td>
                  <td className={`${cell} text-right`}>{p.est.toFixed(2)}</td>
                  <td className={`${cell} text-xs opacity-60`}>{memberOf[id].join(' ')}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </section>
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

const clock = (t) => (Number.isFinite(t) ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}` : '0:00');

// The artist's voice: an audio clip with its credit and transcript. The clip
// ships encrypted beside the page (public/bundles/voice.bin) under a key that
// only the sealed payload holds; it is fetched and decrypted after the unlock
// and played from a blob: URL.
function Voice({ v }) {
  const audio = useRef(null);
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(0);
  const [showText, setShowText] = useState(false);

  useEffect(() => {
    let url = null;
    let live = true;
    (async () => {
      try {
        const res = await fetch(v.src);
        if (!res.ok) throw new Error(String(res.status));
        const key = await crypto.subtle.importKey('raw', fromB64(v.key), 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(v.iv) }, key, await res.arrayBuffer());
        url = URL.createObjectURL(new Blob([plain], { type: v.type }));
        if (live) setSrc(url);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [v]);

  const toggle = () => {
    const a = audio.current;
    if (!a) return;
    if (a.paused) a.play(); else a.pause();
  };
  const btn = 'bg-transparent border-none p-0 cursor-pointer font-inherit text-sm';

  return (
    <section className="mt-12 pt-6" style={{ borderTop: '1px solid rgba(232,232,232,0.12)' }}>
      <h2 className="text-base font-normal m-0">{v.title}</h2>
      <p className="text-xs opacity-75 mt-2 mb-0">{v.speaker}</p>
      <p className="text-xs opacity-60 mt-1 mb-0">
        {v.context}{' '}
        <a href={v.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">[talk ↗]</a>
      </p>
      {src && (
        <audio
          ref={audio}
          src={src}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => setT(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => setDur(e.currentTarget.duration)}
        />
      )}
      <div className="flex items-center gap-4 mt-4 text-sm">
        <button type="button" className={btn} style={{ color: 'inherit' }} onClick={toggle} disabled={!src} aria-label={playing ? 'Pause' : 'Play'}>
          {failed ? '[audio unavailable]' : !src ? '[loading…]' : playing ? '[pause]' : '[play]'}
        </button>
        <input
          type="range"
          min={0}
          max={dur || 0}
          step={0.1}
          value={t}
          disabled={!src}
          onChange={(e) => { if (audio.current) audio.current.currentTime = Number(e.target.value); }}
          aria-label="Position"
          className="flex-1 min-w-0"
          style={{ accentColor: '#e8e8e8', maxWidth: 360 }}
        />
        <span className="text-xs opacity-60 whitespace-nowrap">{clock(t)} / {clock(dur)}</span>
      </div>
      <button type="button" className={`${btn} text-xs opacity-75 mt-4 underline underline-offset-2`} style={{ color: 'inherit' }} onClick={() => setShowText((x) => !x)} aria-expanded={showText}>
        {showText ? 'Hide transcript' : 'Read transcript'}
      </button>
      {showText && (
        <div className="text-sm leading-relaxed space-y-3 mt-3 opacity-90">
          {v.transcript.map((para, i) => <p key={i} className="m-0">{para}</p>)}
          <p className="text-xs opacity-60 m-0">{v.note}</p>
        </div>
      )}
    </section>
  );
}

// Each name in `links` becomes a link wherever it appears as a whole word.
function linked(text, links) {
  const names = Object.keys(links || {});
  if (!names.length) return text;
  const esc = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?<![\\w,.])(${esc.join('|')})(?!\\w|[,.]\\d)`, 'g');
  return text.split(re).map((part, i) => (i % 2
    ? <a key={i} href={links[part]} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{part}</a>
    : part));
}

// Beside the welcome text, the parcel is as tall as the paragraphs. Its width
// sets the text's width and so the text's height, so this finds the narrowest
// width at which the parcel reaches the text's bottom, in one pass; it re-runs
// only when the page's width changes (or the font loads), never on its own
// result. The note sits below the parcel (the maintainer, 2026-12-08).
function useHeroBeside(textRef, figRef, rowRef) {
  useLayoutEffect(() => {
    const text = textRef.current;
    const fig = figRef.current;
    const row = rowRef.current;
    if (!text || !fig || !row) return undefined;
    const wide = window.matchMedia('(min-width: 768px)');
    let lastRowWidth = -1;
    const fit = (force) => {
      const rw = row.getBoundingClientRect().width;
      if (!force && Math.abs(rw - lastRowWidth) < 0.5) return;
      lastRowWidth = rw;
      if (!wide.matches) { fig.style.width = ''; return; }
      // How far the parcel runs past the text at a given width. Widen in
      // steps while it doesn't, then halve the last step. The cap keeps the
      // text column from being squeezed on narrow windows.
      const over = (w) => {
        fig.style.width = `${w}px`;
        return fig.firstElementChild.getBoundingClientRect().height - text.getBoundingClientRect().height;
      };
      const cap = Math.min(600, rw * 0.4);
      let lo = 180;
      if (over(lo) > 0) return;
      while (lo < cap) {
        let hi = Math.min(lo + 20, cap);
        if (over(hi) <= 0) { lo = hi; continue; }
        while (hi - lo > 0.5) {
          const mid = (lo + hi) / 2;
          if (over(mid) > 0) hi = mid; else lo = mid;
        }
        break;
      }
      over(lo);
    };
    fit(true);
    const ro = new ResizeObserver(() => fit(false));
    ro.observe(row);
    document.fonts?.ready.then(() => fit(true));
    return () => ro.disconnect();
  }, [textRef, figRef, rowRef]);
}

function Welcome({ data, onEnter }) {
  const w = data.welcome;
  const row = useRef(null);
  const text = useRef(null);
  const fig = useRef(null);
  useHeroBeside(text, fig, row);
  return (
    <section>
      <h1 className="text-xl md:text-2xl font-normal mt-0 mb-6">{w.title}</h1>
      <div ref={row} className="flex flex-col gap-8 md:flex-row md:gap-12 md:items-start">
        {/* Text size locked at text-sm (the maintainer, 2026-12-08): the parcel is sized to the text, never the other way. */}
        <div ref={text} className="min-w-0 flex-1 text-sm leading-relaxed space-y-4">
          {w.paragraphs.map((para, i) => <p key={i} className="m-0">{linked(para, w.links)}</p>)}
        </div>
        <figure ref={fig} className="m-0 w-[220px] shrink-0">
          <LiveParcel tokenId={w.hero} />
          <figcaption className="text-xs mt-2 opacity-60">
            {w.heroCaption}
            {w.heroNote && <span className="block mt-1">{linked(w.heroNote, w.heroNoteLinks)}</span>}
          </figcaption>
        </figure>
      </div>
      {w.voice && <Voice v={w.voice} />}
      <button type="button" onClick={onEnter} className="btn-primary px-4 py-2 text-sm mt-10">
        [see the bundles]
      </button>
    </section>
  );
}

// The live animation, large, over the page. The same frame ParcelResult and the
// wallet zoom use; arrows step through whichever list it was opened from.
function Zoom({ ids, index, data, onMove, onClose }) {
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
          {eth(p.est, 2)}
        </div>
        {p.notes.length > 0 && <div className="text-xs opacity-60">{p.notes.join(' · ')}</div>}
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
const CUSTOM = 'build';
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
    const known = d.bundles.some((b) => b.label === want) || want === COMPARE || (want === CUSTOM && d.custom);
    setTab(known ? want : WELCOME);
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

  const onZoom = useCallback((id, ids) => setZoom({ ids, index: ids.indexOf(id) }), []);
  const onMove = useCallback((step) => setZoom((z) => z && ({ ...z, index: (z.index + step + z.ids.length) % z.ids.length })), []);
  const onClose = useCallback(() => setZoom(null), []);

  const bundle = data?.bundles.find((b) => b.label === tab);
  const asOf = data && new Date(`${data.asOf}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });

  return (
    <div className="content-wrapper">
      {/* The site's name only: no menu or wallet on this page (the maintainer, 2026-12-08). */}
      <header className="z-10 px-6 py-4 md:py-6 md:mb-6 mb-3 bg-primary">
        <div className="flex items-center whitespace-nowrap" style={{ minHeight: '36px' }}>
          <a className="no-underline max-[359px]:text-sm" href="/">[terraform estimator]</a>
        </div>
      </header>
      <main className="flex-1 px-6">
        <div className="mb-8">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            {/* The page's name only, no "Estimate /" crumb, and the same before and
                after the unlock (the maintainer, 2026-12-08). */}
            <span>[private sale offer]</span>
          </span>
        </div>

        {state === 'locked' && <Unlock onOpen={open} />}

        {state === 'open' && data && tab === WELCOME && (
          <Welcome data={data} onEnter={() => pick(data.bundles[0].label)} />
        )}

        {state === 'open' && data && tab !== WELCOME && (
          <>
            <nav className="flex flex-wrap gap-x-5 gap-y-2 text-sm mb-10">
              {[{ key: WELCOME, text: WELCOME }, ...data.bundles.map((b) => ({ key: b.label, text: `${b.label} ${b.tab}` })), ...(data.custom ? [{ key: CUSTOM, text: data.custom.tab }] : []), { key: COMPARE, text: COMPARE }].map((t) => (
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

            {bundle && <BundleView bundle={bundle} data={data} onZoom={onZoom} />}
            {tab === CUSTOM && data.custom && <BuildYourOwn data={data} memberOf={memberOf} onZoom={onZoom} />}
            {tab === COMPARE && <Compare data={data} memberOf={memberOf} onZoom={onZoom} />}

          </>
        )}
      </main>
      {state === 'open' && data && (
        <footer className="px-6 mt-16 mb-6 text-xs">
          <div className="pt-5 opacity-60 space-y-1" style={{ borderTop: '1px solid rgba(232,232,232,0.25)' }}>
          {tab !== WELCOME && (
            <p className="m-0">
              Quotes are for each bundle as a whole, and for a bundle you build as a whole. Last sales are marketplace sales in ETH or WETH up to {asOf}.
            </p>
          )}
          {data.disclaimer?.length > 0 && <p className="m-0">{data.disclaimer.join(' ')}</p>}
          </div>
        </footer>
      )}
      {zoom && data && (
        <Zoom ids={zoom.ids} index={zoom.index} data={data} onMove={onMove} onClose={onClose} />
      )}
    </div>
  );
}
