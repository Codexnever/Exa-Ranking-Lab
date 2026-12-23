// hooks/use-realtimeSnapshots.ts
"use client"

import { useEffect } from "react";
import { client } from "@/app/server/appwrite/appwrite";
import { useSnapshotsStore } from "@/app/store";
import { useAuth } from "@/lib/middleware/authentication/auth-context";
import { useConnectionHealth } from "@/monitoring/healthcheck/ConnectionHealthProvider";
import { DATABASE_ID, COLLECTIONS } from "@/app/server/appwrite/appwrite";
import type { RankingSnapshot } from "@/types/type";

export function useRealTimeSnapshots() {
  const { userId } = useAuth();
  const { recordActivity, recordError, recordReconnectAttempt } = useConnectionHealth();
  const fetchSnapshotsComplete = useSnapshotsStore((state) => state.fetchSnapshotsComplete);

  useEffect(() => {
    if (!userId) return;

    let unsubscribe: (() => void) | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let reconnectAttempts = 0;
    let active = true;
    const refreshTimers = new Set<ReturnType<typeof setTimeout>>();

    const setupSubscription = async () => {
      try {
        
        unsubscribe = client.subscribe(
          `databases.${DATABASE_ID}.collections.${COLLECTIONS.SNAPSHOTS}.documents`,
          async (payload) => {
            if (!active) return;
            const startTime = Date.now();
            
            try {

              const document = payload.payload as RankingSnapshot;
              if (!document?.userId || document.userId !== userId) {
                return;
              }

              if (payload.events?.includes('database.documents.create') || 
                  payload.events?.includes('database.documents.update')) {
                
                
                // ✅ Refresh both paginated and complete datasets
                const timer = setTimeout(async () => {
                  refreshTimers.delete(timer);
                  if (!active) return;
                  try {
                    const { pagination } = useSnapshotsStore.getState();
                    await fetchSnapshotsComplete(
                      pagination.currentPage, 
                      pagination.itemsPerPage, 
                      userId
                    );
                  } catch (error) {
                    console.error("[Real-Time] Failed to refresh snapshots:", error);
                  }
                }, 500); // 500ms delay to ensure database consistency
                refreshTimers.add(timer);
                
                // ✅ Record successful activity with response time
                const responseTime = Date.now() - startTime;
                recordActivity('snapshots-update', responseTime);
                
                // Reset reconnect attempts on success
                reconnectAttempts = 0;
              }
            } catch (error) {
              console.error("[Real-Time] Error processing snapshot event:", error);
              recordError(error instanceof Error ? error.message : 'Snapshot processing failed');
            }
          }
        );
        
        // ✅ Record successful subscription setup
        recordActivity('snapshots-subscription');
        reconnectAttempts = 0;
        
      } catch (error) {
        console.error("[Real-Time] Snapshot subscription setup failed:", error);
        recordError(error instanceof Error ? error.message : 'Snapshots subscription failed');
        recordReconnectAttempt();
        reconnectAttempts++;
        
        // Exponential backoff for reconnection
        const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000); // Max 30 seconds
        reconnectTimer = setTimeout(() => {
          if (userId) {
            setupSubscription();
          }
        }, delay);
      }
    };

    setupSubscription();

    return () => {
      active = false;
      refreshTimers.forEach(clearTimeout);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
      
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch (error) {
          console.error("[Real-Time] Snapshots cleanup error:", error);
        }
      }
    };
  }, [userId, fetchSnapshotsComplete, recordActivity, recordError, recordReconnectAttempt]);
}
