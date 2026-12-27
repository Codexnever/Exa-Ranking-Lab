// app/api/weaviate/route.ts
import { NextRequest, NextResponse } from "next/server"
import { WeaviateAnalyticsService } from "@/app/services/weaviate/analytics/weaviate-analytics-service"
import { getCurrentUser } from "@/lib/middleware/authentication/auth"
import { RateLimiter } from "@/lib/middleware/ratelimiting/rate-limiter"
import {
  getCachedWeaviateAnalytics,
  setCachedWeaviateAnalytics,
} from "@/lib/cache/runtime-caches"
import type { QueryConfig } from "@/types/type"

// ─── Weaviate singleton ───────────────────────────────────────────────────────

let _analyticsService: WeaviateAnalyticsService | null = null

async function getAnalyticsService(): Promise<WeaviateAnalyticsService> {
  if (!_analyticsService) {
    const { WeaviateService } = await import("@/app/services/weaviate/weaviate-service")
    const weaviate = new WeaviateService()
    _analyticsService = new WeaviateAnalyticsService(false, weaviate)
  }
  return _analyticsService
}

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_REQUESTS   = 100
const WINDOW_MS      = 60 * 60 * 1000   // 1 hour
const MAX_TIME_RANGE = 365 * 24 * 60 * 60 * 1000
const MIN_TIME_RANGE = 60 * 60 * 1000   // 1 hour minimum
const ALLOWED_ORIGIN = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"

/**
 * Strip raw vector-bearing filteredSnapshots from the JSON response so we never
 * ship megabytes of 768-dim float arrays to the browser.
 */
function stripRawSnapshots(data: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...data }
  delete rest.filteredSnapshots
  return rest
}

// ─── POST /api/weaviate ───────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const startTime = performance.now()

  try {
    const user = await getCurrentUser()
    if (!user) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 })

    const limitResult = await RateLimiter.checkLimit(
      user.$id,
      "/api/weaviate",
      { maxRequests: MAX_REQUESTS, windowMs: WINDOW_MS },
      request,
    )
    if (!limitResult.allowed) {
      return NextResponse.json(
        { success: false, error: "Rate limit exceeded. Try again later." },
        { status: 429 },
      )
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ success: false, error: "Invalid JSON body" }, { status: 400 })
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ success: false, error: "Request body must be a JSON object" }, { status: 400 })
    }

    const b = body as Record<string, unknown>
    const forceRefresh = b.refresh === true

    let timeRangeMs = MAX_TIME_RANGE
    if (b.timeRangeMs !== undefined) {
      if (typeof b.timeRangeMs !== "number" || !isFinite(b.timeRangeMs)) {
        return NextResponse.json({ success: false, error: "'timeRangeMs' must be a number" }, { status: 400 })
      }
      if (b.timeRangeMs < MIN_TIME_RANGE || b.timeRangeMs > MAX_TIME_RANGE) {
        return NextResponse.json(
          { success: false, error: `'timeRangeMs' must be between ${MIN_TIME_RANGE} and ${MAX_TIME_RANGE}` },
          { status: 400 },
        )
      }
      timeRangeMs = b.timeRangeMs
    }

    const queries: QueryConfig[] = Array.isArray(b.queries) ? (b.queries as QueryConfig[]) : []
    const cacheScope = `${timeRangeMs}:${queries.length}`

    if (!forceRefresh) {
      const cached = getCachedWeaviateAnalytics<Record<string, unknown>>(user.$id, cacheScope)
      if (cached) {
        const totalMs = performance.now() - startTime
        return NextResponse.json(
          {
            success: true,
            data: cached,
            timestamp: new Date().toISOString(),
            processingTimeMs: Math.round(totalMs),
          },
          {
            headers: {
              "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", total;dur=${totalMs.toFixed(1)}`,
            },
          },
        )
      }
    }

    const weaviateStartedAt = performance.now()
    const analyticsService = await getAnalyticsService()
    const analytics = await analyticsService.getAnalytics(user.$id, timeRangeMs, queries)
    const weaviateMs = performance.now() - weaviateStartedAt

    const trimmed = stripRawSnapshots(analytics as unknown as Record<string, unknown>)
    setCachedWeaviateAnalytics(user.$id, cacheScope, trimmed)
    const totalMs = performance.now() - startTime

    return NextResponse.json(
      {
        success: true,
        data: trimmed,
        timestamp: new Date().toISOString(),
        processingTimeMs: Math.round(totalMs),
      },
      {
        headers: {
          "Server-Timing": `weaviate;dur=${weaviateMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
        },
      },
    )
  } catch (err) {
    console.error("[Weaviate] POST failed:", err)
    return NextResponse.json(
      { success: false, error: "Failed to retrieve analytics" },
      { status: 500 },
    )
  }
}

// ─── GET /api/weaviate (health check) ────────────────────────────────────────

export async function GET() {
  try {
    const user = await getCurrentUser()
    if (!user) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 })

    const analyticsService = await getAnalyticsService()
    const isConnected = (analyticsService as unknown as { weaviate?: { isWeaviateConnected?: () => boolean } }).weaviate?.isWeaviateConnected?.() ?? false

    return NextResponse.json({
      success: true,
      status: "healthy",
      weaviateConnected: isConnected,
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    console.error("[Weaviate] GET health check failed:", err)
    return NextResponse.json(
      { success: false, error: "Service unavailable" },
      { status: 503 },
    )
  }
}

// ─── OPTIONS (preflight) ──────────────────────────────────────────────────────

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    },
  })
}
