'use client';

// Top 100 holders by parcel count.
//
// The whole list is one cached backend call — ownership comes from a single
// contract-wide Alchemy query, and traits and sets are resolved locally from the
// minted snapshot, so this costs no more to render than any other page.
//
// Replaced [random collector], which threw you at one of a handful of hardcoded
// addresses with no way to tell whose parcels you were looking at.
//
// Rendered on the server first (page.js, every 30 minutes) so the HTML holds the
// table, then refetched here. Numbers use one fixed locale so that HTML and the
// browser's first render agree.
//
// Sortable by parcel count or portfolio value. The backend ranks every holder
// both ways and sends each list's top 100, so value order is a real ranking of
// all holders, not the count list re-sorted. ?sort=value keeps it in the URL.

import { useState, useEffect } from 'react';
import Header from '@/components/Header';
import { API_URL, connectAndRedirect, Footer, shortAddr } from '@/components/shared';
import { collectorLabel, collectorName } from '@/lib/collectorLabels';

export default function CollectorsPage({ initialData = null }) {
  const [data, setData] = useState(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetch(`${API_URL}/collectors`)
      .then(async r => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error);
        return j;
      })
      .then(setData)
      .catch(err => setError(err.message || 'Failed to load collectors.'))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="content-wrapper">
      <Header onConnect={connectAndRedirect} onDisconnect={() => {}} />
      <main className="flex-1">
        <div className="px-6 mb-6">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            <a href="/" className="no-underline opacity-60 hover:opacity-100">Estimate</a>
            <span> / </span>
            <span>[collectors]</span>
          </span>
        </div>

        <div className="px-6">
          {loading && <p className="text-sm opacity-75">[loading collectors...]</p>}
          {error && <p className="text-sm" style={{ color: '#e06c6c' }}>[error: {error}]</p>}
          {data && <CollectorTable data={data} />}
        </div>
      </main>
      <Footer />
    </div>
  );
}

// How many of the collection's levels, biomes and zones a wallet holds, "18 / 20"
// (as terraforms.art/collectors shows them), all in the muted grey and underlined
// when it has every one (2026-12-24).
const COVERAGE = [
  { key: 'level', label: 'levels' },
  { key: 'biome', label: 'biomes' },
  { key: 'zone', label: 'zones' },
];

function Coverage({ have, of }) {
  if (have == null || !of) return <span className="opacity-30">—</span>;
  const all = have >= of;
  return (
    <span
      className="opacity-40"
      title={all ? `every one of the ${of}` : `${have} of the ${of}`}
      style={all ? { textDecoration: 'underline', textUnderlineOffset: '4px' } : undefined}
    >
      {have} / {of}
    </span>
  );
}

const SORTS = {
  parcels: { label: '[parcels]', rank: c => c.rankByParcels },
  value:   { label: '[value]',   rank: c => c.rankByValue },
};

function sortFromLocation() {
  if (typeof window === 'undefined') return 'parcels';
  const s = new URLSearchParams(window.location.search).get('sort');
  return s in SORTS ? s : 'parcels';
}

