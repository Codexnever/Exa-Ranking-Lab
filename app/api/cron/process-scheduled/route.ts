// app/api/cron/process-scheduled/route.ts
import { NextRequest, NextResponse } from "next/server"
import { databaseService } from "@/app/services/database/database-service"
import { databases, DATABASE_ID, COLLECTIONS } from "@/app/server/appwrite/appwrite-server"
import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto"
import { Redis } from "@upstash/redis"
import { Query } from "node-appwrite"
import { ExaClient } from "@/app/server/exa/exa-client"
import type { QueryConfig, SearchResult } from "@/types/type"
import { computeContentHash } from "@/utils/content-identity"

import { driftAlertService }       from "@/app/services/DriftAlertService"
import { algorithmUpdateDetector } from "@/lib/services/algorithm-detector"
import { analyzeDrift }             from "@/app/logic/driftAnalyzer"
import {
  computeConfigHash,
  computeCoverageGap,
} from "@/utils/coverage-and-versioning"
import {
  invalidateUserDriftCache,
  invalidateUserSnapshotCache,
  invalidateUserWeaviateCache,
} from "@/lib/cache/runtime-caches"

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_QUERIES_PER_RUN = 30
const BATCH_SIZE          = 3
const BATCH_DELAY_MS      = 500
const LOCK_KEY            = "cron:process-scheduled:lock"
const LOCK_TTL_SECONDS    = 15 * 60

// Vercel function ceiling for this route. 60s is safe on every plan; raise
// only if the deployment plan allows longer functions.
export const maxDuration = 60
export const dynamic = "force-dynamic"

// ─── Weaviate singleton ────────────────────────────────────────────────────────

let _weaviateService: import("@/app/services/weaviate/weaviate-service").WeaviateService | null = null

async function getWeaviateService() {
  if (!_weaviateService) {
    const { WeaviateService } = await import("@/app/services/weaviate/weaviate-service")
    _weaviateService = new WeaviateService()
  }
  return _weaviateService
}

// ─── Content type mapping ─────────────────────────────────────────────────────

const EXA_TYPE_MAP: Record<string, SearchResult["contentType"]> = {
  pdf: "pdf", tweet: "tweet", github: "github",
  news: "news", word: "word", article: "article",
}

function mapContentType(raw: string | undefined): SearchResult["contentType"] {
  return EXA_TYPE_MAP[raw?.toLowerCase() ?? ""] ?? "article"
}

// ─── Error formatting ─────────────────────────────────────────────────────────

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try { return JSON.stringify(err) } catch { return String(err) }
}

// ─── Due-query check ──────────────────────────────────────────────────────────

function isQueryDue(query: QueryConfig, now: number): boolean {
  if (!query.schedule?.enabled) return false
  if (!query.lastRun) return true
  const diff = now - new Date(query.lastRun).getTime()
  switch (query.schedule.frequency) {
    case "hourly": return diff >= 60 * 60 * 1000
    case "daily":  return diff >= 24 * 60 * 60 * 1000
    case "weekly": return diff >= 7 * 24 * 60 * 60 * 1000
    default:       return false
  }
}

function overdueSortKey(query: QueryConfig): number {
  return query.lastRun ? new Date(query.lastRun).getTime() : 0
}

// ─── Auth check ───────────────────────────────────────────────────────────────
// Two callers are accepted:
//  1. QStash (preferred scheduler): Upstash-Signature JWT, verified against
//     QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY per
//     https://upstash.com/docs/qstash/howto/signature
//  2. Bearer CRON_SECRET: GitHub Actions fallback and the manual trigger.

function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function isCronSecretAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const authHeader = request.headers.get("authorization")
  if (!authHeader) return false
  return timingSafeStringEqual(`Bearer ${secret}`, authHeader)
}

function base64UrlDecode(segment: string): Buffer {
  return Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64")
}

