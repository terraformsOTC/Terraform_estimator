import { API_URL } from '@/components/shared';

// Edge-cached proxy for the JSON feeds, the same trick src/app/img/[tokenId] uses
// for parcel SVGs and for the same reason.
//
// The backend is one Render instance in one region with no CDN in front of it.
// Measured warm, /listings is 250ms to first byte and 25ms of transfer — almost
// all of the cost is the round trip, not the payload. Served through here it
// lands on Vercel's edge network instead: the first request for a given feed
// goes to Render, every one after that is answered from the PoP nearest the
// visitor, and it is same-origin so the browser reuses the page's connection
// rather than opening a second one to Render.
//
// The backend already caches these for 30 minutes, so an edge copy is not stale
// in any way the origin was not. `s-maxage` is set well under that: the CDN holds
// it for a minute and revalidates in the background for half an hour, which keeps
// a navigation instant without letting the edge drift further behind than the
// origin already allows.

// Allowlist, not a catch-all `[...path]`: this route is public and unauthenticated,
// so it forwards exactly these read-only endpoints and nothing else. Adding one is
// a deliberate edit.
// Listings refresh every 5 min on the backend (LISTINGS_CACHE_CONTROL); keep edge
// SWR aligned at 300s rather than holding stale prices for 30 min.
const LISTINGS_EDGE_CACHE = 'public, max-age=60, s-maxage=60, stale-while-revalidate=300';
const SALES_EDGE_CACHE = 'public, max-age=60, s-maxage=60, stale-while-revalidate=1800';

// `cacheControl: null` means always no-store. /health reports how old the model is —
// a cached answer would be the one thing that page must never give.
const FEEDS = {
  listings: { path: '/listings', cacheControl: LISTINGS_EDGE_CACHE },
  'listings-slim': { path: '/listings-slim', cacheControl: LISTINGS_EDGE_CACHE },
  // The backend re-reads the offer book every 5 minutes, as it refetches listings.
  offers: { path: '/offers', cacheControl: LISTINGS_EDGE_CACHE },
  sales: { path: '/sales', cacheControl: SALES_EDGE_CACHE },
  health: { path: '/health', cacheControl: null },
};

export async function GET(request, { params }) {
  const { feed } = await params;
  const spec = FEEDS[feed];
  const upstreamPath = spec?.path;
  if (!upstreamPath) {
    return Response.json({ error: 'Unknown feed' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }

  // Only the query params the feeds actually take, so a stray ?foo=1 cannot
  // multiply the number of distinct edge cache entries for the same payload.
  const incoming = new URL(request.url).searchParams;
  const qs = new URLSearchParams();
  for (const key of ['mode', 'limit', 'refresh']) {
    const v = incoming.get(key);
    if (v != null) qs.set(key, v);
  }
  const forced = qs.get('refresh') === '1' || qs.get('refresh') === 'true';

  const target = `${API_URL}${upstreamPath}${qs.toString() ? `?${qs}` : ''}`;

  let upstream;
  try {
    // no-store on the fetch itself: the CDN is the cache layer here, not Next's
    // data cache, which would otherwise hold a copy with its own lifetime.
    upstream = await fetch(target, { cache: 'no-store', headers: { accept: 'application/json' } });
  } catch (err) {
    console.warn(`[feed] ${feed}: upstream unreachable — ${err?.message || err}`);
    return Response.json({ error: 'Upstream unavailable' }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }

  const body = await upstream.text();
  // A 503 from the backend means its own cache is cold or in failure backoff.
  // Never let that get pinned at the edge.
  const cacheControl = spec.cacheControl && upstream.ok && !forced ? spec.cacheControl : 'no-store';

  return new Response(body, {
    status: upstream.status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': cacheControl,
    },
  });
}