function CollectorTable({ data }) {
  const { totalOwners, totalParcels, totalValue, fetchedAt } = data;
  const [sort, setSortState] = useState('parcels');
  useEffect(() => { setSortState(sortFromLocation()); }, []);

  function setSort(next) {
    setSortState(next);
    const url = new URL(window.location.href);
    if (next === 'parcels') url.searchParams.delete('sort'); else url.searchParams.set('sort', next);
    window.history.replaceState(null, '', url);
  }

  const rankOf = SORTS[sort].rank;
  const collectors = data.collectors.filter(c => rankOf(c) != null).sort((a, b) => rankOf(a) - rankOf(b));
  const held = collectors.reduce((sum, c) => sum + c.parcels, 0);
  const heldValue = collectors.reduce((sum, c) => sum + c.value, 0);

  return (
    <div>
      <div className="mb-4 flex items-center gap-1 text-xs">
        <span className="opacity-50">sort:</span>
        {Object.entries(SORTS).map(([key, s]) => (
          <button
            key={key}
            onClick={() => setSort(key)}
            aria-pressed={sort === key}
            className={`btn-primary btn-sm text-xs${sort === key ? '' : ' opacity-40'}`}
          >
            {s.label}
          </button>
        ))}
      </div>

      <p className="mb-6 text-xs opacity-50">
        top {collectors.length} of {totalOwners.toLocaleString('en-US')} holders by {sort === 'value' ? 'portfolio value' : 'parcel count'}
        {sort === 'value' && totalValue
          ? <>{' · '}they hold {Math.round(heldValue).toLocaleString('en-US')} of {Math.round(totalValue).toLocaleString('en-US')} ETH ({Math.round((heldValue / totalValue) * 100)}%)</>
          : <>{' · '}they hold {held.toLocaleString('en-US')} of {totalParcels.toLocaleString('en-US')} parcels ({Math.round((held / totalParcels) * 100)}%)</>}
        {/* The viewer's own clock and timezone: differs from the server's HTML by design. */}
        {fetchedAt ? <span suppressHydrationWarning>{` · cached at ${new Date(fetchedAt).toLocaleTimeString()}`}</span> : ''}
      </p>

      <div className="overflow-x-auto">
        <table className="text-sm border-collapse w-full sm:min-w-[600px]">
          <thead>
            <tr className="text-xs opacity-50 uppercase sm:tracking-widest text-left">
              <th className="pb-3 pr-2 sm:pr-4 font-normal">#</th>
              <th className="pb-3 pr-2 sm:pr-4 font-normal">collector</th>
              <th className="pb-3 pr-2 sm:pr-4 font-normal text-right">parcels</th>
              <th className="pb-3 pr-2 sm:pr-4 font-normal text-right whitespace-nowrap">value<span className="hidden sm:inline"> (ETH)</span></th>
              <th className="pb-3 pr-2 sm:pr-4 font-normal text-right">sets</th>
              {COVERAGE.map(({ key, label }) => (
                <th key={key} className="pb-3 pr-2 sm:pr-4 font-normal hidden md:table-cell whitespace-nowrap">{label}</th>
              ))}
              <th className="pb-3 font-normal hidden sm:table-cell">completed</th>
            </tr>
          </thead>
          <tbody>
            {collectors.map(c => (
              <tr key={c.address} className="border-b" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
                <td className="py-3 pr-2 sm:pr-4 opacity-40">{rankOf(c)}</td>
                <td className="py-3 pr-2 sm:pr-4">
                  <div className="flex items-center whitespace-nowrap">
                    <a href={`/?address=${c.address}`} className="no-underline hover:underline block min-w-0 max-w-[8rem] sm:max-w-none truncate" title={collectorName(c)?.title || c.address}>
                      {collectorName(c)?.name || shortAddr(c.address)}
                    </a>
                    <OwnerTag address={c.address} />
                  </div>
                </td>
                <td className="py-3 pr-2 sm:pr-4 text-right">{c.parcels}</td>
                <td className="py-3 pr-2 sm:pr-4 text-right tabular-nums whitespace-nowrap">
                  {c.value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </td>
                <td className="py-3 pr-2 sm:pr-4 text-right">
                  {c.setsCompleted > 0
                    ? <span>{c.setsCompleted}</span>
                    : <span className="opacity-30">—</span>}
                </td>
                {COVERAGE.map(({ key }) => (
                  <td key={key} className="py-3 pr-2 sm:pr-4 hidden md:table-cell whitespace-nowrap tabular-nums">
                    <Coverage have={c.coverage?.[key]} of={data.coverageTotals?.[key]} />
                  </td>
                ))}
                <td className="py-3 text-xs opacity-60 hidden sm:table-cell">
                  {c.sets.length ? c.sets.join(', ') : <span className="opacity-50">—</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="mt-6 text-xs opacity-40">
        Ownership is read from the contract; sets are computed from the same definitions the wallet
        view uses. Value is the liquidation (bid-side) estimate summed over each wallet&apos;s parcels, the
        same total the wallet view shows. A collector holding parcels across several wallets appears
        once per wallet.
      </p>
    </div>
  );
}

// A known collective's wallet: its mark and name after the address, muted. On a
// phone only the mark, so the address keeps its room.
function OwnerTag({ address }) {
  const label = collectorLabel(address);
  if (!label) return null;
  return (
    <span className="inline-flex items-center gap-1.5 ml-2 sm:ml-3 shrink-0" title={label.name}>
      <img src={label.logo} alt="" width={18} height={18} style={{ height: 18, width: 'auto', maxWidth: 28, objectFit: 'contain', borderRadius: 3 }} />
      <span className="hidden sm:inline opacity-60">{label.name}</span>
    </span>
  );
}
