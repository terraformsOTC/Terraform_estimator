'use client';

import { useState, useMemo } from 'react';
import { EthIcon, SpecialBadge, headlineBadges, AutoBadgeStack, CATEGORY_COLORS, parcelImage, getLevelCategory, PropertyStack, WalletLink, vsModelColor, RareStar, RareListNote, SPECIAL_TYPE_BADGES } from './shared';
import { matchesFilters, hasActiveFilters } from './ParcelFilters';
import { rareNote } from '@/lib/rareNote.mjs';

const OPENSEA_BASE = 'https://opensea.io/assets/ethereum/0x4E1f41613c9084FdB9E34E11fAE9412427480e56';
const SHOWN = 100;

function timeAgo(ts) {
  if (!ts) return '—';
  const seconds = Math.floor(Date.now() / 1000 - ts);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function expiresIn(ts) {
  if (!ts) return 'no expiry';
  const seconds = ts - Math.floor(Date.now() / 1000);
  if (seconds < 3600) return `expires in ${Math.max(1, Math.floor(seconds / 60))}m`;
  if (seconds < 86400) return `expires in ${Math.floor(seconds / 3600)}h`;
  return `expires in ${Math.floor(seconds / 86400)}d`;
}

// An offer above the model is good news for the owner, so it takes the colour a
// bargain listing takes for a buyer.
function VsModel({ value }) {
  if (value == null) return <span className="text-xs opacity-30">—</span>;
  const color = vsModelColor(value);
  return (
    <span className="text-xs px-1 font-medium whitespace-nowrap" style={{ color, border: `1px solid ${color}`, opacity: 0.9 }}>
      {value >= 0 ? '+' : '-'}{(Math.abs(value) * 100).toFixed(1)}%
    </span>
  );
}

// A trait offer names the traits it covers; an offer on the parcel itself needs no label.
const offerScope = (offer) => (offer.scope === 'trait' ? `trait offer: ${offer.traits}` : null);

export default function OffersView({ data, loading, error, viewMode = 'list', filters = null }) {
  const [sort, setSort] = useState('offer');

  const filtered = hasActiveFilters(filters ?? {});
  const matched = useMemo(() => {
    if (!data?.parcels) return [];
    return filtered ? data.parcels.filter(p => matchesFilters(p, filters)) : data.parcels;
  }, [data, filters, filtered]);

  // The backend sends the top 100 of each ordering; each sort shows its own 100.
  const sorted = useMemo(() => {
    const list = [...matched];
    if (sort === 'model') list.sort((a, b) => (b.vsModel ?? -Infinity) - (a.vsModel ?? -Infinity) || b.offer.price - a.offer.price);
    else if (sort === 'newest') list.sort((a, b) => (b.offer.placed || 0) - (a.offer.placed || 0) || b.offer.price - a.offer.price);
    else list.sort((a, b) => b.offer.price - a.offer.price || a.tokenId - b.tokenId);
    return list.slice(0, SHOWN);
  }, [matched, sort]);

  if (loading) {
    return (
      <div className="text-sm opacity-75">
        [fetching offers...]
        <br />
        <span className="opacity-55 text-xs">reading every standing WETH offer on OpenSea.</span>
      </div>
    );
  }
  if (error) return <div className="text-sm opacity-70">[error: {error}]</div>;
  if (!data) return null;

  const { parcelsWithOffers, collectionOffer, fetchedAt } = data;

  return (
    <div>
      <div className="mb-4 text-xs opacity-50">
        {filtered ? `${matched.length} of the best offers match` : `the ${SHOWN} best offers`} · {parcelsWithOffers.toLocaleString('en-US')} parcels have an offer of their own
        {collectionOffer != null && <> · collection offer {collectionOffer.toFixed(2)} WETH on any parcel</>}
        {' '}· read at <span suppressHydrationWarning>{fetchedAt ? new Date(fetchedAt).toLocaleTimeString() : null}</span>
      </div>

      <div className="mb-4 flex items-center gap-1 flex-wrap text-xs">
        <span className="opacity-50">sort:</span>
        {[['offer', '[offer]'], ['model', '[vs model]'], ['newest', '[newest]']].map(([key, label]) => (
          <button key={key} onClick={() => setSort(key)} className={`btn-primary btn-sm text-xs${sort === key ? '' : ' opacity-40'}`}>
            {label}
          </button>
        ))}
      </div>

      {sorted.length === 0 ? (
        <p className="text-sm opacity-75">{filtered ? 'no offers match these filters.' : 'no offers found.'}</p>
      ) : viewMode === 'cards' ? (
        <div className="grid w-full gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {sorted.map(p => <OfferCard key={p.tokenId} parcel={p} />)}
        </div>
      ) : (
        <div className="overflow-x-auto">
          {/* Fixed layout and widths, as on /listings: a re-sort never moves the columns. */}
          <table className="text-sm border-collapse w-full md:min-w-[640px] table-fixed">
            <thead>
              <tr className="text-xs opacity-50 uppercase tracking-widest text-left">
                <th className="pb-3 pr-4 font-normal w-[60px]">id</th>
                <th className="pb-3 pr-4 font-normal w-[88px]">offer</th>
                <th className="pb-3 pr-4 font-normal hidden sm:table-cell w-[92px]">image</th>
                <th className="pb-3 pr-4 font-normal">properties</th>
                <th className="pb-3 pr-4 font-normal hidden lg:table-cell w-[140px]">owner</th>
                <th className="pb-3 pr-4 font-normal hidden lg:table-cell w-[140px]">bidder</th>
                <th className="pb-3 pr-4 font-normal hidden sm:table-cell w-[96px]">placed</th>
                <th className="pb-3 pr-4 font-normal hidden md:table-cell w-[104px]">model</th>
                <th className="pb-3 pr-4 font-normal w-[96px]">vs model</th>
                <th className="pb-3 font-normal hidden sm:table-cell w-[96px]">market</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map(p => <OfferRow key={p.tokenId} parcel={p} />)}
            </tbody>
          </table>
          <RareListNote show={sorted.some(p => rareNote(p.pricingV2))} className="hidden md:block" />
        </div>
      )}
    </div>
  );
}

