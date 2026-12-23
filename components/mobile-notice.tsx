"use client"

// components/mobile-notice.tsx
// Friendly small-screen notice: Exa Ranking Lab's dashboards, tables and
// stage traces are designed for a desktop-width workspace. Shown only below
// the `md` breakpoint (CSS), so desktop rendering is unchanged. Visitors can
// dismiss it with "Continue anyway"; the choice is kept for the session.

import { useEffect, useState } from "react"
import { BarChart3, Github, Monitor, SearchCheck } from "lucide-react"

const DISMISS_KEY = "exa-ranking-lab:mobile-notice-dismissed"

export function MobileNotice() {
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(DISMISS_KEY) === "1") {
        setDismissed(true)
      }
    } catch {
      // Session storage unavailable (private mode etc.) — notice still works.
    }
  }, [])

  if (dismissed) return null

  const continueAnyway = () => {
    try {
      window.sessionStorage.setItem(DISMISS_KEY, "1")
    } catch {
      // Ignore — dismissal still applies for this page view.
    }
    setDismissed(true)
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-notice-title"
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-background/95 p-5 backdrop-blur-sm md:hidden"
    >
      <div className="w-full max-w-sm rounded-2xl border bg-card p-6 text-center shadow-lg">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Monitor className="h-7 w-7" aria-hidden="true" />
        </div>

        <h1 id="mobile-notice-title" className="text-xl font-semibold">
          Best on desktop
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Exa Ranking Lab is a search-quality workspace — ranking drift,
          frozen human benchmarks, nDCG/MRR and stage traces. Its dashboards
          and tables need a wider screen to stay readable, so please open it
          on a laptop or desktop for the full experience.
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
          The live demo asks you to sign in and add your own Exa API key in
          Settings.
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
        <button
          type="button"
          onClick={continueAnyway}
          className="mt-2 w-full rounded-lg border px-4 py-2.5 text-sm font-medium transition-colors hover:bg-muted"
        >
          Continue anyway
        </button>
      </div>
    </div>
  )
}
