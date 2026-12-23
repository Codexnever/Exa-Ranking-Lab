# Contributing to Exa Ranking Lab

Thanks for your interest. This project measures search quality with evidence: ranking drift, frozen human benchmarks, judged metrics, and stage traces. Contributions that keep those signals separate and auditable are especially welcome.

## Before you start

- Search existing issues and pull requests first, so work is not duplicated.
- For a large change, open an issue describing the problem and your proposed approach before writing code.
- Never commit secrets. `.env.local` and real API keys stay out of git; use `.env.example` for new variable names with empty values.

## Local setup

Requirements: Node.js 22 and npm. An Appwrite project is needed for authenticated runtime workflows; type checking, lint, tests, and build do not require live secrets.

```bash
git clone https://github.com/Codexnever/Exa-Ranking-Lab.git
cd Exa-Ranking-Lab
npm ci
cp .env.example .env.local
# Windows PowerShell: Copy-Item .env.example .env.local
npm run dev
```

See the README environment table for which variables each subsystem needs. Exa credentials are normally added per user in Settings; `EXA_API_KEY` is only an optional deployment default.

## Verification

Run the same gates CI runs, and say in your pull request which ones you ran:

```bash
npm run check-types
npm run lint
npm test -- --runInBand
npm run build
```

## Pull requests

- Keep the change scoped to one problem. Explain what changed, why, and how you verified it.
- Add or update tests when behaviour changes, especially for metric, identity, drift, and evaluation logic.
- Do not weaken metric semantics to make a result look better. Unjudged is not irrelevant, benchmark recall is benchmark-relative, and descriptive comparisons are not statistical-significance claims.
- Update the README or `docs/ARCHITECTURE.md` when setup, environment variables, or public behaviour change.

## Reporting bugs and ideas

Use the issue templates. Include reproduction steps, expected versus actual behaviour, and your Node.js version. For security problems, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

By participating, you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).
