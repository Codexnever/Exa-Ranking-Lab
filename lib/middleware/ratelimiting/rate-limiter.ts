// app/services/rate-limiter.ts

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

/**
 * In-memory fixed-window rate limiter.
 *
 * Entries are scoped by user and endpoint unless a custom key generator is
 * provided. Note: state is process-local and does not share across serverless
 * instances; use Redis/Upstash for strict global limits.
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

    const now = Date.now()

    if (this.requests.size >= MAX_ENTRIES_BEFORE_SWEEP) {
      this.cleanup()
    }

    const key = this.resolveKey(userId, endpoint, config.keyGenerator)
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
   */
  static recordSuccess(
    userId: string,
    endpoint: string,
    keyGenerator?: (userId: string, endpoint: string) => string,
  ) {
    const key = this.resolveKey(userId, endpoint, keyGenerator)
    const current = this.requests.get(key)
    if (current) {
      current.successCount++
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