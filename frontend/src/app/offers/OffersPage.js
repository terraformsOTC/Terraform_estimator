'use client';

import { useState, useEffect, useMemo } from 'react';
import Header from '@/components/Header';
import OffersView from '@/components/OffersView';
import { Footer } from '@/components/shared';
import {
  ParcelFilterPanel,
  ActiveFilterChips,
  EMPTY_FILTERS,
  toggleFilterValue,
  countActiveFilters,
  buildFacetedOptions,
  filtersFromLocation,
  writeFiltersToLocation,
} from '@/components/ParcelFilters';

const OFFERS_VOCAB = { title: 'filter offers', have: 'with an offer', none: 'no offer', one: 'offer', many: 'offers' };

// initialData: the offers fetched on the server (page.js), shown at once; the page
// reloads them here behind the table, without going back to [fetching offers...].
export default function OffersPage({ initialData = null }) {
  const [data, setData] = useState(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState(null);
  const [viewMode, setViewMode] = useState('list');
  const [filters, setFilters] = useState(null);   // null until read from the URL
  const [showFilters, setShowFilters] = useState(false);

  // Through the same-origin edge proxy, as /listings does. The backend re-reads the
  // whole offer book every 5 minutes, so there is no forced refresh to offer.
  // quiet: offers are already on screen (from the server), so a reload keeps them
  // there, and a failed one leaves them rather than replacing them with an error.
  async function fetchData({ quiet = false } = {}) {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/feed/offers', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setData(json);
    } catch (err) {
      if (!quiet) setError(err.message || 'Failed to load offers.');
    } finally {
      if (!quiet) setLoading(false);
    }
  }

  useEffect(() => {
    fetchData({ quiet: !!initialData });
    const initial = filtersFromLocation();
    setFilters(initial);
    if (countActiveFilters(initial) > 0) setShowFilters(true);
  }, []);

  useEffect(() => { if (filters) writeFiltersToLocation(filters); }, [filters]);

  const options = useMemo(
    () => buildFacetedOptions(data?.parcels ?? [], filters ?? EMPTY_FILTERS),
    [data, filters],
  );
  const toggle = (key, value) => setFilters(f => toggleFilterValue(f, key, value));
  const reset = () => setFilters(EMPTY_FILTERS);
  const activeCount = filters ? countActiveFilters(filters) : 0;

  return (
    <div className="content-wrapper">
      <Header />
      <main className="flex-1">
        <div className="px-6 mb-6">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            <a href="/" className="no-underline opacity-60 hover:opacity-100">Estimate</a>
            <span> / </span>
            <span>[offers]</span>
          </span>
        </div>

        <div className="px-6">
          {data && !loading && (
            <div className="mb-4 flex items-center gap-2 flex-wrap">
              <button className="btn-primary btn-sm text-xs" onClick={() => setShowFilters(v => !v)}>
                {showFilters ? '[hide filters]' : '[filter offers]'}
                {activeCount > 0 && <span style={{ opacity: 0.6 }}> · {activeCount}</span>}
              </button>
              <button className="btn-primary btn-sm text-xs" onClick={() => setViewMode(v => v === 'list' ? 'cards' : 'list')}>
                {viewMode === 'list' ? '[show cards]' : '[show list]'}
              </button>
            </div>
          )}
          {data && !loading && filters && (
            <>
              {showFilters && (
                <ParcelFilterPanel
                  options={options}
                  filters={filters}
                  onToggle={toggle}
                  onReset={reset}
                  onClose={() => setShowFilters(false)}
                  vocab={OFFERS_VOCAB}
                />
              )}
              <ActiveFilterChips filters={filters} onToggle={toggle} onReset={reset} />
            </>
          )}
          <OffersView data={data} loading={loading} error={error} viewMode={viewMode} filters={filters} />
        </div>
      </main>
      <Footer />
    </div>
  );
}
