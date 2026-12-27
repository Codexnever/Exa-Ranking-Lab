// api/analytics/route.ts
import { createHash } from "crypto"
import {
  type NextRequest,
  NextResponse,
} from "next/server"

import { AnalyticsService } from "@/app/logic/analytics-service"
import {
  getCachedAnalyticsSnapshots,
  setCachedAnalyticsSnapshots,
} from "@/lib/cache/runtime-caches"
import {
  getCurrentUser,
} from "@/lib/middleware/authentication/auth"
import {
  calculateTimeRangeMs,
} from "@/app/logic/analyticsLogic"
import type {
  QueryConfig,
} from "@/types/type"

const analyticsService =
  new AnalyticsService(false)

const VALID_TIME_RANGES =
  new Set([
    "7d",
    "30d",
    "90d",
    "1y",
  ])

function stripRawData(
  analytics: Record<string, unknown>,
) {
  const rest = { ...analytics }
  delete rest.filteredSnapshots
  return rest
}

function getCacheScope(
  range: "7d" | "30d" | "90d" | "1y",
  queries: QueryConfig[],
): string {
  if (queries.length === 0) {
    return `analytics:${range}:all`
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(queries))
    .digest("hex")
    .slice(0, 16)
  return `analytics:${range}:${digest}`
}

function normalizeTimeRange(
  value: unknown,
): {
  range: "7d" | "30d" | "90d" | "1y"
  timeRangeMs: number
} {
  const rawRange =
    typeof value === "string"
      ? value
      : "30d"

  const range =
    VALID_TIME_RANGES.has(
      rawRange,
    )
      ? (rawRange as
          | "7d"
          | "30d"
          | "90d"
          | "1y")
      : "30d"

  return {
    range,
    timeRangeMs:
      calculateTimeRangeMs(range),
  }
}

async function buildAnalyticsResponse(
  queries: QueryConfig[] = [],
  timeRangeValue?: unknown,
  forceRefresh = false,
) {
  const startedAt = performance.now()
  const user =
    await getCurrentUser()

  if (!user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 },
    )
  }

  const {
    range,
    timeRangeMs,
  } = normalizeTimeRange(
    timeRangeValue,
  )

  const cacheScope = getCacheScope(range, queries)
  const cacheControl =
    queries.length > 0
      ? "private, no-store"
      : "private, max-age=60, stale-while-revalidate=30"

  if (!forceRefresh) {
    const cached = getCachedAnalyticsSnapshots<Record<string, unknown>>(
      user.$id,
      cacheScope,
    )
    if (cached) {
      const totalMs = performance.now() - startedAt
      return NextResponse.json(
        cached,
        {
          headers: {
            "Cache-Control": cacheControl,
            "X-Analytics-Time-Range": range,
            "Server-Timing": `cache;dur=${totalMs.toFixed(1)};desc="hit", total;dur=${totalMs.toFixed(1)}`,
          },
        },
      )
    }
  }

  const computeStartedAt = performance.now()
  const analytics =
    await analyticsService.getAnalytics(
      user.$id,
      timeRangeMs,
      queries,
    )
  const computeMs = performance.now() - computeStartedAt

  const response =
    stripRawData(
      analytics as unknown as Record<string, unknown>,
    )

  setCachedAnalyticsSnapshots(user.$id, cacheScope, response)
  const totalMs = performance.now() - startedAt

  return NextResponse.json(
    response,
    {
      headers: {
        "Cache-Control": cacheControl,
        "X-Analytics-Time-Range": range,
        "Server-Timing": `compute;dur=${computeMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
      },
    },
  )
}

export async function GET(
  request: NextRequest,
) {
  try {
    const {
      searchParams,
    } = request.nextUrl

    const timeRange =
      searchParams.get(
        "timeRange",
      ) ?? "30d"
    const forceRefresh =
      searchParams.get("refresh") === "true"

    return await buildAnalyticsResponse(
      [],
      timeRange,
      forceRefresh,
    )
  } catch (err) {
    console.error(
      "[Analytics API] GET failed:",
      err,
    )

    return NextResponse.json(
      {
        error:
          "Failed to fetch analytics",
      },
      { status: 500 },
    )
  }
}

export async function POST(
  request: NextRequest,
) {
  try {
    const body =
      await request.json()

    const queries =
      Array.isArray(body?.queries)
        ? (body.queries as QueryConfig[])
        : []

    const timeRange =
      body?.timeRange ?? "30d"
    const forceRefresh =
      body?.refresh === true

    return await buildAnalyticsResponse(
      queries,
      timeRange,
      forceRefresh,
    )
  } catch (err) {
    console.error(
      "[Analytics API] POST failed:",
      err,
    )

    return NextResponse.json(
      {
        error:
          "Failed to fetch analytics",
      },
      { status: 500 },
    )
  }
}