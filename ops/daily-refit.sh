#!/usr/bin/env bash
# daily-refit.sh — refit the pricing model against the freshest sales, every 24h.
#
# WHY THIS EXISTS
# On 2026-09-23 every estimate on the site was running ~15% high. Nothing had
# broken: the coefficients were fitted on 2026-09-03 and the floor_calibration
# constant with them. Over the next three weeks the listing floor rose 20% while
# transacted prices stayed flat, so the ratio the constant encodes moved from 0.93
# to 0.77 — and nothing re-measured it. A plain parcel (#9322) was quoted 11.6%
# above floor, listed at floor, and sold 14% below it.
#
# A model fitted once and left alone does not stay correct; it decays quietly,
# because the inputs keep moving and nothing shouts. The fix is cadence.
#
# WHY IT RUNS HERE AND NOT ON RENDER
# The sales DB (~15MB SQLite, 20k sales) is deliberately never pushed — it is
# built from the OpenSea API with a key that stays on this machine. The fit also
# needs Python with numpy/scikit-learn. The deployed backend has none of that. So
# this machine is the only place a refit can happen; it commits the artifacts and
# pushes, and Render/Vercel deploy from that.
#
# ORDER MATTERS
#   1. sample the live floor      — calibrate-floor needs a live sample from TODAY,
#                                   or it refuses (CALIB_MAX_AGE_DAYS)
#   2. catchup + enrich           — the freshest sales, which is the whole point
#   3. build_floor_index          — the endogenous deflator the fit trains against
#   3c. dream history             — when each parcel left Terrain (chain), so the
#                                   views give every sale its mode at the time
#   4. views + priors             — model_eligible, floor_at_sale, thin-trait priors
#   4b. rare-type anchors         — the latest sale of each ultra-rare type
#   5. fit_hedonic.py             — writes pricing-v2-coeffs.json
#   6. calibrate-floor --write    — MUST be last: the fit overwrites the JSON that
#                                   holds floor_calibration
#   7. verify, then commit + push
#
# Failures stop the run and leave production on the last good coefficients. That is
# the right default: a stale-but-known model beats an unvalidated one.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SALES="$REPO/sales database"
ENV_FILE="$REPO/backend/.env"
LOG_DIR="$REPO/ops/logs"
LOCK_DIR="/tmp/terraforms-daily-refit.lock"
FH_LOCK_DIR="/tmp/terraforms-floor-history.lock"
FH_LOCK_HELD=0
FH_LOCAL=""
TOUCHED_ARTIFACTS=0
REGEN_ARTIFACTS=(
  backend/src/pricing-v2-coeffs.json
  "sales database/v1-priors.json"
  backend/src/sales-history.json
  backend/src/floor-index.json
  backend/src/minted-traits.json
  backend/src/grail-anchors.json
  backend/src/sale-bids.json
  backend/src/desirable-parcels.json
  "sales database/order-totals.json"
  backend/src/not-sales.json
  frontend/public/data
)

mkdir -p "$LOG_DIR"
exec > >(tee -a "$LOG_DIR/daily-refit.log") 2>&1
echo "=============================================================="
echo "[refit] start $(date -u +%FT%TZ)"

# A refit takes minutes and the schedule is daily, but a machine asleep over
# several fire times can wake to a backlog. One at a time.
#
# mkdir, not flock: macOS ships no flock(1). mkdir is atomic on every filesystem
# that matters, and the PID file lets a run orphaned by a hard kill be cleared
# rather than blocking every future run.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if [ -f "$LOCK_DIR/pid" ] && ! kill -0 "$(cat "$LOCK_DIR/pid")" 2>/dev/null; then
    echo "[refit] clearing stale lock from dead pid $(cat "$LOCK_DIR/pid")"
    rm -rf "$LOCK_DIR"; mkdir "$LOCK_DIR" 2>/dev/null || { echo "[refit] lock race — exiting"; exit 0; }
  else
    echo "[refit] another run holds the lock — exiting"; exit 0
  fi
fi
echo $$ > "$LOCK_DIR/pid"

