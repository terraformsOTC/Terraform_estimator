Terraforms sales history — Terraform Estimator open data

Every secondary-market sale of a Terraforms parcel (contract 0x4E1f41613c9084FdB9E34E11fAE9412427480e56)
in ETH, WETH or Blur pool ETH, oldest first, one row per parcel sold. Updated monthly; each release covers
whole UTC days up to the date in its name.

Left out: self-trades and wash trades (a wallet selling to itself, or a router's internal leg — never a
real sale), and four 2022 sales in USDC. Nothing else is filtered: anomalous sales are in the data.

Columns:
  sale_time_utc    when the sale settled, ISO 8601 UTC
  unix             the same, as a Unix timestamp (seconds)
  token_id         the parcel, 1-9911
  price            cash price in the currency column. Where paid_parcels is not empty the buyer gave those parcels as well, so it is only part of what was paid. For kind=bundle it is not what this parcel sold for: some orders repeat the order total on every parcel and others split it evenly — use order_total
  currency         ETH (a listing was bought), WETH (an offer was accepted) or BETH (Blur pool ETH, an accepted Blur bid)
  kind             single (one parcel in the transaction), sweep (several parcels, each its own order at its own price) or bundle (one order for several parcels)
  legs             parcels in the same transaction
  buyer            buying wallet
  seller           selling wallet
  tx_hash          the Ethereum transaction
  floor_index_eth  the estimator's daily floor index for that day (12th percentile of clean single-parcel sales over a trailing 14+ day window) — derived, not raw; empty where the index has no value
  order_total      kind=bundle only: what the buyer paid for the whole order, read from the transaction (build_order_totals.js; from the release through 2026-12); empty otherwise
  paid_parcels     parcels the buyer gave on top of the cash, as token ids separated by spaces (read from the chain; from the release through 2026-12); empty for an ordinary sale

The floor and the bid over time (terraforms-floor-bid-through-<date>.csv.gz, from the December 2026 release):
every sample the estimator took of the listing floor, hourly since late September 2026 (before that,
irregular: days apart in places), and from 2026-09-23 the top collection-wide WETH bid beside it.
Columns:
  sample_time_utc    when the sample was taken, ISO 8601 UTC
  unix               the same, as a Unix timestamp (seconds)
  floor_listing_eth  the cheapest listing on OpenSea (Alchemy's OpenSea floor), in ETH
  top_bid_weth       the best collection-wide WETH offer per parcel: ACTIVE, not trait- or token-scoped, the offer total divided by the parcels it asks for. Empty before 2026-09-23 (not yet recorded) or when the lookup failed

Check a download before you use it — each file must match its SHA-256:
  macOS:   shasum -a 256 -c <file>.sha256
  Linux:   sha256sum -c <file>.sha256
  Windows: Get-FileHash <file> -Algorithm SHA256   (compare with the hash in <file>.sha256)
The same checksum is in sales-dataset.json, committed to the public repository, so you can check it
against a source other than the website: https://github.com/terraformsOTC/Terraform_estimator/commits/main/frontend/public/data/sales-dataset.json

Source: on-chain sales collected from the OpenSea API, and since August 2026 from the chain itself
(sales database/ in the repository).

License: Creative Commons Zero v1.0 Universal (public domain dedication), https://creativecommons.org/publicdomain/zero/1.0/ (full text in LICENSE-CC0-1.0.txt).
To the extent possible under law, the publisher waives all copyright and related rights in this data:
use it for anything, no permission or credit needed. The Terraform Estimator code itself is
AGPL-3.0-or-later (https://github.com/terraformsOTC/Terraform_estimator).
