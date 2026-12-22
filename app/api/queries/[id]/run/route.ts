// app/api/queries/[id]/run/route.ts
import { after, type NextRequest, NextResponse } from "next/server"
import { databaseService } from "@/app/services/database/database-service"
import { databases, DATABASE_ID, COLLECTIONS, Query, ID } from "@/app/server/appwrite/appwrite-server"
import { ExaClient } from "@/app/server/exa/exa-client"
import { withEnhancedSecurity } from "@/lib/middleware/security/security-middleware"
import { getCachedUserApiKey, setCachedUserApiKey } from "@/lib/cache/runtime-caches"
import { computeContentHash } from "@/utils/content-identity"
import type { SecurityContext, QueryConfig, SearchResult } from "@/types/type"

// Coverage gap + config versioning utilities
import {
  computeConfigHash,
  computeCoverageGap,
} from "@/utils/coverage-and-versioning"

// ─── Weaviate singleton ────────────────────────────────────────────────────────

let _weaviateService: import("@/app/services/weaviate/weaviate-service").WeaviateService | null = null

async function getWeaviateService() {
  if (!_weaviateService) {
    const { WeaviateService } = await import("@/app/services/weaviate/weaviate-service")
    _weaviateService = new WeaviateService()
  }
  return _weaviateService
}

// ─── Concurrent execution dedup ───────────────────────────────────────────────

interface ExecutionTiming {
  queryLoadMs: number
  settingsLoadMs: number
  exaWallMs: number
  resultProcessingMs: number
  snapshotCreateMs: number
  postSnapshotMs: number
  handlerTotalMs: number
}

interface ExecutionResultPayload {
  status: number
  body: Record<string, unknown>
  timing: ExecutionTiming
}

const activeExecutions = new Map<string, { timestamp: number; promise: Promise<ExecutionResultPayload> }>()
const EXECUTION_TTL_MS = 30_000

function formatServerTiming(timing: ExecutionTiming): string {
  return [
    `query;dur=${timing.queryLoadMs.toFixed(1)}`,
    `settings;dur=${timing.settingsLoadMs.toFixed(1)}`,
    `exa;dur=${timing.exaWallMs.toFixed(1)}`,
    `process;dur=${timing.resultProcessingMs.toFixed(1)}`,
    `snapshot;dur=${timing.snapshotCreateMs.toFixed(1)}`,
    `post;dur=${timing.postSnapshotMs.toFixed(1)}`,
    `total;dur=${timing.handlerTotalMs.toFixed(1)}`,
  ].join(", ")
}

function buildExecutionResponse(result: ExecutionResultPayload): NextResponse {
  return NextResponse.json(result.body, {
    status: result.status,
    headers: {
      "Server-Timing": formatServerTiming(result.timing),
    },
  })
}

async function resolveUserApiKey(userId: string): Promise<{ apiKey: string | undefined; settingsLoadMs: number }> {
  const settingsLoadStartedAt = performance.now()
  const cached = getCachedUserApiKey(userId)
  if (cached) {
    return { apiKey: cached, settingsLoadMs: performance.now() - settingsLoadStartedAt }
  }
  const settingsRes = await databases.listDocuments(
    DATABASE_ID,
    COLLECTIONS.SETTINGS,
    [Query.equal("userId", userId)]
  )
  const apiKey = settingsRes?.documents?.[0]?.apiKey as string | undefined
  if (apiKey) {
    setCachedUserApiKey(userId, apiKey)
  }
  return { apiKey, settingsLoadMs: performance.now() - settingsLoadStartedAt }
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

function formatSyncError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>
    const parts: string[] = []
    if (e.message)   parts.push(String(e.message))
    if (e.code)      parts.push(`code=${e.code}`)
    if (e.status)    parts.push(`status=${e.status}`)
    if (e.errorCode) parts.push(`errorCode=${e.errorCode}`)
    if (parts.length) return parts.join(" | ")
    try { return JSON.stringify(e) } catch { return String(e) }
  }
  return String(err)
}

// ─── Route handler ────────────────────────────────────────────────────────────

