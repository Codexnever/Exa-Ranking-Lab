# Developer Guide

This is the short public guide for working on Exa Ranking Lab. For setup and environment variables, see the [README](README.md). For contribution rules, see [CONTRIBUTING.md](CONTRIBUTING.md). For system design and metric semantics, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Stack

- Next.js and React (TypeScript), Node.js 22
- Appwrite for authentication and persisted application data
- Exa for search; per-user keys are managed in Settings; there is no deployment-wide default key
- Optional Weaviate, Upstash Redis, Gemini, and OpenAI paths for semantic/vector analytics, caching, and embeddings

## Repository map

- `app/` — Next.js routes and pages; `app/api/` route handlers, `app/logic/`
  page logic hooks, `app/store/` zustand stores, `app/services/` domain services
- `lib/` — shared services, config, auth context, API client helpers
- `components/` — UI components (`components/ui/` primitives; toasts are sonner)
- `scripts/` — Appwrite schema provisioners and scheduled processing
- `docs/` — architecture, demo script, release status, Appwrite setup
- Toast ownership: one layer toasts per outcome. Stores own query CRUD,
  run callers own run outcomes, AuthForm owns auth errors. Do not toast in
  both a store/logic layer and its caller.

## Verification

CI runs these gates on every push and pull request, without embedded secrets:

```bash
npm ci
npm run check-types
npm run lint
npm test -- --runInBand
npm run build
```

## Working rules

- Keep drift, judged quality, document movement, stage evidence, and strategy tradeoffs as separate signals. Do not combine them into a synthetic score.
- Unjudged results are not grade 0. Benchmark recall is benchmark-relative, not exhaustive web recall.
- Canonical document identity, content identity, and position are different concepts; do not collapse them in drift code.
- Server-calculated values (canonical keys, metrics, evidence reasons, severities) must not be trusted from the client.
- Never commit secrets or `.env.local`. New environment variables go in `.env.example` with empty values and in the README table.
