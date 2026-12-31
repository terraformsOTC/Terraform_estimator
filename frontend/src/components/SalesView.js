'use client';

import { EthIcon, PropertyStack, WalletLink, RareStar, RareListNote } from './shared';
import ParcelThumb from './ParcelThumb';
import { rareNote } from '@/lib/rareNote.mjs';

// A sale graded against a low-confidence estimate: carries backend lowConfidence,
// rare-type metadata, or live pricingV2 (ignored when graded against floor).
const lowConfOf = (s) => (s.basis === 'estimate'
  ? (s.lowConfidence ? { lowConfidence: s.lowConfidence } : (s.estimateRare ?? s.pricingV2 ?? null))
  : null);

const OPENSEA_BASE = 'https://opensea.io/assets/ethereum/0x4E1f41613c9084FdB9E34E11fAE9412427480e56';

// Shared by both signed ratios on this page: vs-floor (what the table reports)
// and model error (the scorecard stat in the header).
//   negative  →  cleared BELOW the reference  →  green
//   positive  →  cleared ABOVE the reference  →  red
function errorColor(signedError) {
  if (signedError == null) return 'var(--est-delta-none)';
  const mag = Math.abs(signedError);
  if (mag < 0.05) return 'var(--est-delta-neutral)';           // within noise — neutral
  if (signedError < 0) {
    if (mag >= 0.4) return 'var(--est-delta-good-strong)';     // 40%+ under → bright green
    if (mag >= 0.2) return 'var(--est-delta-good-mid)';
    return 'var(--est-delta-good-soft)';
  }
  if (mag >= 0.4) return 'var(--est-delta-bad-strong)';        // 40%+ over  → bright red
  if (mag >= 0.2) return 'var(--est-delta-bad-mid)';
  return 'var(--est-delta-bad-soft)';
}