export const POST = withEnhancedSecurity(
  async (
    request:     NextRequest,
    context:     SecurityContext,
    routeParams: { params: Promise<{ id: string }> }
  ) => {
    const endpointStartedAt = performance.now()
    const { id: queryId } = await routeParams.params

    if (!queryId || typeof queryId !== "string") {
      return NextResponse.json({ error: "Invalid query ID" }, { status: 400 })
    }

    const queryLoadStartedAt = performance.now()
    const [query, settingsResult] = await Promise.all([
      databaseService.queryService.getQuery(queryId).then(result => ({
        result,
        elapsedMs: performance.now() - queryLoadStartedAt,
      })),
      resolveUserApiKey(context.user.$id),
    ])
    const queryLoadMs = query.elapsedMs
    if (!query.result || query.result.userId !== context.user.$id) {
      return NextResponse.json({ error: "Query not found" }, { status: 404 })
    }

    const execKey  = `${context.user.$id}-${queryId}`
    const existing = activeExecutions.get(execKey)

    if (existing && Date.now() - existing.timestamp < EXECUTION_TTL_MS) {
      console.log(`[QueryRun] Joining existing execution for: ${queryId}`)
      try {
        return buildExecutionResponse(await existing.promise)
      } catch {
        activeExecutions.delete(execKey)
      }
    }

    const promise = executeQuery(context.user, query.result, queryId, {
      endpointStartedAt,
      queryLoadMs,
      apiKey: settingsResult.apiKey,
      settingsLoadMs: settingsResult.settingsLoadMs,
    })
    activeExecutions.set(execKey, { timestamp: Date.now(), promise })

    try {
      return buildExecutionResponse(await promise)
    } finally {
      activeExecutions.delete(execKey)
    }
  },
  {
    rateLimit: {
      maxRequests: 10,
      windowMs:    60 * 1_000,
      onLimitReached: (userId: string) => {
        console.warn(`[RateLimit] User ${userId} exceeded query execution limit`)
      },
    },
    allowedMethods: ["POST"],
    logAttempts:    true,
  }
)

// ─── Core execution logic ─────────────────────────────────────────────────────

