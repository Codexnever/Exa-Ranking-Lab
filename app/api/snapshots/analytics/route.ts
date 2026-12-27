// app/api/snapshots/analytics/route.ts
import { type NextRequest, NextResponse } from "next/server"
import { databaseService } from "@/app/services/database/database-service"
import { getCurrentUser } from "@/lib/middleware/authentication/auth"
import {
  getCachedAnalyticsSnapshots,
  setCachedAnalyticsSnapshots,
} from "@/lib/cache/runtime-caches"
import type { RankingSnapshot } from "@/types/type"

const DEFAULT_LIMIT = 100
const MIN_LIMIT = 1
const MAX_LIMIT = 1000

function parseLimit(raw: string | null): number {
  if (!raw) return DEFAULT_LIMIT
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, parsed))
}

/**
 * Removes heavy raw text blobs (fullText/text/rawText/highlights) that Home and
 * Analytics charts never render, shrinking transfer size drastically.
 */
function trimSnapshotsForAnalytics(snapshots: RankingSnapshot[]): RankingSnapshot[] {
  return snapshots.map(snapshot => ({
    ...snapshot,
    results: Array.isArray(snapshot.results)
      ? snapshot.results.map(result => {
          const rest = { ...(result as unknown as Record<string, unknown>) }
          delete rest.fullText
          delete rest.text
          delete rest.rawText
          delete rest.highlights
          delete rest.highlightScores
          return rest as unknown as RankingSnapshot["results"][number]
        })
      : [],
  }))
}

export async function GET(request: NextRequest) {
  const startedAt = performance.now()
  try {
    const user = await getCurrentUser()
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const { searchParams } = new URL(request.url)
    const queryId = searchParams.get("queryId") ?? undefined
    const limit = parseLimit(searchParams.get("limit"))
    const forceRefresh = searchParams.get("refresh") === "true"

    // userId always from auth — never from query string
    const userId = user.$id
    const cacheScope = `${queryId ?? "all"}:${limit}`

    if (!forceRefresh) {
      const cached = getCachedAnalyticsSnapshots<RankingSnapshot[]>(userId, cacheScope)
      if (cached) {
        const totalMs = performance.now() - startedAt
        return NextResponse.json(cached, {
          headers: {
            "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", total;dur=${totalMs.toFixed(1)}`,
          },
        })
      }
    }

    const fetchStartedAt = performance.now()
    const rawSnapshots = await databaseService.snapshotService.getSnapshots(
      queryId,
      userId,
      limit,
    )
    const fetchMs = performance.now() - fetchStartedAt

    const trimStartedAt = performance.now()
    const snapshots = trimSnapshotsForAnalytics(rawSnapshots)
    const trimMs = performance.now() - trimStartedAt

    setCachedAnalyticsSnapshots(userId, cacheScope, snapshots)
    const totalMs = performance.now() - startedAt

    return NextResponse.json(snapshots, {
      headers: {
        "Server-Timing": `fetch;dur=${fetchMs.toFixed(1)}, trim;dur=${trimMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
      },
    })
  } catch (err) {
    console.error("[GET /api/snapshots/analytics] Failed:", err)
    return NextResponse.json({ error: "Failed to fetch analytics snapshots" }, { status: 500 })
  }
}
