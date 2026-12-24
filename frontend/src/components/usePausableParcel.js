'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { loadParcelHtml, withPauser } from '@/lib/parcelPauser';

// Hover to play, leave to hold still on the frame reached, hover again to carry on
// (terraforms.art's cards, 2026-12-24); lib/parcelPauser.js says how.
//
// The parcel's HTML loads on the first hover (after a short delay, so a cursor
// crossing a rail of cards loads none of them) and its frame stays, held still,
// while the card is within about two screens; further off, the frame goes and
// the card's still picture is back until the next hover.
const HOVER_DELAY_MS = 140;
const KEEP_MARGIN = '1800px 0px';

export default function usePausableParcel(tokenId) {
  const [html, setHtml] = useState(null);
  const [shown, setShown] = useState(false);
  const boxRef = useRef(null);
  const frameRef = useRef(null);
  const hovered = useRef(false);
  const timer = useRef(null);
  const htmlRef = useRef(null);
  htmlRef.current = html;

  const say = useCallback((what) => {
    frameRef.current?.contentWindow?.postMessage(what, '*');
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!html || !boxRef.current || typeof IntersectionObserver === 'undefined') return undefined;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) { setHtml(null); setShown(false); }
    }, { rootMargin: KEEP_MARGIN });
    io.observe(boxRef.current);
    return () => io.disconnect();
  }, [html]);

  const onEnter = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      hovered.current = true;
      if (htmlRef.current) { say('play'); return; }
      loadParcelHtml(tokenId).then((h) => setHtml(withPauser(h)), () => {});
    }, HOVER_DELAY_MS);
  }, [tokenId, say]);

  const onLeave = useCallback(() => {
    clearTimeout(timer.current);
    hovered.current = false;
    say('still');
  }, [say]);

  const onFrameLoad = useCallback(() => {
    setShown(true);
    if (hovered.current) say('play');
  }, [say]);

  return { boxRef, frameRef, html, shown, onEnter, onLeave, onFrameLoad };
}