async function executeQuery(
  user:    { $id: string },
  query:   QueryConfig,
  queryId: string,
  routeTiming: {
    endpointStartedAt: number
    queryLoadMs: number
    apiKey: string | undefined
    settingsLoadMs: number
  },
): Promise<ExecutionResultPayload> {
  const { apiKey, settingsLoadMs } = routeTiming
  try {
    const filters = query.filters ?? {}

    if (!apiKey) {
      return {
        status: 400,
        body: { error: "Missing API key. Please add your Exa API key in Settings." },
        timing: {
          queryLoadMs: routeTiming.queryLoadMs,
          settingsLoadMs,
          exaWallMs: 0,
          resultProcessingMs: 0,
          snapshotCreateMs: 0,
          postSnapshotMs: 0,
          handlerTotalMs: performance.now() - routeTiming.endpointStartedAt,
        },
      }
    }

    const exaClient = new ExaClient(apiKey)

    console.log(`[QueryRun] Executing search for query: ${queryId}`)

    const exaWallStartedAt = performance.now()
    const exaResponse = await exaClient.search({
      query:          query.query,
      category:       query.category,
      results:        filters.numResults,
      includeDomains: filters.includeDomains,
      excludeDomains: filters.excludeDomains,
      startDate:      filters.startDate,
      endDate:        filters.endDate,
      numResults:     filters.numResults,
    })
    const exaWallMs = performance.now() - exaWallStartedAt

    const { responseTime, searchTime } = exaResponse

    const resultProcessingStartedAt = performance.now()
    const mappedResults: SearchResult[] = (exaResponse.results ?? []).map(
      (r, idx) => {
        const title    = r.title    ?? ""
        const url      = r.url      ?? ""
        const fulltext = r.fullText ?? ""

        let domain = ""
        if (url) {
          try { domain = new URL(url).hostname } catch { /* malformed URL */ }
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
          id:          `${queryId}_${idx}`,
          position:    idx + 1,
          domain,
          contentType: mapContentType((r as any).type),
          title,
          snippet: r.snippet ?? "",
          url,
          contentHash,
          timestamp:   new Date(),
          score:       typeof r.score === "number" ? r.score : 0,
        } as SearchResult
      }
    )
    const resultProcessingMs = performance.now() - resultProcessingStartedAt

    console.log(
      `[QueryRun] ${mappedResults.length} results for query: ${queryId} ` +
      `(Exa-reported searchTime: ${searchTime}ms, responseTime alias: ${responseTime}ms)`
    )

    // Compute config and coverage metadata before creating the snapshot.
    const configHash   = computeConfigHash(query)
    const coverageGap  = computeCoverageGap(
      filters.numResults ?? 50,
      mappedResults.length
    )

    // Log coverage gap for visibility.
    if (coverageGap.status !== "full") {
      console.warn(
        `[QueryRun] Coverage gap for query ${queryId}: ` +
        `requested=${coverageGap.numRequested}, returned=${coverageGap.numReturned}, ` +
        `status=${coverageGap.status}, gapRate=${(coverageGap.gapRate * 100).toFixed(1)}%`
      )
    }

    const snapshotCreateStartedAt = performance.now()
    const snapshot = await databaseService.snapshotService.createSnapshot({
      queryId:  query.id,
      userId:   user.$id,
      results:  mappedResults,
      metadata: {
        totalResults:  mappedResults.length,
        responseTime:  searchTime ?? responseTime,
        executedAt:    new Date().toISOString(),
        executionType: "manual",
        source:        "query_run_api",
        // Stored for drift contamination detection and coverage trend.
        configHash,
        numRequested:  coverageGap.numRequested,
        numReturned:   coverageGap.numReturned,
        coverageGap:   coverageGap.gap,
        coverageRate:  parseFloat((coverageGap.gapRate * 100).toFixed(2)),
        coverageStatus: coverageGap.status,
      },
      timestamp: new Date(),
    })
    const snapshotCreateMs = performance.now() - snapshotCreateStartedAt

    console.log(`[QueryRun] Snapshot created: ${snapshot.id}`)

    // ── Weaviate sync (non-critical) ──────────────────────────────────────────
    getWeaviateService()
      .then(w => w.initialize().then(() => w.syncSnapshot(snapshot)))
      .then(() => console.log(`[QueryRun] Weaviate sync complete: ${snapshot.id}`))
      .catch(err => {
        console.error(
          `[QueryRun] Weaviate sync failed (non-critical) for snapshot ${snapshot.id}: ` +
          formatSyncError(err)
        )
      })

    const postSnapshotStartedAt = performance.now()
    after(async () => {
      try {
        await databaseService.queryService.updateQuery(query.id, { lastRun: new Date() })
      } catch (err) {
        console.error(`[QueryRun] Failed to update lastRun for query ${query.id}:`, formatSyncError(err))
      }
    })
    const postSnapshotMs = performance.now() - postSnapshotStartedAt

    const responsePreparationStartedAt = performance.now()
    const body: Record<string, unknown> = {
      success:        true,
      results:        mappedResults,
      searchTime,
      responseTime,
      totalResults:   mappedResults.length,
      timestamp:      new Date().toISOString(),
      snapshotId:     snapshot.id,
      source:         "query_run_api",
      requestId:      exaResponse.requestId,
      coverageGap: {
        numRequested: coverageGap.numRequested,
        numReturned:  coverageGap.numReturned,
        gap:           coverageGap.gap,
        status:       coverageGap.status,
      },
    }
    const responsePreparationMs = performance.now() - responsePreparationStartedAt
    const handlerTotalMs = performance.now() - routeTiming.endpointStartedAt

    if (process.env.PERFORMANCE_DEBUG === "true") console.info("[QueryRun] Timing", {
      queryId,
      handlerTotalMs: Math.round(handlerTotalMs),
      securityMiddlewareExcluded: true,
      queryLoadMs: Math.round(routeTiming.queryLoadMs),
      settingsLoadMs: Math.round(settingsLoadMs),
      exaReportedSearchMs: typeof searchTime === "number" ? searchTime : null,
      exaResponseTimeFieldMs: typeof responseTime === "number" ? responseTime : null,
      exaWallMs: Math.round(exaWallMs),
      resultProcessingMs: Math.round(resultProcessingMs),
      snapshotCreateMs: Math.round(snapshotCreateMs),
      postSnapshotMs: Math.round(postSnapshotMs),
      responsePreparationMs: Math.round(responsePreparationMs),
      weaviateSyncAwaited: false,
    })

    return {
      status: 200,
      body,
      timing: {
        queryLoadMs: routeTiming.queryLoadMs,
        settingsLoadMs,
        exaWallMs,
        resultProcessingMs,
        snapshotCreateMs,
        postSnapshotMs,
        handlerTotalMs,
      },
    }

  } catch (err) {
    console.error(`[QueryRun] Execution failed for query ${queryId}:`, formatSyncError(err))

    const message = err instanceof Error ? err.message : String(err)
    const isUserFacing =
      message.includes("Missing API key") ||
      message.includes("Exa API Error")   ||
      message.includes("Invalid query")

    return {
      status: 500,
      body: { error: isUserFacing ? message : "Search execution failed. Please try again." },
      timing: {
        queryLoadMs: routeTiming.queryLoadMs,
        settingsLoadMs,
        exaWallMs: 0,
        resultProcessingMs: 0,
        snapshotCreateMs: 0,
        postSnapshotMs: 0,
        handlerTotalMs: performance.now() - routeTiming.endpointStartedAt,
      },
    }
  }
}