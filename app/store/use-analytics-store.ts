// app/store/use-analytics-store.ts
import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"
import { toast } from "sonner"
import type {
  AnalyticsData,
  RankingSnapshot,
  QueryConfig,
} from "@/types/type"
import { analyticsCalculations } from "@/app/logic/analyticsLogic"
import { getTimeRangeString } from "@/utils/timeRangeString"

let analyticsRequestSequence = 0
let completedRequestKey: string | null = null

// ─── Types ────────────────────────────────────────────────────────────────────

interface AnalyticsState {
  analytics:            AnalyticsData | null
  isLoading:            boolean
  error:                string | null
  lastCalculationHash:  string
  dataSource:           "appwrite" | "weaviate"
}

interface AnalyticsActions {
  fetchAnalytics: (
    userId?:        string,
    timeRangeMs?:   number,
    queries?:       QueryConfig[],
    forceRefresh?:  boolean           
  ) => Promise<void>

  clearAnalytics:                  () => void
  setDataSource:                   (source: "appwrite" | "weaviate") => void

  calculateAnalyticsFromSnapshots: (
  snapshots: RankingSnapshot[],
  queries?: QueryConfig[],
  timeRange?: "7d" | "30d" | "90d" | "1y",
) => void

  // Internal helpers (not exposed on hook but needed by actions)
  _getAppwriteAnalytics: (userId: string, timeRangeMs?: number, queries?: QueryConfig[]) => Promise<AnalyticsData>
  _getWeaviateAnalytics: (userId: string, timeRangeMs?: number, queries?: QueryConfig[]) => Promise<AnalyticsData>
}

type AnalyticsStore = AnalyticsState & AnalyticsActions

// ─── Snapshot hash ────────────────────────────────────────────────────────────
const DEFAULT_ANALYTICS_TIME_RANGE_MS =
  30 * 24 * 60 * 60 * 1000

function makeSnapshotFingerprint(
  snapshots: RankingSnapshot[],
): string {
  return snapshots
    .map(
      (s) =>
        `${s.id}:${s.timestamp}`,
    )
    .sort()
    .join("|")
}

function makeQueryFingerprint(
  queries: QueryConfig[],
): string {
  return queries
    .map((query) => JSON.stringify(query))
    .sort()
    .join("|")
}

// ─── SSR-safe localStorage storage for zustand persist ───────────────────────
// createJSONStorage handles JSON serialization correctly.
// The lambda defers window access until runtime (not module eval time).
const storage = createJSONStorage(() => {
  if (typeof window === "undefined") {
    // Server: no-op storage — nothing persists, nothing throws
    return {
      getItem:    ()  => null,
      setItem:    ()  => {},
      removeItem: ()  => {},
    } as unknown as Storage
  }

  // Client: safe localStorage wrapper with size guard
  return {
    getItem: (key: string) => {
      try { return localStorage.getItem(key) }
      catch { return null }
    },
    setItem: (key: string, value: string) => {
      try {
        const sizeKB = new Blob([value]).size / 1024
        if (sizeKB > 4500) {
          console.warn(`[AnalyticsStore] Skipping persist — data too large (${sizeKB.toFixed(0)}KB)`)
          return
        }
        localStorage.setItem(key, value)
      } catch (err) {
        console.warn("[AnalyticsStore] localStorage.setItem failed:", err)
        // Attempt to clear stale keys and retry once
        try {
          localStorage.removeItem(key)
          localStorage.setItem(key, value)
        } catch { /* give up silently */ }
      }
    },
    removeItem: (key: string) => {
      try { localStorage.removeItem(key) }
      catch { /* ignore */ }
    },
  } as Storage
})

// ─── Store ────────────────────────────────────────────────────────────────────

