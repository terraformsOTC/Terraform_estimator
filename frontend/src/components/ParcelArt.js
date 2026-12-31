'use client';

import { parcelImage } from './shared';
import usePausableParcel from './usePausableParcel';

// A parcel thumbnail that plays the real animation while the cursor is on it and,
// when the cursor leaves, holds still on the frame it had reached; the next hover
// carries on from there (as terraforms.art's cards do, 2026-12-24).
//
// The on-chain SVG from /image carries no keyframes and no script: it is a still,
// shown until the parcel is first pointed at. Then the parcel's tokenHTML, with
// lib/parcelPauser's script in it, goes into a sandboxed frame over the still. The
// frame stays while the card is anywhere near the screen, held still between
// hovers, and goes once the card is far off it, so a long list never keeps many.
//
// Native size of the tokenHTML document. It has no responsive layout of its own and
// squashes if the frame is simply made smaller, so it renders full size and scales.
const ART_W = 277;
const ART_H = 400;

export default function ParcelArt({ tokenId, width, height, alt, className = '', style = {} }) {
  const { boxRef, frameRef, html, shown, onEnter, onLeave, onFrameLoad } = usePausableParcel(tokenId);

  return (
    <div
      ref={boxRef}
      className={`relative ${className}`}
      style={{ width, height, overflow: 'hidden', border: '1px solid var(--border-color)', borderRadius: '4px', ...style }}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <img
        src={parcelImage(tokenId)}
        alt={alt ?? `Parcel ${tokenId}`}
        width={width}
        height={height}
        loading="lazy"
        style={{ display: 'block', objectFit: 'cover' }}
      />
      {html && (
        // pointer-events:none so a click still reaches whatever wraps this: the
        // frame is sandboxed without allow-same-origin, so a click landing inside
        // it would go nowhere. Hidden until it has drawn, so the still shows
        // through rather than a blank frame.
        <iframe
          ref={frameRef}
          srcDoc={html}
          title={`Parcel ${tokenId} animation`}
          scrolling="no"
          sandbox="allow-scripts"
          aria-hidden="true"
          tabIndex={-1}
          onLoad={onFrameLoad}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: ART_W,
            height: ART_H,
            border: 'none',
            display: 'block',
            pointerEvents: 'none',
            opacity: shown ? 1 : 0,
            transform: `scale(${width / ART_W})`,
            transformOrigin: 'top left',
          }}
        />
      )}
    </div>
  );
}
