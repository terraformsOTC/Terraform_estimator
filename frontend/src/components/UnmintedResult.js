'use client';

import { SpecialBadge, AutoBadgeStack, TraitRow, SimpleRow, MysteryRow, getLevelCategory, getZoneLoreUrl, HedonicEstimate, LowConfidenceFooter } from './shared';
import { lowConfidenceNote } from '../lib/rareNote.mjs';
import TerraformAnimation from './TerraformAnimation';
import { ParcelGlyphRows, useAnimationHeight } from './ParcelGlyphRows';

export default function UnmintedResult({ parcel, ethUsd }) {
  const { traits, pricing, pricingV2, evidence, animData } = parcel;
  const { id, level, x, y, biome, zone, chroma, seed, mysteryValue, mysteryOutlier, specialType } = traits;
  const { estimatedValue, floor, zoneCategory, biomeCategory, isSpecial } = pricing;

  const levelCategory = getLevelCategory(level);
  const lowConf = lowConfidenceNote(pricingV2, traits, evidence);
  const { columnRef, rowsRef, width, height } = useAnimationHeight();

  return (
    <div className="max-w-3xl">
      <div className="flex flex-col md:flex-row gap-8">
      <div className="flex-shrink-0">
        <UnmintedAnimation animData={animData} width={width} height={height} />
        <div className="mt-1">
          <p className="opacity-75 text-xs">#{id} · X{x}/Y{y}</p>
          <p className="opacity-55 text-xs">{zone}/B{biome}/{chroma || 'Flow'}/L{level}</p>
        </div>
      </div>

      <div ref={columnRef} className="flex flex-col gap-4 flex-1 min-w-0">
        <div>
          <HedonicEstimate
            pricingV2={pricingV2}
            traits={traits}
            evidence={evidence}
            fallback={estimatedValue}
            floor={floor}
            ethUsd={ethUsd}
          />
        </div>

        <div ref={rowsRef} className="flex flex-col gap-0">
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
          <SimpleRow label="mode" value="Terrain" />
          {mysteryValue != null && <MysteryRow value={mysteryValue} outlier={mysteryOutlier} />}
          {seed != null && <SimpleRow label="seed" value={seed} />}
          <ParcelGlyphRows biome={biome} seed={seed} mode="Terrain" />
          <UnmintedSpecialRow traits={traits} />
        </div>

        <UnmintedLinks level={level} x={x} y={y} zone={zone} />
      </div>
      </div>
      <LowConfidenceFooter note={lowConf} />
    </div>
  );
}

function UnmintedSpecialRow({ traits }) {
  const { specialType, isSynchro } = traits;
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <span className="text-sm opacity-65">special</span>
      <div className="flex items-center gap-2 flex-wrap justify-end">
        <SpecialBadge type="Unminted" />
        {specialType && <SpecialBadge type={specialType} />}
        {isSynchro && <SpecialBadge type="Synchro" />}
        <AutoBadgeStack traits={traits} />
      </div>
    </div>
  );
}

function UnmintedAnimation({ animData, width, height }) {
  return <TerraformAnimation animData={animData} width={width} height={height} />;
}

function UnmintedLinks({ level, x, y, zone }) {
  const terrafansUrl = `https://terrafans.xyz/all/index.php?level=${level}&x=${x}&y=${y}`;
  const loreUrl = getZoneLoreUrl(zone);
  return (
    <div className="flex gap-1.5 mt-1">
      <a href={terrafansUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
        [terrafans ↗]
      </a>
      {loreUrl && (
        <a href={loreUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
          [lore ↗]
        </a>
      )}
    </div>
  );
}
