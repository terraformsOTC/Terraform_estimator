'use client';

import { useEffect, useState, useCallback } from 'react';
import Header from '@/components/Header';
import { API_URL, Footer, connectAndRedirect } from '@/components/shared';

// Operator dashboard, linked from the menu as [site health] and carrying the
// site header like every other page, but kept out of search (see layout.js).
//
// It exists because of 2026-09-23: every estimate ran ~15% high for three weeks
// and nothing surfaced it. The coefficients were fitted once and their floor
// calibration with them, and neither had a visible age. An uptime check would
// have been green the whole time, because the API was working perfectly — it was
// answering with stale numbers.
//
// So the top line here is not "is it up", it is "how old is what it is telling
// people". Everything else is context for that question.

// `coarse` drops the decimal. The model rows want the tenth of an hour — the
// whole point there is how close the age is to the 48h threshold. A commit list
// does not: "4d ago" says everything "4.1d ago" was trying to.
function ago(iso, { coarse = false } = {}) {
  if (!iso) return '—';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '—';
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  const h = s / 3600, d = s / 86400;
  if (s < 172800) return `${coarse ? Math.round(h) : h.toFixed(1)}h ago`;
  return `${coarse ? Math.round(d) : d.toFixed(1)}d ago`;
}

const COLLAPSED_COMMITS = 25;

const STATUS_CLASS = {
  good: 'est-status-good',
  warn: 'est-status-warn',
  bad: 'est-status-bad',
  dim: 'opacity-45',
};

function Row({ label, value, tone, hint }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      <span className="text-xs opacity-50 whitespace-nowrap">{label}</span>
      <span className="text-sm text-right">
        <span className={tone ? STATUS_CLASS[tone] : undefined}>{value}</span>
        {hint && <span className="text-xs opacity-35 ml-2">{hint}</span>}
      </span>
    </div>
  );
}

function Panel({ title, status, children }) {
  return (
    <section className="mb-8">
      <div className="flex items-baseline gap-3 mb-2">
        <h2 className="text-sm tracking-widest uppercase opacity-60 m-0 font-normal">{title}</h2>
        {status && <span className={`text-xs ${STATUS_CLASS[status.tone] || ''}`}>{status.label}</span>}
      </div>
      {children}
    </section>
  );
}

