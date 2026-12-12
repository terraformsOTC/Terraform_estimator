# [terraform estimator]

Price estimator for Terraforms by Mathcastles parcels — [terraformestimator.xyz](https://terraformestimator.xyz).

## Architecture

- **Frontend** — Next.js 15, deployed to Vercel (`frontend/`).
- **Backend** — Node/Express API, deployed to Render (`backend/`).
- **Pricing** — a hedonic model fitted to ~20,000 settled sales (`backend/src/hedonicModel.js`,
  coefficients in `backend/src/pricing-v2-coeffs.json`), scaled by the live collection floor. Each
  parcel gets a range: what it would clear at taking a bid, and at a listing that gets bought.
  Rare specials (Godmode, Plague, seeds, Lith0) fall back to the hand-tuned v1 model, which is also
  served on the unlinked `/legacy` page.
- **Refit** — nightly at 04:20 on the maintainer's machine (`ops/daily-refit.sh`): pull new sales,
  refit, re-calibrate against the last 30 days of sales, verify, test, commit, push. The sales
  database never leaves that machine; the pipeline scripts are in `sales database/`.
- **On-chain** — traits and artwork come straight from the Terraforms contract over Ethereum RPC.

## Local development

```bash
cd backend && npm install
# backend/.env: RPC_URL, ALCHEMY_API_KEY (live floor), OPENSEA_API_KEY (listings and sales feeds)
npm run dev          # :3001

cd frontend && npm install
# frontend/.env.local: NEXT_PUBLIC_API_URL=http://localhost:3001
npm run dev          # :3000
```

`https://ethereum.publicnode.com` works as an RPC. `eth.llamarpc.com` returns null and
`cloudflare-eth.com` fails network detection — don't use either.

Tests: `npm test` in `backend/` (sales comparison rules and model invariants) and in `frontend/`.

## Deployment

Pushing to `main` redeploys both: Render builds the backend, Vercel the frontend. The pre-push
hook appends a live floor sample and commits it, then asks for the push to be run again.

## Maintaining the model

Each module's header says what it does and records the maintainer's decisions behind it, in his words where
he gave them (`backend/src/parcelOffers.js`, `grails.js`, `hedonicModel.js`, `saleBids.js` and so on).
`sales database/fit_hedonic.py` says how the fit is chosen (its header records the backtest behind
the current half-life and regularisation). Repo rules are checks, not prose: `backend/test/repo-rules.test.js`
runs on every push.

## Known issues

1. **X/Y coords:** unminted parcels show `X3/Y4` in the subtitle and minted ones don't; they should match.
2. **1-of-1 unminted parcels** aren't handled separately yet.
3. **Thumbnail weight:** parcel SVGs reach browsers through the edge-cached `/img/:id` proxy, served
   gzipped from memory. Still to do: raster thumbnails (the list view draws a ~30 KB 277x400 SVG into a
   67x97 box, where a 2x WebP is ~2-4 KB), then `srcset`/`sizes` so list rows get the small asset. A
   static pre-baked SVG set won't work: tokenURI changes on daydream, terraform and antenna.

## License

The code is free software under the **GNU Affero General Public License v3.0 or later** ([LICENSE](LICENSE)): you may use, study, change and share it, and if you run a modified version as a service you must offer its source to its users.

The sales data published for download (`frontend/public/data/`, the open-data section of `/stats`) is dedicated to the public domain under **CC0 1.0** ([full text](frontend/public/data/LICENSE-CC0-1.0.txt)): use it for anything, no permission or credit needed.