cleanup() {
  local rc=$?
  # Self-healing rollback: if any step after mutating tracked pricing artifacts
  # failed before commit, restore those regenerated artifacts (leaving
  # floor-history.json intact) so tomorrow's scheduled run is not wedged on a
  # dirty working tree.
  if [ "$rc" -ne 0 ] && [ "$TOUCHED_ARTIFACTS" -eq 1 ]; then
    echo "[refit] rolling back uncommitted pricing artifacts so the next scheduled run can proceed"
    (
      cd "$REPO"
      git checkout -q -- "${REGEN_ARTIFACTS[@]}" 2>/dev/null || true
      git clean -fdq -- frontend/public/data 2>/dev/null || true
    )
  fi
  [ -n "$FH_LOCAL" ] && rm -f "$FH_LOCAL"
  [ "$FH_LOCK_HELD" -eq 1 ] && rm -rf "$FH_LOCK_DIR"
  rm -rf "$LOCK_DIR"
}
trap cleanup EXIT

acquire_fh_lock() {
  local waited=0
  while ! mkdir "$FH_LOCK_DIR" 2>/dev/null; do
    if [ -f "$FH_LOCK_DIR/pid" ] && ! kill -0 "$(cat "$FH_LOCK_DIR/pid")" 2>/dev/null; then
      rm -rf "$FH_LOCK_DIR"
      continue
    fi
    waited=$((waited + 1))
    [ "$waited" -ge 60 ] && fail "timed out waiting for $FH_LOCK_DIR"
    sleep 0.25
  done
  echo $$ > "$FH_LOCK_DIR/pid"
  FH_LOCK_HELD=1
}

release_fh_lock() {
  rm -rf "$FH_LOCK_DIR"
  FH_LOCK_HELD=0
}

fail() { echo "[refit] FAILED: $*"; exit 1; }

[ -f "$ENV_FILE" ] || fail "no backend/.env (needs ALCHEMY_API_KEY, OPENSEA_API_KEY)"
[ -f "$SALES/terraforms_sales.db" ] || fail "no sales DB at $SALES"
[ -x "$SALES/.venv/bin/python" ] || fail "no python venv at $SALES/.venv"

cd "$REPO"
# Refuse to run on top of someone's half-finished work: this script commits, and
# it must only ever commit the artifacts it regenerated.
#
# floor-history.json is deliberately NOT in this check. The hourly floor-sample
# agent appends to it and never commits, so it is dirty almost all the time —
# checking it made every scheduled run refuse. Its only writers are the sampler,
# the pre-push hook and step 1 below, all append-only, so committing whatever it
# holds is exactly what the next push would do anyway.
if [ -n "$(git status --porcelain -- "${REGEN_ARTIFACTS[@]}")" ]; then
  fail "pricing artifacts already modified in the working tree — resolve by hand first"
fi
git rev-parse --abbrev-ref HEAD | grep -qx main || fail "not on main"

# Catch up with origin/main first. Pushes from a worktree move origin/main without
# moving this checkout, and a refit built on stale code can't be pushed: on
# 2026-12-10 the push was rejected (non-fast-forward) after a model built with the
# old grail-anchor builder. floor-history.json is dirty here almost always and is
# appended to upstream by the pre-push hook, so it is set aside, the checkout
# fast-forwarded, and the two copies merged (merge-floor-history.js). Coordinated
# with append-floor-history.js via $FH_LOCK_DIR so the hourly sampler can't race.
FH=backend/src/floor-history.json
FH_LOCAL="$(mktemp)"
acquire_fh_lock
cp "$FH" "$FH_LOCAL"
git checkout -q -- "$FH"
if ! git fetch -q origin main; then
  cp "$FH_LOCAL" "$FH"
  release_fh_lock
  fail "fetch origin"
fi
if ! git merge -q --ff-only origin/main; then
  cp "$FH_LOCAL" "$FH"
  release_fh_lock
  fail "main has commits origin/main lacks: resolve by hand (git log origin/main..main)"
fi
if ! node backend/scripts/merge-floor-history.js "$FH" "$FH_LOCAL" "$FH"; then
  cp "$FH_LOCAL" "$FH"
  release_fh_lock
  fail "floor history merge"
