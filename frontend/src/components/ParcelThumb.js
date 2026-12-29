'use client';

import { parcelImage } from './shared';
import usePausableParcel from './usePausableParcel';
import { formatParcelAlt } from '@/lib/unmintedCoords.mjs';

// Static SVG thumbnail that plays the parcel's on-chain tokenHTML while hovered and,
// on leaving, holds still on the frame it reached; the next hover carries on from
// there (terraforms.art's cards, 2026-12-24; usePausableParcel). pointer-events:
// none on the iframe keeps clicks on the wrapping link working.

export default function ParcelThumb({
  tokenId,
  width = 67,
  height = 97,
  fill = false,
  className = '',
  imgClassName = '',
  imgStyle = null,
  onImgError = null,
}) {
  const { boxRef, frameRef, html, shown, onEnter: enter, onLeave: leave, onFrameLoad } = usePausableParcel(tokenId);
  const label = formatParcelAlt(tokenId);

  const iframe = html ? (
    <iframe
      ref={frameRef}
      srcDoc={html}
      title={`${label} animation`}
      scrolling="no"
      sandbox="allow-scripts"
      aria-hidden="true"
      tabIndex={-1}
      onLoad={onFrameLoad}
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        border: 'none',
        display: 'block',
        pointerEvents: 'none',
        opacity: shown ? 1 : 0,
        transition: 'opacity 150ms',
      }}
    />
  ) : null;

  if (fill) {
    return (
      <span
        ref={boxRef}
        className={`block relative w-full h-full ${className}`}
        onMouseEnter={enter}
        onMouseLeave={leave}
      >
        <img
          src={parcelImage(tokenId)}
          alt={label}
          className={imgClassName || 'absolute inset-0 w-full h-full cursor-pointer transition-opacity opacity-100'}
          loading="lazy"
          decoding="async"
          style={imgStyle || { transitionDuration: '300ms', objectFit: 'cover' }}
          onError={onImgError || (e => { e.currentTarget.style.opacity = 0; })}
        />
        {iframe}
      </span>
    );
  }

  return (
    <span
      ref={boxRef}
      className={`block relative overflow-hidden ${className}`}
      style={{ width, height }}
      onMouseEnter={enter}
      onMouseLeave={leave}
    >
      <img
        src={parcelImage(tokenId)}
        alt={label}
        width={width}
        height={height}
        loading="lazy"
        decoding="async"
        style={imgStyle || { display: 'block', objectFit: 'cover', width, height }}
        onError={onImgError || (e => { e.currentTarget.style.visibility = 'hidden'; })}
      />
      {iframe}
    </span>
  );
}
