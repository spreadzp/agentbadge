import Link from "next/link";

/** Site chrome — header + footer for the explorer shell. The
 *  mandatory trust banner (268-06, D-266-26) will mount into this
 *  frame on every scene page; v1 already shows the world/mode line
 *  so LIVE vs RECORDED is never ambiguous. */
export function SiteChrome({ children }: { children: React.ReactNode }) {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-2 focus:z-50 focus:rounded focus:border focus:border-link focus:bg-bg focus:px-3 focus:py-2 focus:font-mono focus:text-[12px] focus:text-link"
      >
        skip to content
      </a>
      <header className="sticky top-0 z-20 border-b border-line bg-bg/90 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
          <Link
            href="/"
            className="font-mono text-[13px] tracking-[0.18em] text-ink"
          >
            agentbadge<span className="text-faint">/</span>
            <span className="text-ok">explorer</span>
          </Link>
          <nav
            aria-label="Primary"
            className="flex items-center gap-1 font-mono text-[11px] uppercase tracking-[0.14em]"
          >
            <Link href="/" className="px-2.5 py-1.5 text-dim hover:text-ink">
              worlds
            </Link>
          </nav>
        </div>
      </header>
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6"
      >
        {children}
      </main>
      <footer className="border-t border-line py-5">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 font-mono text-[11px] text-faint sm:px-6">
          <span>
            read-only public explorer — per-object trust labels, never
            aggregated
          </span>
          <span>
            api <span className="text-dim">/api/explorer/*</span> ·
            network declared per object
          </span>
        </div>
      </footer>
    </>
  );
}