fi
release_fh_lock
rm -f "$FH_LOCAL"
FH_LOCAL=""

echo "[refit] 1/7 sampling live floor"
node --env-file="$ENV_FILE" backend/scripts/append-floor-history.js || fail "floor sample"

TOUCHED_ARTIFACTS=1

# Repair parcels whose traits changed on-chain since the last bake (a dream, a
# terraform, an antenna switched): the public terraformexplorer indexer flags
# disagreements and each one is re-read from chain before anything is written.
# Advisory — a third-party outage must not block the refit.
echo "[refit] 1b/7 cross-check traits snapshot against the public indexer"
node --env-file="$ENV_FILE" backend/scripts/crosscheck-indexer.js || echo "[refit] WARNING: traits cross-check failed — keeping the snapshot as is"

cd "$SALES"
echo "[refit] 2/7 catchup + enrich"
node catchup.js      || fail "catchup"
# The same sales as the sales bot, read from the chain by the same rules: adds what
# OpenSea missed, and the sales paid partly in parcels, which it never lists
# (2026-12-16). Not fatal: the next run re-reads from where this one stopped.
node chain_sales.js  || echo "[refit] WARNING: chain sales not read — sales since the last run come from OpenSea alone"
node chain_sales.js --check || echo "[refit] WARNING: the sales bot and the site disagree about a sale (MISMATCH lines above)"
# A defaulted borrower buying back foreclosed collateral is not a sale (2026-12-24):
# listed in backend/src/not-sales.json, which the floor index, the export, the fit
# and the site's sales and volume leave out. Needs ArtGod on this machine. Not
# fatal: a night it cannot check, the next run still looks back 30 days.
node find_loan_buybacks.js || echo "[refit] WARNING: loan buybacks not checked — a buyback since the last run would count as a sale until the next run"
node enrich_tokens.js || fail "enrich_tokens"
node enrich_usd.js   || fail "enrich_usd"

echo "[refit] 3/7 floor index"
node build_floor_index.js >/dev/null || fail "build_floor_index"

# The site's sales page serves every sale from this export. Not fatal: a failed
# export leaves yesterday's file in place, which beats blocking the model refit.
# What the buyer paid for each bundle order, from the chain (OpenSea repeats the
# order total on every leg for some orders and splits it for others;
# 2026-12-09). Reads only new orders. Not fatal: an order not read yet falls back
# to the exchange's convention in the export.
echo "[refit] 3a/7 bundle order totals"
node build_order_totals.js || echo "[refit] WARNING: bundle order totals not read — the export uses each exchange's convention"

echo "[refit] 3b/7 export sales history"
node export_sales_history.js || echo "[refit] WARNING: sales history export failed — keeping the previous export"

# The best bid on each parcel when it sold, from the bidding bot's intel collector
# on this machine (since 2026-10-28), so /sales grades a sale against max(model,
# highest bid) as the site values parcels (2026-12-08). Not fatal.
echo "[refit] 3b2/7 bids standing at each sale"
node export_sale_bids.js || echo "[refit] WARNING: sale bids not exported — keeping the previous file"

# The public open-data release behind the stats page's download: on the first run
# of each month, every sale through the end of the month before, with its SHA-256
# (export_sales_dataset.js --if-due does nothing the rest of the month). Not fatal:
# a failure leaves last month's release up and the next run tries again.
echo "[refit] 3b'/7 open-data sales release (monthly)"
node export_sales_dataset.js --if-due || echo "[refit] WARNING: open-data sales release failed — last month's release stays up"

echo "[refit] 3c/7 dream history (each sale's mode at the time)"
# When each parcel left Terrain, from the chain (Daydreaming/Terraformed events),
# so a sale reads in the mode the parcel was in when it sold. Incremental; on a
# failure the table keeps what it had and only parcels dreamed since read wrong.
node build_dream_history.js || echo "[refit] WARNING: dream history not updated — parcels dreamed since the last run read as their current mode"
echo "[refit] 4/7 views + priors"
node -e "require('better-sqlite3')('terraforms_sales.db').exec(require('fs').readFileSync('views.sql','utf8'))" || fail "views"
node build_priors.js >/dev/null || fail "build_priors"

