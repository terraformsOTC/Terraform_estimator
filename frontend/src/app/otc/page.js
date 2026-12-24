// The private sale page, at /otc since 2026-12-24 (it was /bundles, which now
// redirects here). No deal is open, so the page shows
// a notice instead of the password prompt, and the sealed payload and voice clip
// are no longer shipped. The full page is in git history; the restore steps are
// in the private sale guide kept outside this repo.

export default function OtcPage() {
  return (
    <div className="content-wrapper">
      <header className="z-10 px-6 py-4 md:py-6 md:mb-6 mb-3 bg-primary">
        <div className="flex items-center whitespace-nowrap" style={{ minHeight: '36px' }}>
          <a className="no-underline max-[359px]:text-sm" href="/">[terraform estimator]</a>
        </div>
      </header>
      <main className="flex-1 px-6">
        <div className="mb-8">
          <span className="text-[1.35rem] md:text-[1.6875rem]">[private sale offer]</span>
        </div>
        <p className="text-base mt-16">No private deals currently available.</p>
      </main>
    </div>
  );
}