function verifyQStashSignature(
  signature: string,
  rawBody: string,
  expectedUrl: string,
  signingKeys: string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const parts = signature.split(".")
  if (parts.length !== 3) return false
  const [headerSeg, payloadSeg, signatureSeg] = parts

  let header: { alg?: string }
  let payload: { iss?: string; sub?: string; exp?: number; nbf?: number; body?: string }
  try {
    header = JSON.parse(base64UrlDecode(headerSeg).toString("utf8"))
    payload = JSON.parse(base64UrlDecode(payloadSeg).toString("utf8"))
  } catch {
    return false
  }
  if (header.alg !== "HS256") return false
  if (payload.iss !== "Upstash") return false
  if (payload.sub !== expectedUrl) return false
  if (typeof payload.exp !== "number" || payload.exp < nowSeconds) return false
  if (typeof payload.nbf === "number" && payload.nbf > nowSeconds + 5) return false

  const bodyHash = createHash("sha256").update(rawBody, "utf8").digest()
  const claimed = typeof payload.body === "string" ? base64UrlDecode(payload.body) : Buffer.alloc(0)
  if (claimed.length !== bodyHash.length || !timingSafeEqual(claimed, bodyHash)) return false

  const signingInput = `${headerSeg}.${payloadSeg}`
  const received = base64UrlDecode(signatureSeg)
  return signingKeys.some(key => {
    if (!key) return false
    const expected = createHmac("sha256", key).update(signingInput, "utf8").digest()
    return expected.length === received.length && timingSafeEqual(expected, received)
  })
}

async function isAuthorized(request: NextRequest): Promise<boolean> {
  const signature = request.headers.get("upstash-signature")
  if (signature) {
    const keys = [
      process.env.QSTASH_CURRENT_SIGNING_KEY ?? "",
      process.env.QSTASH_NEXT_SIGNING_KEY ?? "",
    ].filter(Boolean)
    if (keys.length === 0) {
      console.error("[Cron] QStash signature present but signing keys are not configured")
      return false
    }
    const rawBody = await request.clone().text()
    // sub must be the exact destination URL QStash was given. APP_URL is the
    // canonical deployed origin; fall back to the request URL.
    const appUrl = process.env.APP_URL?.replace(/\/$/, "")
    const expectedUrl = appUrl
      ? `${appUrl}/api/cron/process-scheduled`
      : request.nextUrl.toString()
    const ok = verifyQStashSignature(signature, rawBody, expectedUrl, keys)
    if (!ok) console.error("[Cron] QStash signature verification failed")
    return ok
  }
  if (!process.env.CRON_SECRET) {
    console.error("[Cron] CRON_SECRET env var not set — rejecting Bearer requests")
    return false
  }
  return isCronSecretAuthorized(request)
}

// ─── Run lock ─────────────────────────────────────────────────────────────────
// Prevents overlapping runs (QStash retry + manual trigger, etc.) from
// double-snapshotting. Uses Upstash Redis when configured (cross-instance),
// otherwise an in-process flag (single instance only).

let inProcessLock = false

async function acquireRunLock(): Promise<(() => Promise<void>) | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (url && token && /^https:\/\//.test(url)) {
    try {
      const redis = new Redis({ url, token })
      const lockToken = randomUUID()
      const acquired = await redis.set(LOCK_KEY, lockToken, { nx: true, ex: LOCK_TTL_SECONDS })
      if (acquired !== "OK") return null
      return async () => {
        try {
          const current = await redis.get<string>(LOCK_KEY)
          if (current === lockToken) await redis.del(LOCK_KEY)
        } catch (err) {
          console.error(`[Cron] Failed to release run lock: ${formatError(err)}`)
        }
      }
    } catch (err) {
      // Redis is only a cache/lock optimisation: never block a scheduled
      // run because it is unreachable (stale URL/token, deleted DB, etc.).
      // Fall through to the in-process lock below and log the cause so the
      // env can be fixed. A missed run is worse than a rare overlap.
      console.error(`[Cron] Redis run lock unavailable, falling back to in-process lock: ${formatError(err)}`)
    }
  }
  if (inProcessLock) return null
  inProcessLock = true
  return async () => { inProcessLock = false }
}

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      if (attempt === attempts) break
      const delayMs = 500 * 2 ** (attempt - 1)
      console.warn(`[Cron] ${label} attempt ${attempt}/${attempts} failed, retrying in ${delayMs}ms: ${formatError(err)}`)
      await new Promise(res => setTimeout(res, delayMs))
    }
  }
  throw lastError
}

