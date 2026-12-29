'use client';

import { SPECIAL_TYPE_BADGES, SpecialBadge, AutoBadgeStack, MysteryBadge } from './shared';
import { getWalletGridTemplate } from '@/lib/walletGrid.mjs';
import { formatUnmintedShort, formatUnmintedSlug } from '@/lib/unmintedCoords.mjs';
import ParcelThumb from './ParcelThumb';

export default function TraitsResultView({ parcels }) {
  if (!parcels || parcels.length === 0) {
    return <p className="text-sm opacity-75">no parcels found.</p>;
  }
  const gridTemplate = getWalletGridTemplate();
  return (
    <div
      className="grid w-full mt-4 gap-4"
      style={{ gridTemplateColumns: gridTemplate }}
    >
      {parcels.map(p => <TraitParcelCard key={p.isUnminted ? (p.coords || formatUnmintedSlug(p.traits.level, p.traits.x, p.traits.y)) : p.tokenId} parcel={p} />)}
    </div>
  );
}

function TraitParcelCard({ parcel }) {
  const { tokenId, traits, isUnminted, coords: parcelCoords } = parcel;
  const { zone, biome, level, x, y, chroma, mode, specialType, mysteryOutlier } = traits;
  const coords = isUnminted ? (parcelCoords || formatUnmintedSlug(level, x, y)) : null;
  const parcelKey = isUnminted ? coords : tokenId;
  const href = `/?token=${parcelKey}`;
  const specialBadge = SPECIAL_TYPE_BADGES[specialType];

  return (
    <div className="relative">
      <a href={href} className="block no-underline">
        <div className="relative w-full overflow-hidden" style={{ aspectRatio: '277 / 400' }}>
          <ParcelThumbnail parcelKey={parcelKey} />
        </div>
      </a>
      <div className="flex flex-col">
        <div className="flex justify-between items-center gap-1 mt-1">
          <a href={href} className="no-underline">
            {isUnminted ? formatUnmintedShort(level, x, y) : tokenId}
          </a>
          {isUnminted && <SpecialBadge type="Unminted" opacity={0.8} />}
        </div>
        <p className="hidden lg:block text-xs opacity-75 mt-0.5">
          {zone}/B{biome}/{chroma || 'Flow'}/L{level}/{mode || 'Terrain'}
        </p>
        <div className="hidden lg:flex items-center gap-1 flex-wrap mt-1">
          {specialBadge && <SpecialBadge config={specialBadge} opacity={0.8} />}
          <AutoBadgeStack traits={traits} opacity={0.8} />
          <MysteryBadge outlier={mysteryOutlier} opacity={0.8} />
          {(mode === 'Origin Daydream' || mode === 'Origin Terraform') && (
            <SpecialBadge type={mode} opacity={0.8} />
          )}
        </div>
      </div>
    </div>
  );
}

function ParcelThumbnail({ parcelKey }) {
  return (
    <>
      <span className="absolute inset-0 bg-placeholder animate-pulse" />
      <ParcelThumb tokenId={parcelKey} fill className="absolute inset-0" />
    </>
  );
}
