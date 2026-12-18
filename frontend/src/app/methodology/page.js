'use client';

// Explains the model, so the parcel view can show a bare range with no caption.
// Deliberately terse — one answer per question, no warm-up sentences.

import Header from '@/components/Header';
import { connectAndRedirect, Footer } from '@/components/shared';

function Q({ id, q, children }) {
  return (
    <section id={id} className="mb-8 max-w-2xl scroll-mt-24">
      <h2 className="text-base mb-2">{q}</h2>
      <div className="text-sm opacity-70 flex flex-col gap-2">{children}</div>
    </section>
  );
}

export default function MethodologyPage() {
  return (
    <div className="content-wrapper">
      <Header onConnect={connectAndRedirect} onDisconnect={() => {}} />
      <main className="flex-1">
        <div className="px-6 mb-8">
          <span className="text-[1.35rem] md:text-[1.6875rem]">
            <a href="/" className="no-underline opacity-60 hover:opacity-100">Estimate</a>
            <span> / </span>
            <span>[methodology]</span>
          </span>
        </div>

        <div className="px-6">
          <Q id="how" q="How are values calculated?">
            <p>
              The collection floor, multiplied by what a parcel&apos;s traits are worth. The multipliers
              are fitted to roughly 20,000 historical sales.
            </p>
          </Q>

          <Q id="hedonic" q="What is a hedonic pricing model?">
            <p>
              A model that prices something by pricing its characteristics. Nobody sells a zone or a
              biome on its own, but every sale is a bundle of them, and across enough sales you can
              separate out what each contributes.
            </p>
          </Q>

          <Q id="model" q="How does the model work?">
            <p>
              A weighted regression on the log of each sale price relative to the floor at the time it
              sold. Working in floor multiples means the answers stay meaningful as the market moves.
            </p>
            <p>
              Recent sales count for more: the weighting halves every 180 days. Traits with few sales are
              pulled toward a prior, so one unusual trade cannot set a rare zone&apos;s price. Godmode,
              Plague, X &amp; Y seeds, Lith0 and levels 1 and 20 have too few sales to fit. Each is valued
              from the average of its own last 3 sales, which the parcel&apos;s page names. So are the
              biome 0 Flow parcels in Terrain mode in a Rare or Mythical zone, from their sales since 2025:
              the model multiplies the zone&apos;s premium by biome 0&apos;s, and their prices don&apos;t
              follow it.
            </p>
          </Q>

          <Q id="range" q="Why a range and not one number?">
            <p>
              A parcel is worth two things depending on how it sells. Accepting a standing offer nets
              less than listing it and waiting for a buyer. The model measures that gap rather than
              guessing it; currently about 18%.
            </p>
            <p>
              The low end is roughly what an offer nets, the high end what a listing sells for. Both are
              prices parcels have sold at — the lower end is driven by WETH offers accepted, and the
              upper end by sales that cleared for a parcel listed in ETH.
            </p>
          </Q>

          <Q id="accuracy" q="How accurate is it?">
            <p>
              Tested on every single-parcel sale since October 2024, each priced using only the sales
              before it, the typical miss is 9%. It depends on how often a parcel&apos;s rarest trait has
              sold: 7% with 200 sales or more, 14% with 120 to 200, 21% with 60 to 120, and 25% with
              fewer. Each parcel&apos;s page says how many sales its estimate rests on.
            </p>
            <p>
              The types valued from their own last 3 sales miss by 28% on average. The biome 0 Flow
              group has too few sales yet to measure.
            </p>
          </Q>

          <Q id="unminted" q="How are unminted parcels valued?">
            <p>
              Identically. Their traits are already known, so they run through the same model. What is
              not known is the token number they will be allocated upon being minted, as this is
              random.
            </p>
          </Q>

          <p className="text-xs opacity-40 max-w-2xl mb-10">
            Not financial advice. Estimates describe what similar parcels have sold for, which is not a
            promise about what yours will.
          </p>
        </div>
      </main>
      <Footer />
    </div>
  );
}
