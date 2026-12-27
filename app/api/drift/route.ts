// app/api/drift/route.ts
import { type NextRequest, NextResponse } from "next/server";
import { databaseService } from "@/app/services/database/database-service";
import { analyzeDriftForQueries } from "@/app/logic/driftAnalyzer";
import { getEmbeddingService } from "@/app/services/EmbeddingService";
import { withEnhancedSecurity } from "@/lib/middleware/security/security-middleware";
import { getCachedDriftResponse, setCachedDriftResponse } from "@/lib/cache/runtime-caches";
import { SecurityContext } from "@/types/type";

const DEFAULT_DRIFT_SNAPSHOT_LIMIT = 150;
const MIN_DRIFT_SNAPSHOT_LIMIT = 2;
const MAX_DRIFT_SNAPSHOT_LIMIT = 1000;

function parseSnapshotLimit(raw: string | null): number {
  if (!raw) return DEFAULT_DRIFT_SNAPSHOT_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_DRIFT_SNAPSHOT_LIMIT;
  return Math.min(MAX_DRIFT_SNAPSHOT_LIMIT, Math.max(MIN_DRIFT_SNAPSHOT_LIMIT, parsed));
}

async function getDriftHandler(request: NextRequest, context: SecurityContext) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const queryid = searchParams.get("queryid") || undefined;
    const forceRefresh = searchParams.get("refresh") === "true";
    const snapshotLimit = parseSnapshotLimit(searchParams.get("limit"));
    const userId = context.user.$id;
    const cacheScope = `list:${queryid ?? "all"}:${snapshotLimit}`;

    const startTime = performance.now();

    if (!forceRefresh) {
      const cached = getCachedDriftResponse<Record<string, unknown>>(userId, cacheScope);
      if (cached) {
        const totalMs = performance.now() - startTime;
        return NextResponse.json(cached, {
          headers: {
            "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", fetch;dur=0.0, drift;dur=0.0, total;dur=${totalMs.toFixed(1)}`,
          },
        });
      }
    }

    const snapshotFetchStartedAt = performance.now();
    const [queries, snapshots] = await Promise.all([
      databaseService.queryService.getQueries(userId),
      databaseService.snapshotService.getSnapshots(queryid, userId, snapshotLimit)
    ]);
    const snapshotFetchMs = performance.now() - snapshotFetchStartedAt;


    if (queries.length === 0) {
      const totalMs = performance.now() - startTime;
      return NextResponse.json(
        {
          results: [],
          metadata: {
            totalQueries: 0,
            totalSnapshots: snapshots.length,
            processingTime: totalMs,
            timestamp: new Date().toISOString(),
            message: "No queries found for analysis"
          }
        },
        {
          headers: {
            "Server-Timing": `fetch;dur=${snapshotFetchMs.toFixed(1)}, drift;dur=0.0, total;dur=${totalMs.toFixed(1)}`,
          },
        }
      );
    }

    //  Enhanced drift analysis with performance metrics
    const cacheBefore = getEmbeddingService().cacheStats;
    const driftStartedAt = performance.now();
    const driftResults = await analyzeDriftForQueries(
      queries.map((q) => ({ id: q.id, name: q.name })),
      snapshots,
    );
    const driftCalculationMs = performance.now() - driftStartedAt;
    const cacheAfter = getEmbeddingService().cacheStats;
    const totalProcessingTime = performance.now() - startTime;

    // Sort by latest drift score (highest drift first)
    driftResults.sort((a, b) => (b.latestDrift || 0) - (a.latestDrift || 0));


    const payload = {
      results: driftResults,
      metadata: {
        totalQueries: queries.length,
        totalSnapshots: snapshots.length,
        snapshotLimit,
        processingTime: totalProcessingTime,
        timestamp: new Date().toISOString(),
        userId: userId, // Include for debugging
      }
    };
    setCachedDriftResponse(userId, cacheScope, payload);

    return NextResponse.json(
      payload,
      {
        headers: {
          "Server-Timing": `fetch;dur=${snapshotFetchMs.toFixed(1)}, drift;dur=${driftCalculationMs.toFixed(1)}, total;dur=${totalProcessingTime.toFixed(1)}`,
        },
      }
    );

  } catch (error) {
    console.error("[Drift API] Failed to analyze drift:", error);
    return NextResponse.json(
      {
        error: "Failed to analyze drift",
        details: process.env.NODE_ENV === 'development' ?
          (error instanceof Error ? error.message : "Unknown error") :
          undefined
      },
      { status: 500 }
    );
  }
}

//  Apply security middleware with appropriate rate limiting
export const GET = withEnhancedSecurity(getDriftHandler, {
  rateLimit: {
    windowMs: 60 * 1000, // 1 minute window
    maxRequests: 15,     // 15 requests per minute per user
  },
  allowedMethods: ['GET'],
  logAttempts: true,
});