function OfferRow({ parcel }) {
  const { tokenId, traits, pricing, pricingV2, offer, model, vsModel, owner, ownerEns, ownerOpenSea } = parcel;
  return (
    <tr className="border-b" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <td className="py-3 pr-4">
        <a href={`/?token=${tokenId}`} className="no-underline opacity-90">#{tokenId}</a>
      </td>
      <td className="py-3 pr-4">
        <span className="flex items-center gap-1 whitespace-nowrap">
          <EthIcon width={8} height={13} />
          {offer.price.toFixed(2)}
        </span>
      </td>
      <td className="py-3 pr-4 hidden sm:table-cell">
        <a href={`/?token=${tokenId}`}>
          <img
            src={parcelImage(tokenId)}
            alt={`Parcel ${tokenId}`}
            width={67}
            height={97}
            loading="lazy"
            decoding="async"
            style={{ display: 'block', objectFit: 'cover' }}
            onError={e => { e.currentTarget.style.visibility = 'hidden'; }}
          />
        </a>
      </td>
      <td className="py-3 pr-4">
        <PropertyStack traits={traits} pricing={pricing} showMystery />
        {offerScope(offer) && <p className="text-xs mt-1 opacity-55">{offerScope(offer)}</p>}
      </td>
      <td className="py-3 pr-4 hidden lg:table-cell text-xs">
        <div className="overflow-hidden text-ellipsis whitespace-nowrap">
          <WalletLink address={owner} ens={ownerEns} openSea={ownerOpenSea} fit />
        </div>
      </td>
      <td className="py-3 pr-4 hidden lg:table-cell text-xs">
        <div className="overflow-hidden text-ellipsis whitespace-nowrap">
          <WalletLink address={offer.maker} ens={offer.makerEns} openSea={offer.makerOpenSea} fit />
        </div>
      </td>
      <td className="py-3 pr-4 hidden sm:table-cell text-xs opacity-55 whitespace-nowrap" title={expiresIn(offer.expires)} suppressHydrationWarning>
        {timeAgo(offer.placed)}
      </td>
      <td className="py-3 pr-4 hidden md:table-cell">
        {model != null ? (
          <span className="flex items-center gap-1 whitespace-nowrap opacity-70">
            <EthIcon width={8} height={13} />
            <span>{model.toFixed(2)}<RareStar est={pricingV2} traits={traits} /></span>
          </span>
        ) : <span className="opacity-30">—</span>}
      </td>
      <td className="py-3 pr-4"><VsModel value={vsModel} /></td>
      <td className="py-3 hidden sm:table-cell">
        <a href={`${OPENSEA_BASE}/${tokenId}`} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm text-xs no-underline whitespace-nowrap">
          [os ↗]
        </a>
      </td>
    </tr>
  );
}

