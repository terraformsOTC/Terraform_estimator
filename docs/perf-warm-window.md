# Terraforms Estimator — slow every morning after the daily redeploy

Paste-ready brief for a fresh session. Self-contained: assumes no prior context.

## TL;DR

A user reported the Estimator was slow. The site and API are healthy the rest of
the day (page load <1s, API TTFB 0.2–0.8s, no 5xx or timeouts in a week of hourly
checks). The one real degradation is a **~50-minute window every morning** after the
backend's daily redeploy, while the in-memory parcel store re-warms from chain. Any
request that touches an un-warmed parcel (images, estimates, wallet pages) is slow
during that window and competes for a small RPC budget. Want: eliminate the cold
window so the backend serves from a warm store immediately on boot.

## System shape

- Repo: `github.com/terraformsOTC/Terraform_estimator`. Local on the Mac mini at
  `~/dev/Terraforms Estimator`.
- **Frontend** → Vercel, `https://www.terraformestimator.xyz`. Next.js. Thumbnails
  reach browsers through an edge proxy route `frontend/src/app/img/[tokenId]/route.js`
  that caches the backend's `/image/:id` on Vercel's edge (verified MISS→HIT).
- **Backend** → Render, `https://terraform-estimator.onrender.com`. Express,
  `backend/src/server.js`, started with `node src/server.js`. Render **auto-deploys
  on every push to the repo's default branch**, which restarts the process.
- **Daily model refit** runs on the Mac mini (not Render) at ~03:20 UTC:
  `ops/daily-refit.sh` retrains the pricing model and **pushes to GitHub**. That push
  is what triggers Render (and Vercel) to redeploy. So the backend **cold-starts once
  a day** purely as a side effect of the model push — even though the push only
  changes model coefficients and data files, not the image-serving code.
- RPC is public and rate-limited: `backend/src/rpcLimiter.js` wraps ethers in a
  `CappedJsonRpcProvider` — **one shared budget of 8 concurrent requests** for the
  whole process (routes, warm pass, poller); up to 400 queue, then new ones fail fast
  with "RPC busy". RPC_URL is `ethereum.publicnode.com` (the Alchemy key is dead).

## The parcel store and the warm window

`backend/src/parcelStore.js` holds every minted parcel's tokenURI document in memory:
`Map<tokenId, { name, attributes, svgGz, fetchedAt }>`, ~61 MB of gzipped SVG, ~95 MB
RSS. While it's warm, `/image`, `/estimate`, `/wallet` and the feeds answer from RAM
with **zero per-request RPC**. On a miss, `get()` falls back to `load()` = one live
RPC read of that parcel (concurrent callers share it via an in-flight map).

At boot (`server.js` ~line 2726) it runs:

```js
parcelStore.warm({ concurrency: 4, delayMs: 400 });   // reads all 9,911 parcels
```

That's ~9,911 parcels in batches of 4 with a **400 ms delay between batches** →
~2,478 batches × (400 ms + RPC round-trip) and it shares the 8-slot RPC cap.

**Measured**: boot 03:21 UTC → store fully warm 04:12 UTC = **51 min** (2026-12-07).
Dec 5 was ~53 min. (`CLAUDE.md` still claims "~17 min" — that estimate is stale; the
real window is ~3×.) The `delayMs: 400` is deliberately gentle so the warm pass
doesn't get the public RPC rate-limited.

**During the window** the process is up and feeds/model-backed pages (stats, sales,
listings *data*) are fine, but every image/estimate/wallet request for a not-yet-warmed
parcel does a live RPC read, and those reads contend with the warm pass for the 8 RPC
slots. Net effect for a user browsing ~03:20–04:15 UTC: slow thumbnails, slow estimate
pages, slow wallet pages. That is the reported slowness.

Not the cause, for completeness: a parcel's SVG is **not immutable** (it changes on
Daydream/Terraform/antenna events), so the store can't just be frozen — an event
poller already re-reads changed parcels within ~a minute and drops cached owners on
Transfer. Any snapshot approach must refresh in the background.

Current facts to re-verify in the fresh session:
- `curl -s https://terraform-estimator.onrender.com/health` → `parcels.warmedAt`,
  `uptimeSeconds`, `rpc.*` counters. Compare `warmedAt` to boot (`now - uptimeSeconds`)
  to see the live warm gap.