// ─── Single query execution ───────────────────────────────────────────────────

async function executeOneQuery(
  query:  QueryConfig,
  apiKey: string
): Promise<{
  queryId:    string
  userId:     string
  status:     "success" | "error" | "skipped"
  snapshotId?: string
  error?:      string
}> {

  try {
    const filters   = query.filters ?? {}
    const exaClient = new ExaClient(apiKey)


    const exaResults = await withRetry(`Exa search for "${query.name}"`, () => exaClient.search({
      query:          query.query,
      category:       query.category,
      includeDomains: filters.includeDomains,
      excludeDomains: filters.excludeDomains,
      startDate:      filters.startDate,
      endDate:        filters.endDate,
      numResults:     filters.numResults,
    }))

    const { responseTime, searchTime } = exaResults

    const mappedResults: SearchResult[] = (exaResults?.results ?? []).map((r: any, idx: number) => {
      const title    = r.title   ?? ""
      const snippet  = r.snippet ?? r.summary ?? ""
      const url      = r.url     ?? ""
      const fulltext = r.text    ?? r.fullText ?? ""

      let domain = r.domain ?? ""
      if (!domain && url) {
        try { domain = new URL(url).hostname } catch { /* malformed */ }
      }

      // Hash stable document content, not Exa's generated snippet.
      const contentHash = computeContentHash({
        ...r,
        title,
        url,
        fullText: fulltext,
      } as SearchResult)

      return {
        ...r,
        id:          r.id ?? `${query.id}_${idx}`,
        position:    idx + 1,
        domain,
        contentType: mapContentType(r.type),
        title,
        snippet,
        url,
        contentHash,
        timestamp: new Date(),
        score:     typeof r.score === "number" ? r.score : 0,
      } as SearchResult
    })

    const configHash  = computeConfigHash(query)
    const coverageGap = computeCoverageGap(filters.numResults ?? 50, mappedResults.length)


    const snapshot = await databaseService.snapshotService.createSnapshot({
      queryId:  query.id,
      userId:   query.userId,
      results:  mappedResults,
      metadata: {
        totalResults:   mappedResults.length,
        responseTime:   searchTime ?? responseTime,
        executedAt:     new Date().toISOString(),
        executionType:  "scheduled",
        source:         "scheduled_cron",
        configHash,
        numRequested:   coverageGap.numRequested,
        numReturned:    coverageGap.numReturned,
        coverageGap:    coverageGap.gap,
        coverageRate:   parseFloat((coverageGap.gapRate * 100).toFixed(2)),
        coverageStatus: coverageGap.status,
      },
      timestamp: new Date(),
    })


    invalidateUserDriftCache(query.userId)
    invalidateUserSnapshotCache(query.userId)
    invalidateUserWeaviateCache(query.userId)

    // Weaviate sync — fire-and-forget
    getWeaviateService()
      .then(w => {
        return w.initialize().then(() => w.syncSnapshot(snapshot))
      })
      .then(() => {
        invalidateUserWeaviateCache(query.userId)
      })
      .catch(err => console.error(`[Cron:Weaviate] ❌ Sync failed for "${query.name}": ${formatError(err)}`))

    await databaseService.queryService.updateQuery(query.id, { lastRun: new Date() })

    return {
      queryId: query.id,
      userId: query.userId,
      status: "success",
      snapshotId: snapshot.id,
    }

  } catch (err) {
    console.error(`[Cron:Query] ❌ Failed "${query.name}" (${query.id}): ${formatError(err)}`)
    return {
      queryId: query.id,
      userId: query.userId,
      status: "error",
      error: formatError(err),
    }
  }
}

// ─── GET/POST handler ─────────────────────────────────────────────────────────

