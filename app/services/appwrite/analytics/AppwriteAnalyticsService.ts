// app/services/AppwriteAnalyticsService.ts

import { AnalyticsService } from "../../../logic/analytics-service"

import type {
  AnalyticsData,
  QueryConfig,
  RankingSnapshot,
  EnhancedAnalyticsData,
} from "@/types/type"

export class AppwriteAnalyticsService extends AnalyticsService {
  constructor(isLocal = false) {
    super(isLocal)
  }

  async getAnalytics(
    userId?: string,
    timeRangeMs?: number,
    queries: QueryConfig[] = [],
  ): Promise<EnhancedAnalyticsData> {
    return super.getAnalytics(
      userId,
      timeRangeMs,
      queries,
    )
  }

  calculateAnalyticsFromSnapshots(
    snapshots: RankingSnapshot[],
    queries: QueryConfig[] = [],
    timeRangeMs?: number,
  ): AnalyticsData {
    return super.calculateAnalyticsFromSnapshots(
      snapshots,
      queries,
      timeRangeMs,
    )
  }
}