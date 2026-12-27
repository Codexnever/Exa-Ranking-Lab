// app/api/weaviate/semantic-analytics/route.ts
import { NextRequest, NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/middleware/authentication/auth"
import { databaseService } from "@/app/services/database/database-service"
import {
  getCachedWeaviateAnalytics,
  setCachedWeaviateAnalytics,
} from "@/lib/cache/runtime-caches"

// ─── Singletons ───────────────────────────────────────────────────────────────

let _enhancedService: import("@/app/services/weaviate/analytics/enhanced-analytics-service").EnhancedAnalyticsService | null = null

async function getEnhancedService() {
  if (!_enhancedService) {
    const { WeaviateService }          = await import("@/app/services/weaviate/weaviate-service")
    const { EnhancedAnalyticsService } = await import("@/app/services/weaviate/analytics/enhanced-analytics-service")
    _enhancedService = new EnhancedAnalyticsService(false, new WeaviateService())
  }
  return _enhancedService
}

// ─── Constants ────────────────────────────────────────────────────────────────

const VALID_TIME_RANGES: Record<string, number> = {
  "7d":  7   * 24 * 60 * 60 * 1000,
  "30d": 30  * 24 * 60 * 60 * 1000,
  "90d": 90  * 24 * 60 * 60 * 1000,
  "1y":  365 * 24 * 60 * 60 * 1000,
}

interface CachedSemanticPayload {
  data: Record<string, unknown>
  nextCursor: string | null
}

// ─── Response shaping ─────────────────────────────────────────────────────────

/** Remove raw vector fields from an anomaly or cluster item without mutating inputs. */
function stripItemVectors(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item
  const cloned = { ...(item as Record<string, unknown>) }
  delete cloned.vector
  if (cloned._additional && typeof cloned._additional === "object" && !Array.isArray(cloned._additional)) {
    const additional = { ...(cloned._additional as Record<string, unknown>) }
    delete additional.vector
    if (Object.keys(additional).length > 0) {
      cloned._additional = additional
    } else {
      delete cloned._additional
    }
  }
  return cloned
}

/**
 * Strip raw snapshot arrays and high-dimensional vector payloads (cluster
 * centroids and item vectors) at the API boundary so server-side math stays intact.
 */
function stripRawData(data: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...data }
  delete rest.filteredSnapshots

  if (rest.semanticInsights && typeof rest.semanticInsights === "object" && !Array.isArray(rest.semanticInsights)) {
    const insights = { ...(rest.semanticInsights as Record<string, unknown>) }

    if (
      insights.semanticClusters &&
      typeof insights.semanticClusters === "object" &&
      !Array.isArray(insights.semanticClusters)
    ) {
      const semanticClusters = { ...(insights.semanticClusters as Record<string, unknown>) }
      if (Array.isArray(semanticClusters.clusters)) {
        semanticClusters.clusters = semanticClusters.clusters.map(cluster => {
          if (!cluster || typeof cluster !== "object" || Array.isArray(cluster)) return cluster
          const clonedCluster = { ...(cluster as Record<string, unknown>) }
          delete clonedCluster.centroid
          if (Array.isArray(clonedCluster.items)) {
            clonedCluster.items = clonedCluster.items.map(stripItemVectors)
          }
          return clonedCluster
        })
      }
      insights.semanticClusters = semanticClusters
    }

    if (
      insights.contentAnomalies &&
      typeof insights.contentAnomalies === "object" &&
      !Array.isArray(insights.contentAnomalies)
    ) {
      const contentAnomalies = { ...(insights.contentAnomalies as Record<string, unknown>) }
      if (Array.isArray(contentAnomalies.anomalies)) {
        contentAnomalies.anomalies = contentAnomalies.anomalies.map(stripItemVectors)
      }
      insights.contentAnomalies = contentAnomalies
    }

    rest.semanticInsights = insights
  }

  return rest
}

// ─── GET /api/weaviate/semantic-analytics ─────────────────────────────────────

export async function GET(request: NextRequest) {
  const startedAt = performance.now()
  try {
    //  Auth required — userId always from session
    const user = await getCurrentUser()
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const { searchParams } = new URL(request.url)

    //  timeRange validated against known values
    const requestedRange = searchParams.get("timeRange") ?? "30d"
    const normalizedRange = requestedRange in VALID_TIME_RANGES ? requestedRange : "30d"
    const timeRangeMs = VALID_TIME_RANGES[normalizedRange]
    const forceRefresh = searchParams.get("refresh") === "true"
    const cacheScope = `semantic:${normalizedRange}`

    if (!forceRefresh) {
      const cached = getCachedWeaviateAnalytics<CachedSemanticPayload>(user.$id, cacheScope)
      if (cached) {
        const totalMs = performance.now() - startedAt
        return NextResponse.json(
          {
            success:    true,
            data:       cached.data,
            nextCursor: cached.nextCursor,
            timeRange:  normalizedRange,
            timestamp:  new Date().toISOString(),
          },
          {
            headers: {
              "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", total;dur=${totalMs.toFixed(1)}`,
            },
          },
        )
      }
    }

    console.log(`[SemanticAnalytics] user=${user.$id}, timeRange=${normalizedRange}`)

    //  Singleton — no re-init on every request
    const analyticsService = await getEnhancedService()

    //  userId always from auth session — not from query string
    const queriesStartedAt = performance.now()
    const queries = await databaseService.queryService.getQueries(user.$id)
    const queriesMs = performance.now() - queriesStartedAt

    const semanticStartedAt = performance.now()
    const analyticsData = await analyticsService.getSemanticAnalytics(
      user.$id,
      timeRangeMs,
      queries
    )
    const semanticMs = performance.now() - semanticStartedAt

    //  Strip filteredSnapshots and raw vectors — client never needs them
    const response = stripRawData(analyticsData as unknown as Record<string, unknown>)
    const totalMs = performance.now() - startedAt

    // Surface semantic backend failures instead of returning fake 200 OK with empty cards.
    // Never cache failed 503 responses.
    if (analyticsData.error && analyticsData.dataSourceType !== "weaviate") {
      return NextResponse.json(
        {
          success:   false,
          error:     analyticsData.error,
          data:      response,
          timeRange: normalizedRange,
          timestamp: new Date().toISOString(),
        },
        {
          status: 503,
          headers: {
            "Server-Timing": `queries;dur=${queriesMs.toFixed(1)}, semantic;dur=${semanticMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
          },
        },
      )
    }

    const nextCursor = analyticsData.nextCursor ?? null
    setCachedWeaviateAnalytics<CachedSemanticPayload>(user.$id, cacheScope, {
      data: response,
      nextCursor,
    })

    return NextResponse.json(
      {
        success:    true,
        data:       response,
        nextCursor,
        timeRange:  normalizedRange,
        timestamp:  new Date().toISOString(),
      },
      {
        headers: {
          "Server-Timing": `queries;dur=${queriesMs.toFixed(1)}, semantic;dur=${semanticMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
        },
      },
    )
  } catch (err) {
    console.error("[SemanticAnalytics] Failed:", err)
    //  No internal error details exposed to client
    return NextResponse.json(
      { success: false, error: "Failed to fetch semantic analytics" },
      { status: 500 }
    )
  }
}