export const useAnalyticsStore = create<AnalyticsStore>()(
  persist(
    (set, get) => ({
      // ── State ──────────────────────────────────────────────────────────────
      analytics:           null,
      isLoading:           false,
      error:               null,
      lastCalculationHash: "",
      dataSource:          "appwrite",

      // ── Actions ────────────────────────────────────────────────────────────

      setDataSource: (source) => {
        const current = get().dataSource
        if (source === current) return
        ++analyticsRequestSequence
        completedRequestKey = null
        console.log(`[AnalyticsStore] Switching source: ${current} → ${source}`)
        set({ dataSource: source, analytics: null, lastCalculationHash: "" })
      },

      fetchAnalytics: async (
  userId?,
  timeRangeMs?: number,
  queries = [],
  forceRefresh = false,
) => {
  const { analytics, dataSource } = get()

  const normalizedUserId =
    userId?.trim()

  if (!normalizedUserId) {
    console.error(
      "[AnalyticsStore] fetchAnalytics: invalid userId",
      userId,
    )

    set({
      error: "Valid userId is required",
      isLoading: false,
    })

    return
  }

  const effectiveTimeRangeMs =
    timeRangeMs ??
    DEFAULT_ANALYTICS_TIME_RANGE_MS

  const queryFingerprint =
    dataSource === "weaviate"
      ? makeQueryFingerprint(queries)
      : ""

  const requestKey = JSON.stringify([
    normalizedUserId,
    dataSource,
    effectiveTimeRangeMs,
    queryFingerprint,
  ])

  if (
    analytics &&
    completedRequestKey === requestKey &&
    !forceRefresh
  ) {
    return
  }

  const requestSequence =
    ++analyticsRequestSequence

  set({
    isLoading: true,
    error: null,
  })

  try {
    const data =
      dataSource === "weaviate"
        ? await get()._getWeaviateAnalytics(
            normalizedUserId,
            effectiveTimeRangeMs,
            queries,
          )
        : await get()._getAppwriteAnalytics(
    normalizedUserId,
    effectiveTimeRangeMs,
    queries,
  )

    if (
      requestSequence !==
      analyticsRequestSequence
    ) {
      return
    }

    completedRequestKey =
      requestKey

    set({
      analytics: data,
      isLoading: false,
      error: null,
    })
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Failed to fetch analytics"

    console.error(
      "[AnalyticsStore] fetchAnalytics failed:",
      err,
    )

    if (
      requestSequence !==
      analyticsRequestSequence
    ) {
      return
    }

    set({
      error: message,
      isLoading: false,
    })

    toast.error(
      `Analytics error: ${message}`,
    )
  }
},

  calculateAnalyticsFromSnapshots: (
  snapshots,
  queries = [],
  timeRangeMs,
) => {
  if (!Array.isArray(snapshots)) {
    return
  }

  const effectiveTimeRangeMs =
    timeRangeMs ??
    DEFAULT_ANALYTICS_TIME_RANGE_MS

  const snapshotFingerprint =
    makeSnapshotFingerprint(
      snapshots,
    )

  const queryFingerprint =
    makeQueryFingerprint(
      queries,
    )

  const calculationFingerprint =
    JSON.stringify([
      snapshotFingerprint,
      queryFingerprint,
      effectiveTimeRangeMs,
    ])

  if (
    calculationFingerprint ===
      get().lastCalculationHash &&
    snapshots.length > 0
  ) {
    return
  }

  try {
    const timeRange =
      getTimeRangeString(
        effectiveTimeRangeMs,
      )

    const result =
      analyticsCalculations(
        queries,
        snapshots,
        timeRange,
      )

    set({
      analytics:
        result as unknown as AnalyticsData,
      lastCalculationHash:
        calculationFingerprint,
      error: null,
    })
  } catch (err) {
    console.error(
      "[AnalyticsStore] Local calculation failed:",
      err,
    )

    set({
      error:
        "Analytics calculation failed",
      lastCalculationHash: "",
    })
  }
},

      clearAnalytics: () => {
        ++analyticsRequestSequence
        completedRequestKey = null
        set({ analytics: null, error: null, isLoading: false, lastCalculationHash: "" })
      },

      // ── Internal helpers ──────────────────────────────────────────────────

   _getAppwriteAnalytics: async (
  userId: string,
  timeRangeMs: number = DEFAULT_ANALYTICS_TIME_RANGE_MS,
  queries: QueryConfig[] = [],
): Promise<AnalyticsData> => {
  if (!userId?.trim()) {
    throw new Error(
      "Valid userId is required for Appwrite analytics",
    )
  }

  const day = 24 * 60 * 60 * 1000

  const timeRange =
    timeRangeMs <= 7 * day
      ? "7d"
      : timeRangeMs <= 30 * day
        ? "30d"
        : timeRangeMs <= 90 * day
          ? "90d"
          : "1y"

  const response = await fetch(
    "/api/analytics",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      credentials: "include",
      cache: "no-store",
      body: JSON.stringify({
        timeRange,
        queries,
      }),
    },
  )

  const result = await response.json()

  if (!response.ok) {
    throw new Error(
      result.error ??
        `Analytics API error: ${response.status}`,
    )
  }

  return result as AnalyticsData
},

      _getWeaviateAnalytics: async (
  userId,
  timeRangeMs = DEFAULT_ANALYTICS_TIME_RANGE_MS,
  queries = [],
) => {
  if (!userId?.trim()) {
    throw new Error(
      "Valid userId is required for Weaviate analytics",
    )
  }

  const response = await fetch(
    "/api/weaviate",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: userId.trim(),
        timeRangeMs,
        queries,
      }),
    },
  )

  const result =
    await response.json()

  if (
    !response.ok ||
    !result.success ||
    !result.data
  ) {
    throw new Error(
      result.error ??
        `Weaviate API error: ${response.status}`,
    )
  }

  return result.data
},
    }),

    {
      name: "analytics-storage",
      storage,

      // ✅ Only persist lightweight metadata — never persist large data arrays
      partialize: (state): Partial<AnalyticsStore> => ({
        dataSource:          state.dataSource,
        lastCalculationHash: state.lastCalculationHash,
      }),

      onRehydrateStorage: () => (state) => {
        if (state) {
          console.log("[AnalyticsStore] Rehydrated from storage")
        }
      },
    }
  )
)