async function handler(request: NextRequest) {
  const runId     = Math.random().toString(36).slice(2, 8).toUpperCase()
  const startTime = Date.now()

  // ── STEP 1: Log that the route was actually hit ───────────────────────────
  // (CRON_SECRET presence intentionally not logged)

  // ── STEP 2: Auth check ────────────────────────────────────────────────────
  if (!(await isAuthorized(request))) {
    console.error(`[Cron]  Unauthorized — returning 401`)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const releaseLock = await acquireRunLock()
  if (!releaseLock) {
    console.warn("[Cron] Another scheduled run is already in progress — returning 409")
    return NextResponse.json(
      { success: false, error: "Scheduled run already in progress", runId },
      { status: 409 }
    )
  }

  try {
    return await processScheduled(request, runId, startTime)
  } finally {
    await releaseLock()
  }
}

async function processScheduled(request: NextRequest, runId: string, startTime: number) {

  try {
    // ── STEP 3: Fetch all scheduled queries ──────────────────────────────────
    const triggerUserId = request.headers.get("x-trigger-user-id")
    const allScheduled = await databaseService.queryService.getAllScheduledQueries()

    // This header is accepted only after authorization above (QStash schedule does not set it). It
    // scopes browser-initiated manual runs to the authenticated user, while
    // QStash/GitHub Actions continue to process all users without the header.
    const scheduled = triggerUserId
      ? allScheduled.filter(query => query.userId === triggerUserId)
      : allScheduled


    if (scheduled.length > 0) {
      scheduled.forEach(q => {
      })
    } else {
    }

    // ── STEP 4: Filter which are due ─────────────────────────────────────────
    const now = Date.now()
    let due   = scheduled.filter(q => isQueryDue(q, now))


    if (due.length === 0 && scheduled.length > 0) {
      scheduled.forEach(q => {
        const lastRunMs  = q.lastRun ? new Date(q.lastRun).getTime() : 0
        const diffMins   = Math.floor((now - lastRunMs) / 60000)
        const freqNeeded = q.schedule?.frequency === "hourly" ? 60
          : q.schedule?.frequency === "daily"  ? 1440
          : q.schedule?.frequency === "weekly" ? 10080
          : 0

      })
    }

    if (due.length === 0) {
      return NextResponse.json({
        success: true,
        message: "No queries due",
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        runId,
        timestamp: new Date().toISOString(),
      })
    }

    due = due
      .sort((a, b) => overdueSortKey(a) - overdueSortKey(b))
      .slice(0, MAX_QUERIES_PER_RUN)


    // ── STEP 5: API key cache ─────────────────────────────────────────────────
    const apiKeyCache = new Map<string, string | null>()

    async function getApiKey(userId: string): Promise<string | null> {
      if (apiKeyCache.has(userId)) return apiKeyCache.get(userId)!


      const settingsRes = await databases.listDocuments(
        DATABASE_ID,
        COLLECTIONS.SETTINGS,
        [Query.equal("userId", userId)]
      )

      const key = (settingsRes?.documents?.[0]?.apiKey as string | undefined) ?? null

      if (key) {
      } else {
        console.warn(`[Cron] ⚠️  No API key found for userId=${userId} — queries will be skipped`)
      }

      apiKeyCache.set(userId, key)
      return key
    }

    // ── STEP 6: Execute batches ───────────────────────────────────────────────
    const results: Array<{
      queryId:    string
      userId:     string
      status:     string
      snapshotId?: string
      error?:      string
    }> = []

    let skipped = 0

    for (let i = 0; i < due.length; i += BATCH_SIZE) {
      const batch        = due.slice(i, i + BATCH_SIZE)
      const batchNum     = Math.floor(i / BATCH_SIZE) + 1
      const totalBatches = Math.ceil(due.length / BATCH_SIZE)


      const batchResults = await Promise.allSettled(
        batch.map(async query => {
          const apiKey = await getApiKey(query.userId)

          if (!apiKey) {
            skipped++
            console.warn(`[Cron] ⚠️  Skipping "${query.name}" — no API key`)
            return {
              queryId: query.id,
              userId: query.userId,
              status: "skipped" as const,
            }
          }

          return executeOneQuery(query, apiKey)
        })
      )

      for (const r of batchResults) {
        if (r.status === "fulfilled") {
          results.push(r.value)

          if (r.value.status === "success") {
          } else {
          }
        } else {
          console.error(`[Cron] ❌ Batch promise rejected: ${formatError(r.reason)}`)
          results.push({
            queryId: "unknown",
            userId: "unknown",
            status: "error",
            error: formatError(r.reason),
          })
        }
      }

      if (i + BATCH_SIZE < due.length) {
        await new Promise(res => setTimeout(res, BATCH_DELAY_MS))
      }
    }

    const succeeded = results.filter(r => r.status === "success")
    const failed    = results.filter(r => r.status === "error")


    // ── STEP 7: Post-processing (alerts + algorithm detection) ────────────────

    const successByUser = new Map<string, string[]>()

    for (const r of succeeded) {
      if (!successByUser.has(r.userId)) successByUser.set(r.userId, [])
      successByUser.get(r.userId)!.push(r.queryId)
    }

    const queryMetaByUser = new Map<string, Array<{ id: string; name: string; category: string }>>()

    for (const q of due) {
      if (!queryMetaByUser.has(q.userId)) queryMetaByUser.set(q.userId, [])

      queryMetaByUser.get(q.userId)!.push({
        id:       q.id,
        name:     q.name,
        category: q.category ?? "unknown",
      })
    }

    const postProcessing: Promise<void>[] = []

    for (const [userId, queryIds] of successByUser) {
      if (queryIds.length === 0) continue


      const userPostProcessing = Promise.allSettled(
        queryIds.map(async qid => {

          const snapshots = await databaseService.snapshotService.getSnapshots(qid, userId)


          if (snapshots.length < 2) {
            return null
          }

          const query = due.find(q => q.id === qid)
          if (!query) return null

          return analyzeDrift(qid, query.name, snapshots)
        })
      ).then(async driftSettled => {
        const driftResults = driftSettled
          .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled" && r.value !== null)
          .map(r => r.value)


        if (driftResults.length === 0) {
          return
        }

        // Drift alerts

        const alertResult = await driftAlertService.checkAndAlert(userId, driftResults)


        if (alertResult.errors.length > 0) {
          console.warn(`[Cron:PostProcess] Alert errors:`, alertResult.errors)
        }

        // Algorithm update detection

        const queryMeta = queryMetaByUser.get(userId) ?? []
        const updateEvents = await algorithmUpdateDetector.detect(driftResults, queryMeta, userId)


        if (updateEvents.length > 0) {
          await algorithmUpdateDetector.persistEvents(userId, updateEvents)

        }

      }).catch((err: unknown) => {
        console.error(`[Cron:PostProcess] ❌ Failed for userId=${userId}: ${formatError(err)}`)
      })

      postProcessing.push(userPostProcessing)
    }

    // ── STEP 8: Final summary ─────────────────────────────────────────────────
    await Promise.allSettled(postProcessing)

    const durationMs = Date.now() - startTime


    if (failed.length > 0) {
      failed.forEach(f => console.error(`[Cron]   ❌ ${f.queryId}: ${f.error}`))
    }


    const allFailed = failed.length > 0 && succeeded.length === 0
    return NextResponse.json({
      success:    failed.length === 0,
      runId,
      processed:  due.length,
      succeeded:  succeeded.length,
      failed:     failed.length,
      skipped,
      durationMs,
      timestamp:  new Date().toISOString(),
    }, { status: allFailed ? 502 : 200 })

  } catch (err) {
    const durationMs = Date.now() - startTime

    console.error(`[Cron] ❌ Unexpected top-level error after ${durationMs}ms: ${formatError(err)}`)

    return NextResponse.json(
      {
        success: false,
        error: "Scheduled processing failed",
        runId,
        durationMs,
      },
      { status: 500 }
    )
  }
}

export const GET  = handler
export const POST = handler