'use client';

import { useState, useEffect, useMemo } from 'react';
import { API_URL, EthIcon, WalletLink } from './shared';
import ParcelThumb from './ParcelThumb';

const OPENSEA_BASE = 'https://opensea.io/assets/ethereum/0x4E1f41613c9084FdB9E34E11fAE9412427480e56';
const ETHERSCAN_TX = 'https://etherscan.io/tx/';
const PAGE_SIZE = 50;

const FILTERS = [
  ['all', 'all'],
  ['buy', 'buys'],
  ['sell', 'sells'],
  ['listing', 'listings'],
  ['offer', 'offers'],
  ['mint', 'mints'],
  ['transfer', 'transfers'],
];

const TYPE_STYLE = {
  buy:      { label: 'buy',      color: '#86efac', kind: 'good' },
  sell:     { label: 'sell',     color: '#fca5a5', kind: 'bad' },
  listing:  { label: 'listing',  color: '#93c5fd', kind: 'accent' },
  offer:    { label: 'offer',    color: '#f5c451', kind: 'warn' },
  mint:     { label: 'mint',     color: '#5eead4', kind: 'good' },
  transfer: { label: 'transfer', color: 'rgba(232,232,232,0.65)', kind: 'muted' },
};

function formatWhen(ts) {
  if (!ts) return '—';
  const secs = Math.floor(Date.now() / 1000) - Number(ts);
  if (!Number.isFinite(secs) || secs < 0) return '—';
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  if (secs < 30 * 86400) return `${Math.floor(secs / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function typeTag(e) {
  const base = TYPE_STYLE[e.type] || TYPE_STYLE.transfer;
  let label = base.label;
  if (e.type === 'transfer') {
    label = e.direction === 'in' ? 'transfer in' : e.direction === 'out' ? 'transfer out' : 'transfer';
  }
  return { label, color: base.color, kind: base.kind };
}

export default function WalletActivity({ address }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(PAGE_SIZE);

  async function load({ force = false } = {}) {
    if (!address) return;
    setLoading(true);
    setError(null);
    try {
      const url = `${API_URL}/wallet/${encodeURIComponent(address)}/activity${force ? '?refresh=1' : ''}`;
      const res = await fetch(url, force ? { cache: 'no-store' } : undefined);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load wallet activity.');
      setData(json);
    } catch (err) {
      setError(err.message || 'Failed to load wallet activity.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setFilter('all');
    setShown(PAGE_SIZE);
    setData(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  const filtered = useMemo(() => {
    const events = data?.events || [];
    if (filter === 'all') return events;
    return events.filter(e => e.type === filter);
  }, [data, filter]);

  const visible = filtered.slice(0, shown);
  const counts = data?.counts || {};

  if (loading && !data) {
    return (
      <div className="text-sm opacity-75">
        [loading terraforms activity...]
      </div>
    );
  }
  if (error && !data) {
    return <div className="text-sm opacity-70">[error: {error}]</div>;
  }
  if (!data) return null;

  return (
    <div style={{ opacity: loading ? 0.55 : 1 }}>
      <div className="mb-4 flex items-center justify-between gap-2 flex-wrap text-xs">
        <div className="flex items-center gap-1 flex-wrap">
          {FILTERS.map(([key, label]) => {
            const n = counts[key] ?? 0;
            const active = filter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => { setFilter(key); setShown(PAGE_SIZE); }}
                className={`btn-primary btn-sm text-xs${active ? '' : ' opacity-40'}`}
              >
                [{label}{n > 0 ? ` · ${n}` : ''}]
              </button>
            );
          })}
        </div>
        <button type="button" onClick={() => load({ force: true })} className="btn-primary btn-sm text-xs opacity-60 hover:opacity-100">
          [refresh]
        </button>
      </div>

      {data.warnings?.length > 0 && (
        <p className="mb-4 text-xs opacity-50">[{data.warnings.join(' · ')}]</p>
      )}
      {error && <p className="mb-4 text-xs opacity-70">[error: {error}]</p>}

      {visible.length === 0 ? (
        <p className="text-sm opacity-75">
          {filter === 'all' ? 'no terraforms activity found for this wallet.' : `no ${filter} activity found.`}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="text-sm border-collapse w-full sm:min-w-[600px]">
              <thead>
                <tr className="text-xs opacity-50 uppercase tracking-widest text-left">
                  <th className="pb-3 pr-4 font-normal w-[112px]">type</th>
                  <th className="pb-3 pr-4 font-normal">parcel</th>
                  <th className="pb-3 pr-4 font-normal w-[124px]">price</th>
                  <th className="pb-3 pr-4 font-normal hidden md:table-cell w-[160px]">counterparty</th>
                  <th className="pb-3 pr-4 font-normal hidden sm:table-cell w-[96px]">time</th>
                  <th className="pb-3 font-normal hidden sm:table-cell w-[72px]">link</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(e => <ActivityRow key={e.id} event={e} />)}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex items-center gap-3 text-xs">
            {visible.length < filtered.length && (
              <button
                type="button"
                className="btn-primary btn-sm text-xs"
                onClick={() => setShown(s => s + PAGE_SIZE)}
              >
                [load more]
              </button>
            )}
            <span className="opacity-40">
              showing {visible.length.toLocaleString('en-US')} of {filtered.length.toLocaleString('en-US')}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

function ActivityRow({ event: e }) {
  const { label, color, kind } = typeTag(e);
  const t = e.traits;
  const counterparty = e.type === 'buy' || (e.type === 'transfer' && e.direction === 'in')
    ? { prefix: 'from', address: e.from, ens: e.fromEns, openSea: e.fromOpenSea }
    : e.type === 'sell' || (e.type === 'transfer' && e.direction === 'out')
      ? { prefix: 'to', address: e.to, ens: e.toEns, openSea: e.toOpenSea }
      : null;

  return (
    <tr className="border-b" style={{ borderColor: 'var(--border-subtle)' }}>
      <td className="py-3 pr-4 align-middle whitespace-nowrap">
        <span
          className="text-xs px-1 est-badge"
          data-badge-kind={kind}
          style={{ '--std-color': color, opacity: 0.9 }}
        >
          {label}
        </span>
        {e.active && (
          <span className="ml-1.5 text-xs opacity-55">active</span>
        )}
      </td>
      <td className="py-3 pr-4 align-middle">
        {e.tokenId ? (
          <div className="flex items-center gap-3">
            <a href={`/?token=${e.tokenId}`} className="hidden sm:block shrink-0">
              <ParcelThumb tokenId={e.tokenId} width={42} height={60} />
            </a>
            <div className="min-w-0">
              <a href={`/?token=${e.tokenId}`} className="no-underline opacity-90">#{e.tokenId}</a>
              {t && (
                <p className="text-xs opacity-55 truncate">
                  {t.zone}/B{t.biome}/{t.chroma || 'Flow'}/L{t.level}/{t.mode || 'Terrain'}
                </p>
              )}
              {e.kind === 'bundle' && e.bundleWith?.length > 0 && (
                <p className="text-xs opacity-45">
                  bundle of {e.legs} with {e.bundleWith.slice(0, 3).map(id => `#${id}`).join(', ')}{e.bundleWith.length > 3 ? `, ${e.bundleWith.length - 3} more` : ''}
                </p>
              )}
            </div>
          </div>
        ) : (
          <span className="text-xs opacity-75">
            {e.scope === 'trait' ? `trait offer: ${e.scopeLabel}` : (e.scopeLabel || 'collection offer')}
          </span>
        )}
      </td>
      <td className="py-3 pr-4 align-middle whitespace-nowrap">
        {e.price != null ? (
          <>
            <span className="flex items-center gap-1">
              <EthIcon width={8} height={13} />
              {Number(e.price).toFixed(2)} {e.currency || 'ETH'}
            </span>
            {e.side && <span className="block text-xs opacity-45">take-{e.side}</span>}
          </>
        ) : (
          <span className="opacity-30">—</span>
        )}
      </td>
      <td className="py-3 pr-4 align-middle hidden md:table-cell text-xs">
        {counterparty?.address ? (
          <div className="overflow-hidden text-ellipsis whitespace-nowrap">
            <span className="opacity-40 mr-1">{counterparty.prefix}</span>
            <WalletLink address={counterparty.address} ens={counterparty.ens} openSea={counterparty.openSea} fit />
          </div>
        ) : (
          <span className="opacity-30">—</span>
        )}
      </td>
      <td className="py-3 pr-4 align-middle hidden sm:table-cell text-xs opacity-55 whitespace-nowrap" suppressHydrationWarning>
        {formatWhen(e.timestamp)}
      </td>
      <td className="py-3 align-middle hidden sm:table-cell">
        {e.txHash ? (
          <a
            href={`${ETHERSCAN_TX}${e.txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary btn-sm text-xs no-underline whitespace-nowrap"
          >
            [tx ↗]
          </a>
        ) : e.tokenId ? (
          <a
            href={`${OPENSEA_BASE}/${e.tokenId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary btn-sm text-xs no-underline whitespace-nowrap"
          >
            [os ↗]
          </a>
        ) : (
          <span className="opacity-30 text-xs">—</span>
        )}
      </td>
    </tr>
  );
}