// Relative for the last month, a date beyond it — "1012d ago" says nothing.
function formatWhen(closingDate) {
  if (!closingDate) return '';
  const secs = Math.floor(Date.now() / 1000) - Number(closingDate);
  if (!Number.isFinite(secs) || secs < 0) return '';
  if (secs < 60)        return `${secs}s ago`;
  if (secs < 3600)      return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400)     return `${Math.floor(secs / 3600)}h ago`;
  if (secs < 30 * 86400) return `${Math.floor(secs / 86400)}d ago`;
  return new Date(closingDate * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export default function SalesView({ data, rows, loading, loadingMore, error, ethUsd, filtered, onLoadMore }) {
  if (loading && !data) {
    return <div className="text-sm opacity-75">[loading sales...]</div>;
  }
  if (error && !data) {
    return <div className="text-sm opacity-70">[error: {error}]</div>;
  }
  if (!data) return null;

  const { total, summary, floor } = data;
  const sales = rows || [];

  // Each sale carries its own basis, decided server-side: a plain parcel that
  // cleared below floor is measured against the floor, everything else against
  // our listed-price estimate. The two are never pooled — a figure across mixed
  // references would not mean anything. Totals cover every matching sale, not
  // just the rows loaded so far.
  return (
    <div style={{ opacity: loading ? 0.5 : 1 }}>
      <SalesHeadline total={total} summary={summary} floor={floor} ethUsd={ethUsd} filtered={filtered} />

      {error && <p className="mb-4 text-xs opacity-70">[error: {error}]</p>}

      {sales.length === 0 ? (
        <p className="text-sm opacity-75">{filtered ? 'no sales match these filters.' : 'no sales.'}</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="text-sm border-collapse w-full sm:min-w-[620px] min-[1180px]:table-fixed">
              <thead>
                <tr className="text-xs opacity-50 uppercase tracking-widest text-left">
                  <th className="pb-3 pr-4 font-normal min-[1180px]:w-[6%]">id</th>
                  <th className="pb-3 pr-4 font-normal min-[1180px]:w-[12.5%]">price</th>
                  <th className="pb-3 pr-4 font-normal hidden sm:table-cell min-[1180px]:w-[8%]">image</th>
                  <th className="pb-3 pr-4 font-normal min-[1180px]:w-[17.5%]">properties</th>
                  <th className="pb-3 pr-4 font-normal hidden lg:table-cell min-[1180px]:w-[13%]">from</th>
                  <th className="pb-3 pr-4 font-normal hidden lg:table-cell min-[1180px]:w-[13%]">to</th>
                  <th className="pb-3 pr-4 font-normal hidden sm:table-cell min-[1180px]:w-[7.5%]">time</th>
                  <th className="pb-3 pr-4 font-normal hidden md:table-cell min-[1180px]:w-[9.5%]">model</th>
                  <th className="pb-3 pr-4 font-normal">diff</th>
                  <th className="pb-3 font-normal hidden sm:table-cell">market</th>
                </tr>
              </thead>
              <tbody>
                {sales.map((s, i) => (
                  <SaleRow key={s.eventId || `${s.tokenId}-${s.closingDate}`} sale={s}
                    bundleEdge={bundleEdge(sales, i)} />
                ))}
              </tbody>
            </table>
            <RareListNote show={sales.some(s => rareNote(lowConfOf(s), s.basis === 'estimate' ? s.traits : null))} className="hidden md:block" />
          </div>
          <div className="mt-4 flex items-center gap-3 text-xs">
            {sales.length < total && (
              <button className="btn-primary btn-sm text-xs" onClick={onLoadMore} disabled={loadingMore}>
                {loadingMore ? '[loading...]' : '[load more]'}
              </button>
            )}
            <span className="opacity-40">showing {sales.length.toLocaleString('en-US')} of {total.toLocaleString('en-US')}</span>
          </div>
        </>
      )}
    </div>
  );
}

// The first page is rendered on the server (app/sales/page.js), so numbers use one
// fixed locale: the server's HTML and the browser's first render must agree.
function SalesHeadline({ total, summary, floor, ethUsd, filtered }) {
  const since = summary?.first ? new Date(summary.first * 1000).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : null;
  return (
    <div className="mb-6 text-xs opacity-50">
      {total.toLocaleString('en-US')} {total === 1 ? 'sale' : 'sales'}{filtered ? ' match' : ''}
      {since ? ` since ${since}` : ''}
      {summary?.volume != null && <>{' · '}{summary.volume.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ETH volume</>}
      {floor != null && <>{' · '}floor {floor.toFixed(2)} ETH{ethUsd ? ` / $${Math.round(floor * ethUsd).toLocaleString('en-US')}` : ''}</>}
    </div>
  );
}

// Prices are always quoted to 2 decimals (2026-12-18).
const formatEth = (n) => n.toFixed(2);

const NAMED = 3;
function ParcelList({ ids }) {
  const named = ids.slice(0, NAMED);
  return named.map((id, i) => (
    <span key={id}>{i ? ', ' : ''}<a className="whitespace-nowrap" href={`/?token=${id}`}>#{id}</a></span>
  ));
}

// The price line the sales bot posts (2026-12-16: the two say the same about a sale):
// "11.5 WETH + #2440 (take-bid)". The parcels a buyer gave on top of the cash are part
// of the price, on a line of their own so they don't widen the table (2026-12-17);
// take-ask is a listing bought, take-bid an offer accepted.
function PriceLine({ sale }) {
  const { displayPrice, currency, side, paidWith } = sale;
  const ids = paidWith?.tokenIds || [];
  const more = ids.length - NAMED;
  const others = paidWith?.otherNfts || 0;
  return (
    <>
      <span className="whitespace-nowrap">{formatEth(displayPrice ?? sale.salePrice)} {currency}</span>
      {ids.length > 0 && <span className="block">+ <ParcelList ids={ids} />{more > 0 && `, ${more} more`}</span>}
      {others > 0 && <span className="block whitespace-nowrap">+ {others} other NFT{others === 1 ? '' : 's'}</span>}
      {side && (
        <span className="block text-xs opacity-50" title={side === 'bid' ? 'the seller accepted an offer' : 'the buyer took a listing'}>
          take-{side}
        </span>
      )}
    </>
  );
}

// A bundle order has one real price, its total, shown on every parcel in it. This
// parcel's share is ours: the total split by our estimate of each parcel when it sold
// (salesHistory.js allocateBundles; 2026-12-09).
function BundleNote({ legs, others, share, inferred }) {
  const rest = others.length - NAMED;
  const title = `Sold together in one order${others.length ? ` with ${others.map((id) => `#${id}`).join(', ')}` : ''}. `
    + 'The price is for the whole order. The share is our split of it, by our estimate of each parcel when it sold.';
  return (
    <span className="block text-xs opacity-50" title={title}>
      bundle of {legs}
      {others.length > 0 && <> with <ParcelList ids={others} />{rest > 0 && `, ${rest} more`}</>}
      {inferred && <span className="block opacity-70">this parcel ≈{'\u00a0'}{formatEth(share)}</span>}
    </span>
  );
}

// The legs of one bundle order sit in consecutive rows; their thumbnails share
// one box, closed at the first and last leg on the page.
function bundleEdge(sales, i) {
  const s = sales[i];
  if (s.kind !== 'bundle' || !s.txHash) return null;
  const same = (o) => o && o.kind === 'bundle' && o.txHash === s.txHash;
  return { top: !same(sales[i - 1]), bottom: !same(sales[i + 1]) };
}

// Every cell starts on the same line (2026-12-17): the text cells share the first
// line's baseline, and the picture's top edge sits at the top of its capitals.
const CELL = 'py-4 pr-4 align-baseline';
const THUMB_TOP = 21;   // px from the row's top edge to the picture: py-4, then to the capitals
const THUMB_W = 67;
const THUMB_H = 97;
const BUNDLE_LINE = '2px solid var(--est-bundle-line)';
const BUNDLE_PAD = 8;   // px from a thumbnail to the outside of the outline, every side

// Drawn round the thumbnail itself rather than as the cell's borders, so it sits
// the same distance from the image on all four sides instead of following the
// column's width. The thumbnail is at the cell's left edge (pl-0: a browser's
// default 1px cell padding made the left gap 2px wider) and THUMB_TOP down; the
// sides run the full row height so consecutive legs join, and the top and bottom
// close at the first and last leg on the page.
function BundleOutline({ edge }) {
  return (
    <span
      aria-hidden="true"
      style={{
        position: 'absolute',
        pointerEvents: 'none',
        boxSizing: 'border-box',
        left: -BUNDLE_PAD,
        width: THUMB_W + 2 * BUNDLE_PAD,
        top: edge.top ? THUMB_TOP - BUNDLE_PAD : 0,
        bottom: edge.bottom ? `calc(100% - ${THUMB_TOP + THUMB_H + BUNDLE_PAD}px)` : 0,
        borderLeft: BUNDLE_LINE,
        borderRight: BUNDLE_LINE,
        borderTop: edge.top ? BUNDLE_LINE : 'none',
        borderBottom: edge.bottom ? BUNDLE_LINE : 'none',
      }}
    />
  );
}

function SaleRow({ sale, bundleEdge }) {
  const { tokenId, traits, pricing, salePrice, basis, reference, vsReference, closingDate, seller, winner, sellerEns, winnerEns, sellerOpenSea, winnerOpenSea, kind, legs, bundleWith, priceInferred, paidWith, paidValue, position, antennaOn } = sale;
  // The column next to the percentage is the number the percentage was measured
  // against, and it is labelled with which basis that was. The row must state
  // one comparison, not two — showing a reference the figure was not computed
  // from is how #8414 came to display v1's 0.321 beside a figure off v2's 0.242.
  const errColor = errorColor(vsReference);
  const errLabel = vsReference == null
    ? '—'
    : `${vsReference > 0 ? '+' : ''}${(vsReference * 100).toFixed(1)}%`;

  return (
    <tr
      className="border-b"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <td className={CELL}>
        <a href={`/?token=${tokenId}`} className="no-underline opacity-90">
          #{tokenId}
        </a>
      </td>
      <td className={CELL}>
        <PriceLine sale={sale} />
        {kind === 'bundle' && (
          <BundleNote legs={legs} others={bundleWith || []} share={salePrice} inferred={priceInferred} />
        )}
      </td>
      <td
        className="pb-4 pr-4 pl-0 align-top hidden sm:table-cell"
        title={bundleEdge ? 'sold together in one bundle' : undefined}
        style={{ paddingTop: THUMB_TOP, position: bundleEdge ? 'relative' : undefined }}
      >
        {bundleEdge && <BundleOutline edge={bundleEdge} />}
        <a href={`/?token=${tokenId}`}>
          <ParcelThumb tokenId={tokenId} width={THUMB_W} height={THUMB_H} />
        </a>
      </td>
      <td className={CELL}>
        <PropertyStack traits={traits} pricing={pricing} position={position} antennaOn={antennaOn} />
      </td>
      <td className={`${CELL} hidden lg:table-cell text-xs`}>
        <WalletLink address={seller} ens={sellerEns} openSea={sellerOpenSea} fit />
      </td>
      <td className={`${CELL} hidden lg:table-cell text-xs`}>
        <WalletLink address={winner} ens={winnerEns} openSea={winnerOpenSea} fit />
      </td>
      {/* Relative to the viewer's clock: the server's cached HTML said it earlier. */}
      <td className={`${CELL} hidden sm:table-cell text-xs opacity-55 whitespace-nowrap`} suppressHydrationWarning>
        {formatWhen(closingDate)}
      </td>
      <td className={`${CELL} hidden md:table-cell`}>
        <span className="flex items-baseline gap-1 whitespace-nowrap opacity-70">
          <span className="self-center"><EthIcon width={8} height={13} /></span>
          <span>{reference != null ? reference.toFixed(2) : '—'}{reference != null && <RareStar est={lowConfOf(sale)} traits={basis === 'estimate' ? traits : null} />}</span>
          {basis && <span className="text-xs opacity-50 ml-0.5">{basis === 'floor' ? 'floor' : 'est'}</span>}
        </span>
      </td>
      <td className={CELL}>
        <span
          className="text-xs px-1 font-medium whitespace-nowrap"
          style={{ color: errColor, border: `1px solid ${errColor}`, borderRadius: '3px', opacity: 0.9 }}
          title={paidWith && paidValue > 0 ? `cash plus ${formatEth(paidValue)} ETH, our estimate of the parcels given` : undefined}
        >
          {errLabel}
        </span>
      </td>
      <td className="py-4 align-baseline hidden sm:table-cell">
        <a
          href={`${OPENSEA_BASE}/${tokenId}`}
          target="_blank"
          rel="noopener noreferrer"
          className="btn-primary btn-sm text-xs no-underline whitespace-nowrap"
        >
          [os ↗]
        </a>
      </td>
    </tr>
  );
}
