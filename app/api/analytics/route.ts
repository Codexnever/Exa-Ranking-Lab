// api/analytics/route.ts
import {
  type NextRequest,
  NextResponse,
} from "next/server"

import { AnalyticsService } from "@/app/logic/analytics-service"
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
  const {
    filteredSnapshots: _,
    ...rest
  } = analytics

  return rest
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
  request: NextRequest,
  queries: QueryConfig[] = [],
  timeRangeValue?: unknown,
) {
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

  const analytics =
    await analyticsService.getAnalytics(
      user.$id,
      timeRangeMs,
      queries,
    )

  const response =
    stripRawData(
      analytics as unknown as Record<string, unknown>,
    )

  return NextResponse.json(
    response,
    {
      headers: {
        "Cache-Control":
          queries.length > 0
            ? "private, no-store"
            : "private, max-age=60, stale-while-revalidate=30",
        "X-Analytics-Time-Range":
          range,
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

    return await buildAnalyticsResponse(
      request,
      [],
      timeRange,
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

    return await buildAnalyticsResponse(
      request,
      queries,
      timeRange,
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