function OfferCard({ parcel }) {
  const { tokenId, traits, pricing, offer, vsModel } = parcel;
  const { zone, biome, level, chroma, mode, specialType, isOneOfOne, isS0 } = traits;
  const { zoneCategory, biomeCategory } = pricing || {};
  const topCategory = [zoneCategory, biomeCategory, getLevelCategory(level)].filter(Boolean).sort((a, b) => {
    const order = { Mythical: 0, Rare: 1, Premium: 2, Uncommon: 3, Floor: 4 };
    return order[a] - order[b];
  })[0];
  const isHighValueSpecial = (mode === 'Origin Daydream' || mode === 'Origin Terraform') || specialType in SPECIAL_TYPE_BADGES || isOneOfOne || isS0 || biome === 0;
  const showCategoryBadge = topCategory != null && !(topCategory === 'Floor' && isHighValueSpecial);

  return (
    <div className="relative">
      <a href={`/?token=${tokenId}`} className="block relative w-full overflow-hidden" style={{ aspectRatio: '277 / 400' }}>
        <span className="absolute inset-0 bg-placeholder animate-pulse" />
        <img
          src={parcelImage(tokenId)}
          alt={`Parcel ${tokenId}`}
          className="absolute inset-0 w-full h-full cursor-pointer transition-opacity opacity-100"
          loading="lazy"
          style={{ transitionDuration: '300ms', objectFit: 'cover' }}
          onError={e => { e.target.style.opacity = 0; e.target.parentNode.querySelector('span').classList.remove('animate-pulse'); }}
        />
      </a>
      <div className="flex flex-col">
        <div className="flex justify-between items-center mt-1">
          <a href={`/?token=${tokenId}`}>{tokenId}</a>
          <a href={`${OPENSEA_BASE}/${tokenId}`} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-sm no-underline" title="View on OpenSea">
            <EthIcon width={8} height={13} />
            {offer.price.toFixed(2)}
          </a>
        </div>
        <p className="hidden lg:block text-xs opacity-75 mt-0.5">{zone}/B{biome}/{chroma || 'Flow'}/L{level}/{(mode || 'Terrain').replace('Origin ', '')}</p>
        {offerScope(offer) && <p className="hidden lg:block text-xs opacity-55 mt-0.5 truncate" title={offerScope(offer)}>{offerScope(offer)}</p>}
        <div className="hidden lg:flex items-center gap-1 flex-wrap mt-1">
          {showCategoryBadge && (
            <span className="text-xs px-1" style={{ color: CATEGORY_COLORS[topCategory], border: `1px solid ${CATEGORY_COLORS[topCategory]}`, opacity: 0.8 }}>
              {topCategory}
            </span>
          )}
          {headlineBadges(mode, specialType).map(b => <SpecialBadge key={b.label} config={b} opacity={0.8} />)}
          <AutoBadgeStack traits={traits} opacity={0.8} />
          <span className="ml-auto" title="offer vs model estimate"><VsModel value={vsModel} /></span>
        </div>
      </div>
    </div>
  );
}
