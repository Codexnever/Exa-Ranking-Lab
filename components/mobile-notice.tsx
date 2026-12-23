// components/mobile-notice.tsx
// Desktop-only notice: Exa Ranking Lab's dashboards, tables and stage traces
// are designed for a desktop-width workspace. Shown only below the `md`
// breakpoint (CSS), so desktop rendering is unchanged. There is deliberately
// no bypass — the app is not usable at phone width.

import { BarChart3, Github, Monitor, SearchCheck } from "lucide-react"

export function MobileNotice() {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-notice-title"
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-background p-5 md:hidden"
    >
      <div className="w-full max-w-sm rounded-2xl border bg-card p-6 text-center shadow-lg">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Monitor className="h-7 w-7" aria-hidden="true" />
        </div>

        <h1 id="mobile-notice-title" className="text-xl font-semibold">
          Desktop only
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Exa Ranking Lab is a search-quality workspace — ranking drift,
          frozen human benchmarks, nDCG/MRR and stage traces. Its dashboards
          and tables need a wider screen to stay readable, so it does not run
          on phones. Please open it on a laptop or desktop.
        </p>

        <ul className="mt-4 space-y-2 text-left text-sm text-muted-foreground">
          <li className="flex items-start gap-2">
            <SearchCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            Track how Exa search rankings drift over time.
          </li>
          <li className="flex items-start gap-2">
            <BarChart3 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            Measure ranking changes with judged benchmarks, not guesses.
          </li>
        </ul>

        <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
          On desktop, the live demo asks you to sign in and add your own Exa
          API key in Settings.
        </p>

        <a
          href="https://github.com/Codexnever/Exa-Ranking-Lab"
          target="_blank"
          rel="noreferrer"
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
        >
          <Github className="h-4 w-4" aria-hidden="true" />
          View on GitHub
        </a>
      </div>
    </div>
  )
}
