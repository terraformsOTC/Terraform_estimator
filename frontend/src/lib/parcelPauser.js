// A parcel that plays while pointed at and holds still, exactly where it was, when
// the pointer leaves: the way terraforms.art's catalogue cards behave (2026-12-24).
//
// The parcel's own HTML (tokenHTML) goes into a sandboxed frame with a small script
// at the top of its <head>. Until the page posts "play" into the frame, that script
// holds the parcel's clock: setInterval callbacks are skipped, requestAnimationFrame
// callbacks wait (the first few run, so a renderer that draws in one shows a
// picture), and every CSS animation is paused. "still" holds it again. Nothing is
// reset, so the next "play" carries on from the same frame. terraforms.art turns CSS
// animations off while still; pausing them instead keeps the colour cycle where it
// stopped too.
//
// Keep in step with the copies on the Lore and Mandalas sites.

export const PAUSER =
  '<script>(function () {' +
  'var still = true, held = [], boot = 3, si = window.setInterval, raf = window.requestAnimationFrame.bind(window);' +
  'var st = document.createElement("style");' +
  'st.textContent = "*,*::before,*::after{animation-play-state:paused!important}";' +
  '(document.head || document.documentElement).appendChild(st);' +
  'window.setInterval = function (fn, ms) { var args = [].slice.call(arguments, 2); return si(function () { if (!still) fn.apply(null, args); }, ms); };' +
  'window.requestAnimationFrame = function (fn) { if (still && boot <= 0) { held.push(fn); return 0; } if (still) boot--; return raf(fn); };' +
  'addEventListener("message", function (e) {' +
  '  if (e.data !== "play" && e.data !== "still") return;' +
  '  still = e.data === "still"; st.disabled = !still;' +
  '  if (!still) { var q = held; held = []; q.forEach(raf); }' +
  '});' +
  '})();</script>';

/** The parcel's HTML with the pauser first in its <head>. */
export function withPauser(html) {
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + PAUSER + html.slice(head.index + head[0].length);
  return PAUSER + html;
}

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const COORD_SLUG = /^\d{1,2}-\d{1,2}-\d{1,2}$/;

const cache = new Map();

/**
 * tokenHTML for a parcel, once per page per parcel.
 * Minted token IDs load from Mathcastles (CORS open); unminted coordinate
 * slugs ("1-0-3") load exact on-chain tokenHTML from the Estimator API.
 */
export function loadParcelHtml(tokenId) {
  const key = String(tokenId);
  if (!cache.has(key)) {
    const url = COORD_SLUG.test(key)
      ? `${API_URL}/unminted/html/${key}`
      : `https://tokens.mathcastles.xyz/terraforms/token-html/${key}`;
    const p = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`token-html ${r.status}`);
        return r.text();
      })
      .catch((err) => {
        cache.delete(key); // a later hover asks again
        throw err;
      });
    cache.set(key, p);
  }
  return cache.get(key);
}
