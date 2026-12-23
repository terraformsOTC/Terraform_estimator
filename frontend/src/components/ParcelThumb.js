'use client';

import { useState, useRef, useEffect } from 'react';
import { parcelImage } from './shared';

// Static SVG thumbnail that swaps to the live on-chain tokenHTML animation on
// hover (same tokens.mathcastles.xyz host already allowed by the site CSP for
// ParcelResult and WalletView). A short hover-intent delay keeps quick pointer
// sweeps from spawning dozens of iframes; pointer-events: none on the iframe
// keeps clicks on the wrapping link working.
const HOVER_DELAY_MS = 120;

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
  const [animate, setAnimate] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const timer = useRef(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const enter = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setAnimate(true); }, HOVER_DELAY_MS);
  };
  const leave = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    setAnimate(false);
    setLoaded(false);
  };

  const iframe = animate ? (
    <iframe
      src={`https://tokens.mathcastles.xyz/terraforms/token-html/${tokenId}`}
      title={`Parcel ${tokenId} animation`}
      scrolling="no"
      sandbox="allow-scripts"
      onLoad={() => setLoaded(true)}
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        border: 'none',
        display: 'block',
        pointerEvents: 'none',
        opacity: loaded ? 1 : 0,
        transition: 'opacity 150ms',
      }}
    />
  ) : null;

  if (fill) {
    return (
      <span
        className={`block relative w-full h-full ${className}`}
        onMouseEnter={enter}
        onMouseLeave={leave}
      >
        <img
          src={parcelImage(tokenId)}
          alt={`Parcel ${tokenId}`}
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
      className={`block relative overflow-hidden ${className}`}
      style={{ width, height }}
      onMouseEnter={enter}
      onMouseLeave={leave}
    >
      <img
        src={parcelImage(tokenId)}
        alt={`Parcel ${tokenId}`}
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
