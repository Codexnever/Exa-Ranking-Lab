import { type NextRequest, NextResponse } from "next/server";
import { databaseService } from "@/app/services/database/database-service";
import { analyzeDrift } from "@/app/logic/driftAnalyzer";
import { getEmbeddingService } from "@/app/services/EmbeddingService";
import { withEnhancedSecurity } from "@/lib/middleware/security/security-middleware";
import { getCachedDriftResponse, setCachedDriftResponse } from "@/lib/cache/runtime-caches";
import { SecurityContext } from "@/types/type";

const DEFAULT_QUERY_SNAPSHOT_LIMIT = 30;
const MIN_QUERY_SNAPSHOT_LIMIT = 2;
const MAX_QUERY_SNAPSHOT_LIMIT = 200;

function parseSnapshotLimit(raw: string | null): number {
  if (!raw) return DEFAULT_QUERY_SNAPSHOT_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_QUERY_SNAPSHOT_LIMIT;
  return Math.min(MAX_QUERY_SNAPSHOT_LIMIT, Math.max(MIN_QUERY_SNAPSHOT_LIMIT, parsed));
}

async function getSingleDriftHandler(
  request: NextRequest,
  context: SecurityContext,
  routeParams: { params: Promise<{ queryid: string }> }
) {
  let queryid = "unknown";

  try {
    const params = await routeParams.params;
    queryid = params.queryid;

    const userId = context.user.$id;

    if (!queryid?.trim()) {
      return NextResponse.json(
        { error: "Invalid query ID" },
        { status: 400 }
      );
    }


    // Measures the entire API request.
    const routeStartTime = performance.now();
    const forceRefresh = request.nextUrl.searchParams.get("refresh") === "true";
    const snapshotLimit = parseSnapshotLimit(request.nextUrl.searchParams.get("limit"));
    const cacheScope = `single:${queryid}:${snapshotLimit}`;

    if (!forceRefresh) {
      const cached = getCachedDriftResponse<Record<string, unknown>>(userId, cacheScope);
      if (cached) {
        const totalMs = performance.now() - routeStartTime;
        return NextResponse.json(cached, {
          headers: {
            "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", query;dur=0.0, snapshots;dur=0.0, drift;dur=0.0, total;dur=${totalMs.toFixed(1)}`,
          },
        });
      }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Load query and snapshots in parallel (ownership verified before use)
    // ─────────────────────────────────────────────────────────────────────

    const queryLoadStartedAt = performance.now();
    const snapshotFetchStartedAt = performance.now();

    const [queryResult, snapshotsResult] = await Promise.all([
      databaseService.queryService.getQuery(queryid).then((value) => ({
        value,
        elapsedMs: performance.now() - queryLoadStartedAt,
      })),
      databaseService.snapshotService
        .getSnapshots(queryid, userId, snapshotLimit)
        .then((value) => ({
          value,
          elapsedMs: performance.now() - snapshotFetchStartedAt,
        })),
    ]);

    const query = queryResult.value;
    const queryLoadMs = queryResult.elapsedMs;

    if (!query) {
      return NextResponse.json(
        {
          error: "Query not found",
          queryId: queryid,
        },
        { status: 404 }
      );
    }

    if (query.userId !== userId) {
      console.warn(
        `[Drift API] Unauthorized access attempt: user ${userId} ` +
        `tried to access query ${queryid} owned by ${query.userId}`
      );

      return NextResponse.json(
        {
          error: "Access denied - you don't own this query",
        },
        { status: 403 }
      );
    }

    const snapshots = snapshotsResult.value;
    const snapshotFetchMs = snapshotsResult.elapsedMs;


    const coverageSnapshots = snapshots.map((s) => ({
      id: s.id,
      timestamp: s.timestamp,
      metadata: {
        numRequested: s.metadata?.numRequested,
        numReturned: s.metadata?.numReturned ?? s.results?.length ?? 0,
        configHash: s.metadata?.configHash,
      },
      resultCount: s.results?.length ?? 0,
    }));

    // ─────────────────────────────────────────────────────────────────────
    // Not enough data for a comparison
    // ─────────────────────────────────────────────────────────────────────

    if (snapshots.length < 2) {
      const totalMs = performance.now() - routeStartTime;
      return NextResponse.json(
        {
          queryId: queryid,
          queryName: query.name,
          driftTimeline: [],
          averageDrift: 0,
          maxDrift: 0,
          latestDrift: 0,
          stability: "stable" as const,
          driftTrend: "stable" as const,
          totalContentChanges: 0,
          averageCacheHitRate: 0,
          totalResultsCompared: 0,
          contentStabilityRate: 0,
          totalProcessingTime: 0,
          routeProcessingTime: totalMs,
          coverageSnapshots,
          metadata: {
            snapshotsAnalyzed: snapshots.length,
            processingTime: totalMs,
            timestamp: new Date().toISOString(),
            message:
              `Insufficient snapshots: found ${snapshots.length}, ` +
              `need at least 2 for drift analysis`,
          },
        },
        {
          headers: {
            "Server-Timing": `query;dur=${queryLoadMs.toFixed(1)}, snapshots;dur=${snapshotFetchMs.toFixed(1)}, drift;dur=0.0, total;dur=${totalMs.toFixed(1)}`,
          },
        }
      );
    }

    // ─────────────────────────────────────────────────────────────────────
    // Drift analysis + cache metrics
    // ─────────────────────────────────────────────────────────────────────

    const cacheBefore = getEmbeddingService().cacheStats;

    // Start BEFORE analyzeDrift(), not after it.
    const driftStartedAt = performance.now();

    const driftResult = await analyzeDrift(
      queryid,
      query.name,
      snapshots
    );

    const driftCalculationMs =
      performance.now() - driftStartedAt;

    const cacheAfter = getEmbeddingService().cacheStats;

    // ─────────────────────────────────────────────────────────────────────
    // Per-request embedding cache hit rate
    //
    // Hits = L1 hits + Redis hits
    // Lookups = L1 hits + Redis hits + misses
    // ─────────────────────────────────────────────────────────────────────

    const l1Hits =
      cacheAfter.l1Hits - cacheBefore.l1Hits;

    const redisHits =
      cacheAfter.redisHits - cacheBefore.redisHits;

    const cacheMisses =
     cacheAfter.totalMisses - cacheBefore.totalMisses;

    const cacheHits = l1Hits + redisHits;

    const cacheLookups =
      cacheHits + cacheMisses;

    const requestCacheHitRate =
      cacheLookups > 0
        ? cacheHits / cacheLookups
        : 0;

    // ─────────────────────────────────────────────────────────────────────
    // Full route timing
    // ─────────────────────────────────────────────────────────────────────

    const routeProcessingTime =
      performance.now() - routeStartTime;


    // ─────────────────────────────────────────────────────────────────────
    // Performance diagnostics
    // ─────────────────────────────────────────────────────────────────────

    if (process.env.PERFORMANCE_DEBUG === "true") {
    }

    // ─────────────────────────────────────────────────────────────────────
    // Response
    // ─────────────────────────────────────────────────────────────────────

    const payload = {
      ...driftResult,

      // Per-request cache metric.
      // This replaces the global L1 cache hit rate returned by analyzeDrift.
      averageCacheHitRate: requestCacheHitRate,

      // Full HTTP request timing.
      routeProcessingTime,

      // Lightweight coverage series so the detail page avoids a second full /api/snapshots fetch.
      coverageSnapshots,

      metadata: {
        snapshotsAnalyzed: snapshots.length,
        snapshotLimit,

        processingTime: routeProcessingTime,

        timestamp: new Date().toISOString(),

        queryId: queryid,

        userId,
      },
    };
    setCachedDriftResponse(userId, cacheScope, payload);

    return NextResponse.json(
      payload,
      {
        headers: {
          "Server-Timing": `query;dur=${queryLoadMs.toFixed(1)}, snapshots;dur=${snapshotFetchMs.toFixed(1)}, drift;dur=${driftCalculationMs.toFixed(1)}, total;dur=${routeProcessingTime.toFixed(1)}`,
        },
      }
    );
  } catch (error) {
    console.error(
      `[Drift API] Failed to analyze drift for query ${queryid}:`,
      error
    );

    return NextResponse.json(
      {
        error: "Failed to analyze drift for query",

        details:
          process.env.NODE_ENV === "development"
            ? error instanceof Error
              ? error.message
              : "Unknown error"
            : undefined,
      },
      { status: 500 }
    );
  }
}

export const GET = withEnhancedSecurity(getSingleDriftHandler, {
  rateLimit: {
    windowMs: 60 * 1000,
    maxRequests: 30,
  },

  allowedMethods: ["GET"],

  logAttempts: true,
});