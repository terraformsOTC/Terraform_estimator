'use client';

import { useEffect, useState } from 'react';
import { SpecialBadge, AutoBadgeStack, TraitRow, SimpleRow, MysteryRow, getLevelCategory, getZoneLoreUrl, HedonicEstimate, LowConfidenceFooter } from './shared';
import { lowConfidenceNote } from '../lib/rareNote.mjs';
import { formatUnmintedSlug, formatUnmintedTitle } from '../lib/unmintedCoords.mjs';
import { loadParcelHtml } from '../lib/parcelPauser';
import { ParcelGlyphRows, useAnimationHeight } from './ParcelGlyphRows';

export default function UnmintedResult({ parcel, ethUsd }) {
  const { traits, pricing, pricingV2, evidence } = parcel;
  const { level, x, y, biome, zone, chroma, seed, mysteryValue, mysteryOutlier } = traits;
  const { estimatedValue, floor, zoneCategory, biomeCategory, isSpecial } = pricing;

  const coords = traits.coords || formatUnmintedSlug(level, x, y);
  const title = formatUnmintedTitle(level, x, y);
  const levelCategory = getLevelCategory(level);
  const lowConf = lowConfidenceNote(pricingV2, traits, evidence);
  const { columnRef, rowsRef, width, height } = useAnimationHeight();

  return (
    <div className="max-w-3xl">
      <div className="flex flex-col md:flex-row gap-8">
      <div className="flex-shrink-0">
        <UnmintedFrame coords={coords} title={title} width={width} height={height} />
        <div className="mt-1">
          <p className="opacity-75 text-xs">
            <a href={`https://terraforms.art/parcel/${coords}`} target="_blank" rel="noopener noreferrer" className="no-underline">
              {title}
            </a>
          </p>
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

        <UnmintedLinks coords={coords} level={level} x={x} y={y} zone={zone} />
      </div>
      </div>
      <LowConfidenceFooter note={lowConf} />
    </div>
  );
}

function UnmintedSpecialRow({ traits }) {
  const { specialType } = traits;
  return (
    <div className="flex justify-between items-center border-b pb-2 mb-2" style={{ borderColor: 'rgba(232,232,232,0.08)' }}>
      <span className="text-sm opacity-65">special</span>
      <div className="flex items-center gap-2 flex-wrap justify-end">
        <SpecialBadge type="Unminted" />
        {specialType && <SpecialBadge type={specialType} />}
        <AutoBadgeStack traits={traits} />
      </div>
    </div>
  );
}

// Sandboxed iframe running the exact on-chain tokenHTML (matching ParcelResult
// and terraforms.art/parcel/L-x-y). Uses srcDoc fetched via loadParcelHtml so
// strict frame-src / X-Frame-Options stay intact and hover-cached parcels open
// immediately.
function UnmintedFrame({ coords, title, width, height }) {
  const [html, setHtml] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    loadParcelHtml(coords).then(
      (doc) => { if (!cancelled) setHtml(doc); },
      () => {},
    );
    return () => { cancelled = true; };
  }, [coords]);

  return (
    <div className="relative" style={{ width, height }}>
      <span className="flex bg-placeholder w-full animate-pulse absolute top-0 left-0" style={{ height: '100%' }} />
      {html && (
        <iframe
          srcDoc={html}
          title={title}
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
      )}
    </div>
  );
}

function UnmintedLinks({ coords, level, x, y, zone }) {
  const terraformsArtUrl = `https://terraforms.art/parcel/${coords}`;
  const terrafansUrl = `https://terrafans.xyz/all/index.php?level=${level}&x=${x}&y=${y}`;
  const loreUrl = getZoneLoreUrl(zone);
  return (
    <div className="flex gap-1.5 mt-1 flex-wrap">
      <a href={terraformsArtUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-xs no-underline">
        [terraforms.art ↗]
      </a>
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