- No graceful-shutdown handler in the backend, no `render.yaml` in the repo, backend
  writes nothing to disk at runtime → Render service is currently stateless with an
  ephemeral filesystem. A persist fix needs a Render **persistent disk** add-on or
  external object storage.

## Proposed solutions (ranked)

**1. Persist the parcel store across deploys — the real fix.**
Serialize the `docs` Map (SVGs are already gzipped, ~61 MB) to durable storage; on
boot, load the snapshot in seconds, start serving immediately, then kick a background
`warm({ force: true })` to bring it current. Collapses the 50-min cold window to
near-zero. Two ways to make it durable on Render:
  - **1a. Render persistent disk** (simplest): mount a disk, write the snapshot on an
    interval and on SIGTERM (Render sends SIGTERM before redeploy), read it on boot.
    Adds a paid disk + a graceful-shutdown handler the backend doesn't have yet.
  - **1b. External object storage** (keeps Render stateless): the mini already reads
    every parcel during the refit — have `daily-refit.sh` write the SVG snapshot and
    upload it (S3 / Cloudflare R2), backend fetches it on boot. One 61 MB object,
    overwritten daily; don't commit it to git.
Staleness is bounded (≤~24 h at boot) and the background refresh + event poller make
it current within minutes — but the store is never cold.

**2. Warm the hot parcels first (cheap mitigation, do regardless).**
Order the warm pass by likely traffic — current listings, near-floor parcels, recently
viewed — so the parcels users actually open are ready in the first minute and the long
tail fills in behind. Big perceived-latency win, no new infra, complements #1.

**3. Prioritise user requests over the warm pass during the window.**
Have the warm pass yield when user-driven RPC reads are in flight (or give it its own
smaller slice of the 8-slot cap) so a browsing user isn't queued behind warm-up reads.
Reduces contention without extra infra; partial.

**4. Decouple the model deploy from the backend restart — the clean long-term shape.**
The daily push only changes pricing coefficients + data, not image-serving code. If the
backend hot-reloaded those files (or fetched coefficients from an external store on an
interval) instead of needing a process restart, the daily refit wouldn't cold-start the
parcel store at all — the store would only reset on real code deploys. Bigger change
(split the service, or externalise the model artifact), but removes the root cause.

**5. Speed the warm pass (partial, careful).**
Raise concurrency / drop `delayMs`, or give the warm pass a dedicated uncapped provider,
or a faster/paid RPC. Cuts the window but risks getting the public RPC rate-limited;
doesn't eliminate cold starts. Lowest-value on its own.

**Recommended path:** #1b (persist + background refresh) as the fix, with #2 (hot-first
warm order) as an immediate cheap win, and #4 noted as the clean long-term architecture.

## Constraints for whoever implements this

- Nothing to mainnet / no on-chain anything here — this is infra only.
- The daily refit (`ops/daily-refit.sh`, 04:20-ish launchd on the mini) **pushes main**;
  an hourly bidding sync needs the mini's checkout on `main`. Do any backend branch work
  in a **git worktree**, never leave the main checkout on a branch.
- RPC is public and capped — don't add an unbounded RPC fan-out.
- Verify any serving change against `/health` and by timing `/image`, `/estimate`,
  `/wallet` right after a simulated cold boot.

---

## Status (2026-12-07): verified and fixed

Verified against the code and the live /health: boot 03:21:01 UTC (41 s after the refit's model build), store
warm at 04:12:04 = 51.0 min; `warm({ concurrency: 4, delayMs: 400 })` at boot; 8 RPC slots / 400 queued;
9,911 docs, 61,042,882 bytes of gzipped SVG; no render.yaml, no SIGTERM handler, nothing on disk; CLAUDE.md's
"~17 min" was stale (now corrected).

Fixed without new infrastructure, by a variant of #1: **the new instance takes the store from the old one
before it listens** (`backend/src/parcelHandoff.js`). Render keeps all traffic on the old instance until the new
one opens its port (up to 15 min), then stops the old one 60 s later; so a request to the service's own URL made
before listening can only reach the old, warm instance. The store streams across (~61 MB, seconds), the event
poller resumes from the old poller's block, and a gentle full re-read follows 10 min later. No disk, no S3/R2, no
snapshot in git, Render stays stateless and keeps zero-downtime deploys. Falls back to the old warm-up when
nothing answers (first deploy of the change, crash restarts). #2 and #3 now only matter for those rare cold
starts; #4 is still the clean long-term split but no longer urgent.
