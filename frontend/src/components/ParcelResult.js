'use client';

import { CATEGORY_COLORS, SpecialBadge, headlineBadges, AutoBadgeStack, hasBadges, TraitRow, SimpleRow, MysteryRow, getLevelCategory, getZoneLoreUrl, HedonicEstimate, LowConfidenceFooter, WalletLink } from './shared';
import { lowConfidenceNote } from '../lib/rareNote.mjs';
import { ParcelGlyphRows, useAnimationHeight } from './ParcelGlyphRows';

export default function ParcelResult({ parcel, ethUsd }) {
  const { tokenId, traits, pricing, pricingV2, evidence, listing, owner } = parcel;
  const { zone, biome, level, chroma, mode, specialType, isOneOfOne, isGodmode, isS0, isLith0like, isGm, isSynchro, mysteryValue, mysteryOutlier, seed, x, y } = traits;
  const { estimatedValue, floor, zoneCategory, biomeCategory, isSpecial } = pricing;

  const levelCategory = getLevelCategory(level);
  const lowConf = lowConfidenceNote(pricingV2, traits, evidence);
  const { columnRef, rowsRef, width, height } = useAnimationHeight();

  return (
    <div className="max-w-3xl">
      <div className="flex flex-col md:flex-row gap-8">
      <div className="flex-shrink-0">
        <ParcelImage tokenId={tokenId} width={width} height={height} />
        <div className="mt-1">
          <p className="opacity-75 text-xs">
            <a href={`https://terraformexplorer.xyz/tokens/${tokenId}`} target="_blank" rel="noopener noreferrer" className="no-underline">{tokenId}</a>{x != null && y != null ? ` · X${x}/Y${y}` : ''}
          </p>
          <p className="opacity-55 text-xs">{zone}/B{biome}/{chroma || 'Flow'}/L{level}</p>
        </div>
      </div>

      <div ref={columnRef} className="flex flex-col gap-4 flex-1 min-w-0">
        <HedonicEstimate
          pricingV2={pricingV2}
          traits={traits}
          evidence={evidence}
          fallback={estimatedValue}
          floor={floor}
          ethUsd={ethUsd}
          listing={listing ?? null}
        />

        <div ref={rowsRef} className="flex flex-col gap-0">
          {/* Links to the owner's wallet view: every parcel that address holds. */}
          {owner?.address && (
            <SimpleRow label="owner" value={<WalletLink address={owner.address} ens={owner.ens} />} />
          )}
          {isSpecial
            ? <SimpleRow label="zone" value={zone || '—'} />
            : <TraitRow label="zone" value={zone || '—'} category={zoneCategory} />}
          {isSpecial
            ? <SimpleRow label="biome" value={`B${biome}`} />
            : <TraitRow label="biome" value={`B${biome}`} category={biomeCategory} />}
          {levelCategory
            ? <TraitRow label="level" value={`L${level}`} category={levelCategory} />
            : <SimpleRow label="level" value={`L${level}`} />}
          <SimpleRow label="chroma" value={chroma || 'Flow'} />
          <SimpleRow label="mode" value={mode || 'Terrain'} />
          {mysteryValue != null && <MysteryRow value={mysteryValue} outlier={mysteryOutlier} />}
          {seed != null && <SimpleRow label="seed" value={seed} />}
          <ParcelGlyphRows biome={biome} seed={seed} mode={mode} />
          <SpecialTypeRow mode={mode} specialType={specialType} isOneOfOne={isOneOfOne} isGodmode={isGodmode} isS0={isS0} isLith0like={isLith0like} isGm={isGm} isSynchro={isSynchro} biome={biome} level={level} zone={zone} chroma={chroma} mysteryOutlier={mysteryOutlier} mysteryValue={mysteryValue} />
        </div>

        <ExternalLinks tokenId={tokenId} zone={zone} />
      </div>
      </div>
      <LowConfidenceFooter note={lowConf} />
    </div>
  );
}

function SpecialTypeRow({ mode, specialType, isOneOfOne, isGodmode, isS0, isLith0like, isGm, isSynchro, biome, level, zone, chroma, mysteryOutlier, mysteryValue }) {
  const traits = { mode, specialType, isOneOfOne, isGodmode, isS0, isLith0like, isGm, isSynchro, biome, level, zone, chroma, mysteryOutlier, mysteryValue };
  const headline   = headlineBadges(mode, specialType);
  const hasNothing = headline.length === 0 && !hasBadges(traits);

  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <span className="text-sm opacity-65">special</span>
      <div className="flex items-center gap-2 flex-wrap justify-end">
        {headline.map(b => <SpecialBadge key={b.label} config={b} />)}
        {/* A 1of1 with no special type of its own; AutoBadgeStack covers 1of1s
            that also carry another type. */}
        {isOneOfOne && !specialType && <SpecialBadge type="1of1" />}
        {hasNothing && <span className="text-sm opacity-35">No</span>}
        <AutoBadgeStack traits={traits} />
      </div>
    </div>
  );
}

function ParcelImage({ tokenId, width, height }) {
  return (
    <div className="relative" style={{ width, height }}>
      <span className="flex bg-placeholder w-full animate-pulse absolute top-0 left-0" style={{ height: '100%' }} />
      <iframe
        src={`https://tokens.mathcastles.xyz/terraforms/token-html/${tokenId}`}
        title={`Parcel ${tokenId}`}
        scrolling="no"
        sandbox="allow-scripts"
        style={{
          width,
          height,
          border: 'none',
          display: 'block',
          position: 'absolute',
          top: 0,
          left: 0,
        }}
      />
    </div>
  );
}

function ExternalLinks({ tokenId, zone }) {
  const loreUrl = getZoneLoreUrl(zone);
  return (
    <div className="flex gap-1.5 mt-1">
      <a href={`https://opensea.io/assets/ethereum/0x4E1f41613c9084FdB9E34E11fAE9412427480e56/${tokenId}`} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
        [opensea ↗]
      </a>
      <a href={`https://terraformexplorer.xyz/tokens/${tokenId}`} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
        [explorer ↗]
      </a>
      {loreUrl && (
        <a href={loreUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
          [lore ↗]
        </a>
      )}
    </div>
  );
}