export default function HealthPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [log, setLog] = useState(null);
  const [logError, setLogError] = useState(null);
  // 25 is enough to see what shipped this week; the rest is there on request.
  const [logExpanded, setLogExpanded] = useState(false);

  const load = useCallback(() => {
    // Same-origin, through src/app/api/feed — which forwards /health uncached.
    //
    // This used to call the Render origin directly and was the only page left
    // doing so, every other feed having moved behind the proxy. That made it the
    // only page that could fail on anything specific to that hostname: a blocking
    // extension, DNS, a VPN, or the origin waking from idle. Same-origin removes
    // the whole class, and inherits the CSP 'self' allowance for free.
    fetch('/api/feed/health', { cache: 'no-store' })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      })
      .then((d) => { setData(d); setError(null); })
      .catch((e) => {
        // "Failed to fetch" on its own tells an operator nothing about which hop
        // broke, and this page exists for exactly the moment something has.
        setError(`${e.message} — /api/feed/health did not answer. Check the API at ${API_URL}/health directly.`);
      });
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  // Once on mount, not on the 60s tick: commits change far more slowly than the
  // model ages, and the route is edge-cached for five minutes anyway.
  useEffect(() => {
    fetch('/api/changelog')
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      })
      .then(setLog)
      .catch((e) => setLogError(e.message));
  }, []);

  const model = data?.model;
  const calib = data?.calibration;
  const modelTone = model ? (model.stale ? 'bad' : model.ageHours > 26 ? 'warn' : 'good') : 'dim';
  const calibTone = calib ? (calib.stale ? 'bad' : calib.ageHours > 26 ? 'warn' : 'good') : 'dim';

  return (
    <div className="content-wrapper">
      <Header onConnect={connectAndRedirect} onDisconnect={() => {}} />
      <main className="flex-1 px-6 max-w-2xl">
        <div className="mb-8">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            <a href="/" className="no-underline opacity-60 hover:opacity-100">Estimate</a>
            <span> / </span>
            <span>[site health]</span>
          </span>
        </div>

        {error && (
          <div className="mb-8 text-sm est-status-bad inline-block">
            [api unreachable: {error}]
          </div>
        )}

        {data && (
          <>
            <div
              className={`mb-10 px-4 py-3 text-sm ${data.stale ? 'est-status-bad' : 'est-status-good'}`}
              style={{ border: `1px solid ${data.stale ? 'var(--status-bad)' : 'var(--status-good)'}`, borderRadius: '4px' }}
            >
              {data.stale
                ? 'STALE — the model or its calibration is over 48h old. Estimates may be drifting. Check the daily refit on the mac mini.'
                : 'Model and calibration are current. Estimates are being priced off fresh data.'}
            </div>

            <Panel title="Pricing model" status={{ label: model.stale ? 'stale' : 'fresh', tone: modelTone }}>
              <Row label="fitted" value={ago(model.built)} tone={modelTone} hint={model.built?.slice(0, 16).replace('T', ' ')} />
              <Row label="age" value={model.ageHours != null ? `${model.ageHours}h` : '—'} tone={modelTone} hint={`stale after ${data.staleAfterHours}h`} />
              <Row label="sales fitted" value={model.salesFitted?.toLocaleString() ?? '—'} />
              <Row label="median model error" value={model.holdoutMedianPctErr != null ? `${(model.holdoutMedianPctErr * 100).toFixed(1)}%` : '—'} />
              <Row label="baseline multiple" value={model.baselineMultiple?.toFixed(4) ?? '—'} />
              <Row label="half-life" value={model.halfLifeDays ? `${model.halfLifeDays}d` : '—'} hint={`${model.features ?? '—'} features`} />
              <Row label="version" value={model.version ?? '—'} />
            </Panel>

            <Panel title="Floor">
              <Row label="live floor" value={data.floor ? `${data.floor.eth.toFixed(4)} ETH` : '—'}
                   tone={data.floor?.isLive ? undefined : 'warn'}
                   hint={data.floor?.isLive ? 'cheapest ask' : 'fallback — alchemy unreachable'} />
              <Row label="top collection bid" value={data.floor?.topBid ? `${data.floor.topBid.toFixed(4)} WETH` : '—'} />
              <Row label="synthetic floor" value={data.floor && calib.value ? `${(data.floor.eth * calib.value).toFixed(4)} ETH` : '—'} />
              <Row label="history samples" value={data.data?.floorHistorySamples ?? '—'} />
            </Panel>

            <Panel title="Floor calibration" status={{ label: calib.stale ? 'stale' : 'fresh', tone: calibTone }}>
              <Row label="recent sale-to-ask ratio" value={calib.value ?? '—'} tone={calibTone}
                   hint={calib.value ? `live floor x ${calib.value}` : null} />
              <Row label="measured" value={ago(calib.measuredAt)} tone={calibTone}
                   hint={calib.nSales ? `${calib.nSales} sales over ${calib.windowDays}d` : null} />
              <Row label="spread across those sales" value={calib.iqr ? `${calib.iqr[0]} – ${calib.iqr[1]}` : '—'} />
            </Panel>

            <Panel title="Feed caches">
              {Object.entries(data.feeds || {}).map(([name, f]) => (
                <Row
                  key={name}
                  label={name}
                  value={f.warm ? ago(new Date(Date.now() - f.ageSeconds * 1000).toISOString()) : 'cold'}
                  tone={f.warm ? (f.ageSeconds > 3600 ? 'warn' : 'good') : 'warn'}
                  hint={[f.refreshing ? 'refreshing' : null, f.lastFailureAt ? 'had a failure' : null].filter(Boolean).join(' · ') || null}
                />
              ))}
            </Panel>

            <Panel title="Data">
              <Row label="minted parcels indexed" value={data.data?.mintedTraitsSnapshot?.toLocaleString() ?? '—'} hint="of 9,911" />
              <Row label="unminted parcels" value={data.data?.unmintedParcels?.toLocaleString() ?? '—'} />
              <Row label="api uptime" value={data.uptimeSeconds != null ? `${(data.uptimeSeconds / 3600).toFixed(1)}h` : '—'} />
            </Panel>
          </>
        )}

        <Panel title="Changelog">
          {logError && <p className="text-sm est-status-warn inline-block">[{logError}]</p>}
          {!log && !logError && <p className="text-sm opacity-40">[loading...]</p>}
          {log && (
            <>
              {(logExpanded ? log.commits : log.commits.slice(0, COLLAPSED_COMMITS)).map((c) => (
                <div key={c.sha} className="flex items-baseline justify-between gap-3 py-0.5">
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs opacity-75 hover:opacity-100 no-underline truncate"
                  >
                    {c.title}
                  </a>
                  <span className="text-xs opacity-30 whitespace-nowrap">
                    {ago(c.date, { coarse: true })}
                  </span>
                </div>
              ))}
              {!logExpanded && log.commits.length > COLLAPSED_COMMITS && (
                <button
                  type="button"
                  onClick={() => setLogExpanded(true)}
                  className="mt-2 bg-transparent border-none cursor-pointer p-0 font-inherit text-xs opacity-50 hover:opacity-100"
                >
                  [see full changelog — {log.commits.length} changes]
                </button>
              )}
              <p className="mt-3 text-xs opacity-35">
                {logExpanded ? `Last ${log.commits.length} changes to main` : `Last ${Math.min(COLLAPSED_COMMITS, log.commits.length)} of ${log.commits.length} changes to main`}
                {log.automatedCount > 0
                  ? ` · ${log.automatedCount} automated floor snapshots hidden`
                  : ''}
              </p>
            </>
          )}
        </Panel>

        {!data && !error && <p className="text-sm opacity-50">[loading...]</p>}
      </main>
      <Footer />
    </div>
  );
}
