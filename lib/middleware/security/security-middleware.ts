// app/lib/middleware/security-middleware.ts
import { NextRequest, NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/middleware/authentication/auth"
import { RateLimiter, RateLimitConfig } from "@/lib/middleware/ratelimiting/rate-limiter"
import { SecurityContext } from "@/types/type"

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

function applySecurityHeaders(response: NextResponse): NextResponse {
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("X-Frame-Options", "DENY")
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
  return response
}

function getAllowedOrigins(requestOrigin: string): Set<string> {
  const allowed = new Set<string>([requestOrigin])
  for (const raw of [process.env.NEXT_PUBLIC_APP_URL, process.env.APP_URL]) {
    if (!raw) continue
    try {
      allowed.add(new URL(raw).origin)
    } catch {
      // Ignore invalid configured URL
    }
  }
  return allowed
}

function isOriginAllowed(request: NextRequest, requireHeader: boolean): boolean {
  const allowed = getAllowedOrigins(request.nextUrl.origin)
  const origin = request.headers.get("origin")
  if (origin) return allowed.has(origin)

  const referer = request.headers.get("referer")
  if (referer) {
    try {
      return allowed.has(new URL(referer).origin)
    } catch {
      return false
    }
  }

  return !requireHeader
}

//  ADD: Missing createSecurityContext function
async function createSecurityContext(request: NextRequest): Promise<SecurityContext | null> {
  const user = await getCurrentUser()
  if (!user) return null

  return {
    user,
    // Use JWT from X-Session-ID header or appwrite_jwt cookie
    sessionId: request.headers.get('X-Session-ID') || 
               request.cookies.get('appwrite_jwt')?.value || 
               'anonymous',
    ip: request.headers.get('x-forwarded-for') || 
        request.headers.get('x-real-ip') || 
        'unknown',
    userAgent: request.headers.get('user-agent') || 'unknown',
    endpoint: request.nextUrl.pathname,
    method: request.method.toUpperCase()
  }
}

export function withEnhancedSecurity(
  handler: (req: NextRequest, context: SecurityContext, ...args: any[]) => Promise<NextResponse>,
  options: {
    rateLimit?: RateLimitConfig
    /**
     * Enforces Origin/Referer same-origin validation on state-changing requests.
     * Defaults to checking Origin/Referer whenever present; set to `true` to
     * require one of those headers, or `false` to explicitly opt out.
     */
    requireCSRF?: boolean
    allowedMethods?: string[]
    logAttempts?: boolean
  } = {}
) {
  return async (request: NextRequest, ...args: any[]) => {
    const startTime = Date.now()
    
    try {
      const method = request.method.toUpperCase()

      // Method validation (before auth so disallowed methods fail fast)
      if (options.allowedMethods && !options.allowedMethods.includes(method)) {
        return applySecurityHeaders(
          NextResponse.json(
            { error: `Method ${method} not allowed` },
            { status: 405 }
          )
        )
      }

      // CSRF Origin/Referer validation for state-changing methods
      if (STATE_CHANGING_METHODS.has(method) && options.requireCSRF !== false) {
        if (!isOriginAllowed(request, options.requireCSRF === true)) {
          if (options.logAttempts) {
            console.warn(`[Security] Rejected cross-origin ${method} on ${request.nextUrl.pathname}`)
          }
          return applySecurityHeaders(
            NextResponse.json(
              { error: "Cross-origin request rejected" },
              { status: 403 }
            )
          )
        }
      }

      // Create security context
      const context = await createSecurityContext(request)
      if (!context) {
        return applySecurityHeaders(
          NextResponse.json({ error: "Authentication required" }, { status: 401 })
        )
      }

      // Rate limiting
      if (options.rateLimit) {
        const rateLimitResult = await RateLimiter.checkLimit(
          context.user.$id, 
          context.endpoint, 
          options.rateLimit,
          request,
        )

        if (!rateLimitResult.allowed) {
          const retryAfter = rateLimitResult.resetTime ? 
            Math.ceil((rateLimitResult.resetTime - Date.now()) / 1000) : 60
          
          if (options.logAttempts) {
            console.warn(`[Security] Rate limit exceeded for user ${context.user.$id} on ${context.endpoint}`)
          }

          return applySecurityHeaders(
            NextResponse.json(
              { 
                error: "Too many requests. Please slow down.",
                retryAfter,
                remaining: 0
              },
              { 
                status: 429,
                headers: { 
                  "Retry-After": retryAfter.toString(),
                  "X-RateLimit-Remaining": "0",
                  "X-RateLimit-Used": rateLimitResult.used?.toString() || "unknown"
                }
              }
            )
          )
        }
      }

      // Execute handler with context
      const response = await handler(request, context, ...args)
      
      // Record successful operation for rate limiting
      if (response.status < 400 && options.rateLimit) {
        RateLimiter.recordSuccess(context.user.$id, context.endpoint, options.rateLimit.keyGenerator)
      }

      applySecurityHeaders(response)
      
      // Log successful operations
      if (options.logAttempts && response.status < 400) {
        const duration = Date.now() - startTime
        console.log(`[Security] ${context.method} ${context.endpoint} by ${context.user.$id} - ${response.status} (${duration}ms)`)
      }

      return response

    } catch (error) {
      if (options.logAttempts) {
        console.error(`[Security] Error in ${request.nextUrl.pathname}:`, error)
      }
      
      return applySecurityHeaders(
        NextResponse.json(
          { 
            error: "An unexpected error occurred",
            ...(process.env.NODE_ENV === 'development' && { 
              details: error instanceof Error ? error.message : 'Unknown error'
            })
          },
          { status: 500 }
        )
      )
    }
  }
}
