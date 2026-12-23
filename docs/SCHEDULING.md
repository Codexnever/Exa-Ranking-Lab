# Scheduling

Scheduled queries (monitor snapshots + drift analysis) are processed by
`POST /api/cron/process-scheduled`. The route itself decides which queries are
due (hourly/daily/weekly from `lastRun`), so the scheduler only needs to call
it regularly. Evaluation runs are manual only; they are not scheduled.

## Preferred: Upstash QStash

GitHub Actions cron is best-effort and often runs late, so QStash is the
primary scheduler. The endpoint verifies the `Upstash-Signature` JWT against
`QSTASH_CURRENT_SIGNING_KEY` / `QSTASH_NEXT_SIGNING_KEY`
(see https://upstash.com/docs/qstash/howto/signature).

Setup (one time, needs the Upstash account owner):

1. In the Upstash console, open QStash and copy the current and next signing
   keys.
2. In Vercel project settings, add environment variables:
   - `QSTASH_CURRENT_SIGNING_KEY`
   - `QSTASH_NEXT_SIGNING_KEY`
   - `APP_URL=https://exa-ranking-lab.vercel.app` (must match the schedule
     destination origin exactly; the JWT `sub` claim is checked against
     `$APP_URL/api/cron/process-scheduled`)
   - `CRON_SECRET` (still required for the manual Monitor trigger and the
     GitHub Actions fallback)
   - Optional but recommended: `UPSTASH_REDIS_REST_URL` /
     `UPSTASH_REDIS_REST_TOKEN` so the run lock works across instances.
3. Redeploy, then create the schedule in the QStash console:
   - Destination: `https://exa-ranking-lab.vercel.app/api/cron/process-scheduled`
   - Cron: `7,37 * * * *` (every 30 minutes)
   - Method: `POST`, body: `{}`, content type `application/json`
   - Retries: 3
4. Trigger one delivery from the QStash console and confirm a `200` response
   with `processed`/`succeeded` counts, plus a new snapshot / updated
   `lastRun` in the Monitor UI.

Equivalent schedule creation via the QStash API (use the regional endpoint
shown in your QStash console, e.g. `qstash-us-east-1.upstash.io`):

```bash
curl -X POST "https://qstash-us-east-1.upstash.io/v2/schedules/https://exa-ranking-lab.vercel.app/api/cron/process-scheduled" \
  -H "Authorization: Bearer $QSTASH_TOKEN" \
  -H "Upstash-Cron: 7,37 * * * *" \
  -H "Upstash-Retries: 3" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Do not run both QStash and the GitHub Actions schedule at full frequency
forever; the run lock prevents overlap, but one scheduler is enough. Keep
GitHub Actions as a manual fallback (`workflow_dispatch`) once QStash is
verified.

## Fallback: GitHub Actions

`.github/workflows/process-scheduled-queries.yml` calls the deployed route
with `Authorization: Bearer $CRON_SECRET` and fails the job on a non-200
response or when the response reports `failed > 0`. It needs these repository
secrets:

- `CRON_SECRET` (same value as in Vercel)
- `APP_URL` (optional; defaults to `https://exa-ranking-lab.vercel.app`)

Note: scheduled workflows only run from the default branch and can be
disabled in the Actions tab; re-enable there if runs stop appearing.

## Behaviour notes

- Overlapping runs return `409` (run lock, 15-minute TTL in Upstash Redis
  when configured, in-process otherwise). QStash retries will deliver again
  later.
- Exa search calls retry up to 3 times with backoff. A failed query keeps its
  old `lastRun`, so the next scheduler call retries it.
- If every due query fails, the route returns `502` so the scheduler marks
  the delivery failed; partial failures return `200` with `success: false`
  and per-run counts.
- The route sets `maxDuration = 60` (safe on every Vercel plan). Raise it
  only if the deployment plan allows longer functions.