# The ultra-rare types (seeds, Godmode, Lith0, Plague, levels 1/20) are valued from
# their own latest sale (2026-12-08; backend/src/grails.js), so a new sale
# of one moves its whole group the night it lands. Needs the views (floor index and
# mode at each sale). Not fatal: a failure keeps the previous anchors.
echo "[refit] 4b/7 rare-type anchors (latest sale of each)"
node build_grail_anchors.js || echo "[refit] WARNING: rare-type anchors not rebuilt — keeping the previous ones"

echo "[refit] 5/7 fit"
cp pricing-v2-coeffs.json pricing-v2-coeffs.prev.json 2>/dev/null || true
.venv/bin/python fit_hedonic.py || fail "fit_hedonic"

echo "[refit] 6/7 calibrate"
# Order matters. calibrate-floor solves the constant against the multiples it is
# correcting, and it loads them through backend/src/hedonicModel.js — so the new
# fit has to be in place BEFORE it runs, or it would calibrate yesterday's model
# and write the answer against today's.
#
# fit_hedonic.py also rewrites the coefficients without floor_calibration, so the
# previous value is carried across first: the model needs a constant to load, and
# calibrate-floor divides that same constant back out.
node -e '
  const fs = require("fs");
  const src = "pricing-v2-coeffs.json";
  const dst = process.argv[1];
  const fresh = JSON.parse(fs.readFileSync(src, "utf8"));
  if (!fresh.floor_calibration && fs.existsSync(dst)) {
    const old = JSON.parse(fs.readFileSync(dst, "utf8"));
    if (old.floor_calibration) fresh.floor_calibration = old.floor_calibration;
  }
  fs.writeFileSync(src, JSON.stringify(fresh, null, 2));
' "$REPO/backend/src/pricing-v2-coeffs.json" || fail "carrying floor_calibration across the fit"
cp pricing-v2-coeffs.json "$REPO/backend/src/pricing-v2-coeffs.json"

# Refuses on too few sales, an implausible value or an implausible jump.
node calibrate-floor.js --write || fail "calibrate-floor (see reason above; production keeps the previous coefficients)"

# Record standing funded item offers above the freshly calibrated model so parcels
# with 3+ months of sustained high bids can be tagged "Uniquely desirable" (2026-12-23).
# Not fatal: a failure keeps yesterday's file.
echo "[refit] 6b/7 record daily high-bid history"
node record_high_bids.js || echo "[refit] WARNING: high-bid history not updated — keeping the previous file"

echo "[refit] 7/7 verify"
cd "$REPO"
node ops/verify-model.js || fail "verification (production keeps the previous coefficients)"
# Structural guarantees (bid <= ask on every parcel, fitted flags applied, Tier-2
# collapsed) against the coefficients about to ship.
(cd backend && npm test --silent >/dev/null 2>&1) || fail "backend tests (production keeps the previous coefficients)"

ARTIFACTS=(backend/src/floor-history.json "${REGEN_ARTIFACTS[@]}")
if [ -z "$(git status --porcelain -- "${ARTIFACTS[@]}")" ]; then
  TOUCHED_ARTIFACTS=0
  echo "[refit] no artifact changed — nothing to ship"
  exit 0
fi

git add "${ARTIFACTS[@]}"
git commit -q -m "model: daily refit $(date -u +%F)

Automated by ops/daily-refit.sh. Coefficients refitted against sales through
$(date -u +%F); floor_calibration re-solved against the last 30 days of settled
sales at the live floor in effect when each one sold; the sales history the site
serves re-exported from the sales DB (and, on the first run of a month, the
open-data release of it); minted-traits.json repaired for any parcel the
indexer cross-check found changed on-chain.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
TOUCHED_ARTIFACTS=0

# The pre-push hook appends a floor sample and exits 1 asking for a re-push; the
# sample it wants is already in this commit, so the second push is the real one.
git push -q || git push -q || fail "push"
echo "[refit] pushed $(git rev-parse --short HEAD)"
echo "[refit] done $(date -u +%FT%TZ)"
