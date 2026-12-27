import { createHash } from "crypto"

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

const MAX_CACHE_ENTRIES = 500
const DEFAULT_USER_CACHE_TTL_MS = 45_000
const DEFAULT_API_KEY_CACHE_TTL_MS = 300_000
const DEFAULT_DRIFT_CACHE_TTL_MS = 300_000
const DEFAULT_SNAPSHOTS_CACHE_TTL_MS = 300_000
const DEFAULT_WEAVIATE_ANALYTICS_CACHE_TTL_MS = 300_000

const verifiedUserCache = new Map<string, CacheEntry<unknown>>()
const userApiKeyCache = new Map<string, CacheEntry<string>>()
const driftResponseCache = new Map<string, CacheEntry<unknown>>()
const analyticsSnapshotsCache = new Map<string, CacheEntry<unknown>>()
const weaviateAnalyticsCache = new Map<string, CacheEntry<unknown>>()

function pruneExpired<T>(store: Map<string, CacheEntry<T>>, now: number): void {
  if (store.size < MAX_CACHE_ENTRIES) return
  for (const [key, entry] of store) {
    if (now >= entry.expiresAt) store.delete(key)
  }
  while (store.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = store.keys().next().value
    if (oldestKey === undefined) break
    store.delete(oldestKey)
  }
}

function hashToken(jwt: string): string {
  return createHash("sha256").update(jwt).digest("hex")
}

function readJwtExpMs(jwt: string): number | null {
  try {
    const parts = jwt.split(".")
    if (parts.length !== 3) return null
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown
    }
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null
  } catch {
    return null
  }
}

/**
 * Retrieves an already Appwrite-verified user for this exact JWT.
 * Never populates cache without a prior successful Appwrite verification.
 */
export function getCachedVerifiedUser<T>(jwt: string): T | null {
  const key = hashToken(jwt)
  const entry = verifiedUserCache.get(key)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    verifiedUserCache.delete(key)
    return null
  }
  return entry.value as T
}

export function setCachedVerifiedUser<T>(
  jwt: string,
  user: T,
  ttlMs = DEFAULT_USER_CACHE_TTL_MS,
): void {
  const now = Date.now()
  const jwtExpMs = readJwtExpMs(jwt)
  const maxAllowedExpiry = jwtExpMs !== null ? Math.min(now + ttlMs, jwtExpMs) : now + ttlMs
  if (maxAllowedExpiry <= now) return
  pruneExpired(verifiedUserCache, now)
  verifiedUserCache.set(hashToken(jwt), { value: user, expiresAt: maxAllowedExpiry })
}

export function getCachedUserApiKey(userId: string): string | null {
  const entry = userApiKeyCache.get(userId)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    userApiKeyCache.delete(userId)
    return null
  }
  return entry.value
}

export function setCachedUserApiKey(
  userId: string,
  apiKey: string,
  ttlMs = DEFAULT_API_KEY_CACHE_TTL_MS,
): void {
  const now = Date.now()
  pruneExpired(userApiKeyCache, now)
  userApiKeyCache.set(userId, { value: apiKey, expiresAt: now + ttlMs })
}

export function invalidateUserApiKey(userId: string): void {
  userApiKeyCache.delete(userId)
}

function driftCacheKey(userId: string, scope: string): string {
  return `${userId}::${scope}`
}

export function getCachedDriftResponse<T>(userId: string, scope: string): T | null {
  const key = driftCacheKey(userId, scope)
  const entry = driftResponseCache.get(key)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    driftResponseCache.delete(key)
    return null
  }
  return entry.value as T
}

export function setCachedDriftResponse<T>(
  userId: string,
  scope: string,
  value: T,
  ttlMs = DEFAULT_DRIFT_CACHE_TTL_MS,
): void {
  const now = Date.now()
  pruneExpired(driftResponseCache, now)
  driftResponseCache.set(driftCacheKey(userId, scope), { value, expiresAt: now + ttlMs })
}

export function invalidateUserDriftCache(userId: string): void {
  const prefix = `${userId}::`
  for (const key of driftResponseCache.keys()) {
    if (key.startsWith(prefix)) driftResponseCache.delete(key)
  }
}

export function getCachedAnalyticsSnapshots<T>(userId: string, scope: string): T | null {
  const key = `${userId}::${scope}`
  const entry = analyticsSnapshotsCache.get(key)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    analyticsSnapshotsCache.delete(key)
    return null
  }
  return entry.value as T
}

export function setCachedAnalyticsSnapshots<T>(
  userId: string,
  scope: string,
  value: T,
  ttlMs = DEFAULT_SNAPSHOTS_CACHE_TTL_MS,
): void {
  const now = Date.now()
  pruneExpired(analyticsSnapshotsCache, now)
  analyticsSnapshotsCache.set(`${userId}::${scope}`, { value, expiresAt: now + ttlMs })
}

export function invalidateUserSnapshotCache(userId: string): void {
  const prefix = `${userId}::`
  for (const key of analyticsSnapshotsCache.keys()) {
    if (key.startsWith(prefix)) analyticsSnapshotsCache.delete(key)
  }
}

export function getCachedWeaviateAnalytics<T>(userId: string, scope: string): T | null {
  const key = `${userId}::${scope}`
  const entry = weaviateAnalyticsCache.get(key)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    weaviateAnalyticsCache.delete(key)
    return null
  }
  return entry.value as T
}

export function setCachedWeaviateAnalytics<T>(
  userId: string,
  scope: string,
  value: T,
  ttlMs = DEFAULT_WEAVIATE_ANALYTICS_CACHE_TTL_MS,
): void {
  const now = Date.now()
  pruneExpired(weaviateAnalyticsCache, now)
  weaviateAnalyticsCache.set(`${userId}::${scope}`, { value, expiresAt: now + ttlMs })
}

export function invalidateUserWeaviateCache(userId: string): void {
  const prefix = `${userId}::`
  for (const key of weaviateAnalyticsCache.keys()) {
    if (key.startsWith(prefix)) weaviateAnalyticsCache.delete(key)
  }
}
