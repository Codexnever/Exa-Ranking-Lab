# Security Policy

## Reporting a vulnerability

Please do not open a public issue, pull request, or discussion for a security vulnerability, and do not include exploit details or real credentials in public.

Report it through GitHub private vulnerability reporting: open the repository Security tab and choose "Report a vulnerability" (https://github.com/Codexnever/Exa-Ranking-Lab/security/advisories/new). If that route is unavailable to you, contact the maintainer privately through https://github.com/Codexnever without posting exploit details publicly.

Include, where you can:

- What the issue is and which part of the app it affects
- Steps to reproduce, using your own account and data only
- The impact you believe it has

Please give the maintainer a reasonable chance to fix the issue before disclosing it publicly. There is no bug-bounty programme for this project.

## Supported versions

Only the latest `main` branch is supported. There are no tagged releases yet.

## Scope notes

- Server API keys must remain server-only. Never expose them with a `NEXT_PUBLIC_` prefix.
- Evaluation APIs are owner-scoped; cross-owner access to datasets, runs, traces, or strategies is a security bug.
- Never commit `.env.local` or real keys. If you believe a secret was committed, report it privately as above so it can be rotated.
