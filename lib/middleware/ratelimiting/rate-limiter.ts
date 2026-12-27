// lib/middleware/ratelimiting/rate-limiter.ts
import { Redis } from "@upstash/redis"

interface EnhancedRateLimitConfig {
  maxRequests: number
  windowMs: number

  keyGenerator?: (
    userId: string,
    endpoint: string,
  ) => string

  skipSuccessfulReqs?: boolean

  skipIf?: (
    req: any,
  ) => boolean

  onLimitReached?: (
    userId: string,
    endpoint: string,
  ) => void
}

interface RateLimitEntry {
  count: number
  successCount: number
  resetTime: number
  firstRequest: number
}

interface RateLimitResult {
  allowed: boolean
  resetTime?: number
  remaining?: number
  used?: number
}

const MAX_ENTRIES_BEFORE_SWEEP = 1_000
const REDIS_PREFIX = "ratelimit:v1:"

let redisClient: Redis | null | undefined

function getRedisClient(): Redis | null {
  if (redisClient !== undefined) return redisClient
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim()
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
  if (!url || !token) {
    redisClient = null
    return null
  }
  redisClient = new Redis({ url, token })
  return redisClient
}

/**
 * Distributed fixed-window rate limiter backed by Upstash Redis when configured,
 * with automatic fallback to an in-memory Map for local/test runs or Redis outages.
 */
class EnhancedRateLimiter {
  private static requests = new Map<string, RateLimitEntry>()

  private static resolveKey(
    userId: string,
    endpoint: string,
    keyGenerator?: (userId: string, endpoint: string) => string,
  ): string {
    return keyGenerator ? keyGenerator(userId, endpoint) : `${userId}:${endpoint}`
  }

  /**
   * Checks whether a request can proceed within the configured window.
   */
  static async checkLimit(
    userId: string,
    endpoint: string,
    config: EnhancedRateLimitConfig,
    req?: any,
  ): Promise<RateLimitResult> {
    if (config.skipIf?.(req)) {
      return { allowed: true, remaining: Math.max(0, config.maxRequests), used: 0 }
    }

    if (!Number.isFinite(config.maxRequests) || config.maxRequests <= 0) {
      config.onLimitReached?.(userId, endpoint)
      return { allowed: false, resetTime: Date.now() + Math.max(1_000, config.windowMs), remaining: 0, used: 0 }
    }

    const key = this.resolveKey(userId, endpoint, config.keyGenerator)
    const redis = getRedisClient()

    if (redis) {
      try {
        return await this.checkRedisLimit(redis, key, userId, endpoint, config)
      } catch (err) {
        console.warn(
          "[RateLimiter] Upstash Redis unavailable; falling back to in-memory limiter:",
          err instanceof Error ? err.message : "unknown error",
        )
      }
    }

    return this.checkMemoryLimit(key, userId, endpoint, config)
  }

  private static async checkRedisLimit(
    redis: Redis,
    key: string,
    userId: string,
    endpoint: string,
    config: EnhancedRateLimitConfig,
  ): Promise<RateLimitResult> {
    const windowMs = Math.max(1_000, Math.round(config.windowMs))
    const counterKey = `${REDIS_PREFIX}${key}`
    const successKey = `${counterKey}:ok`

    const count = await redis.incr(counterKey)
    let ttlMs: number

    if (count === 1) {
      await redis.pexpire(counterKey, windowMs)
      ttlMs = windowMs
    } else {
      ttlMs = await redis.pttl(counterKey)
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        await redis.pexpire(counterKey, windowMs)
        ttlMs = windowMs
      }
    }

    const resetTime = Date.now() + ttlMs
    let effectiveCount = count

    if (config.skipSuccessfulReqs) {
      const successCount = Number(await redis.get<number>(successKey)) || 0
      effectiveCount = Math.max(0, count - successCount)
    }

    if (effectiveCount > config.maxRequests) {
      config.onLimitReached?.(userId, endpoint)
      return {
        allowed: false,
        resetTime,
        remaining: 0,
        used: effectiveCount,
      }
    }

    return {
      allowed: true,
      resetTime,
      remaining: Math.max(0, config.maxRequests - effectiveCount),
      used: effectiveCount,
    }
  }

  private static checkMemoryLimit(
    key: string,
    userId: string,
    endpoint: string,
    config: EnhancedRateLimitConfig,
  ): RateLimitResult {
    const now = Date.now()

    if (this.requests.size >= MAX_ENTRIES_BEFORE_SWEEP) {
      this.cleanup()
    }

    const current = this.requests.get(key)

    if (!current || now > current.resetTime) {
      const newEntry: RateLimitEntry = {
        count: 1,
        successCount: 0,
        resetTime: now + config.windowMs,
        firstRequest: now,
      }
      this.requests.set(key, newEntry)
      return {
        allowed: true,
        resetTime: newEntry.resetTime,
        remaining: config.maxRequests - 1,
        used: 1,
      }
    }

    const effectiveCount = config.skipSuccessfulReqs
      ? Math.max(0, current.count - current.successCount)
      : current.count

    if (effectiveCount >= config.maxRequests) {
      config.onLimitReached?.(userId, endpoint)
      return {
        allowed: false,
        resetTime: current.resetTime,
        remaining: 0,
        used: effectiveCount,
      }
    }

    current.count++
    const updatedUsed = config.skipSuccessfulReqs
      ? Math.max(0, current.count - current.successCount)
      : current.count

    return {
      allowed: true,
      resetTime: current.resetTime,
      remaining: Math.max(0, config.maxRequests - updatedUsed),
      used: updatedUsed,
    }
  }

  /**
   * Records a successful operation for the resolved rate-limit key.
   * Only writes to Redis when skipSuccessfulReqs is enabled (saves extra RTT otherwise).
   */
  static recordSuccess(
    userId: string,
    endpoint: string,
    keyGenerator?: (userId: string, endpoint: string) => string,
    config?: Pick<EnhancedRateLimitConfig, "skipSuccessfulReqs" | "windowMs">,
  ) {
    const key = this.resolveKey(userId, endpoint, keyGenerator)
    const current = this.requests.get(key)
    if (current) {
      current.successCount++
    }

    if (config?.skipSuccessfulReqs) {
      const redis = getRedisClient()
      if (redis) {
        const successKey = `${REDIS_PREFIX}${key}:ok`
        const windowMs = Math.max(1_000, Math.round(config.windowMs ?? 60_000))
        void redis
          .incr(successKey)
          .then(val => (val === 1 ? redis.pexpire(successKey, windowMs) : undefined))
          .catch(() => {
            // Non-critical accounting failure
          })
      }
    }
  }

  /**
   * Returns the current in-memory rate-limit state for a user and endpoint.
   */
  static getStatus(
    userId: string,
    endpoint: string,
    keyGenerator?: (userId: string, endpoint: string) => string,
  ) {
    const key = this.resolveKey(userId, endpoint, keyGenerator)
    const current = this.requests.get(key)
    if (!current) return null

    return {
      requests: current.count,
      successful: current.successCount,
      remainingMs: Math.max(0, current.resetTime - Date.now()),
      resetAt: new Date(current.resetTime),
    }
  }

  /**
   * Removes expired rate-limit entries from the in-memory store.
   */
  static cleanup() {
    const now = Date.now()
    for (const [key, value] of this.requests.entries()) {
      if (now > value.resetTime) {
        this.requests.delete(key)
      }
    }
  }
}

export {
  EnhancedRateLimiter as RateLimiter,
  type EnhancedRateLimitConfig as RateLimitConfig,
}
