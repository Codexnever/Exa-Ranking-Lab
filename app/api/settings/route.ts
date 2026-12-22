import { type NextRequest, NextResponse } from "next/server"
import { ID, Query } from "node-appwrite"
import { databases, DATABASE_ID, COLLECTIONS } from "@/app/server/appwrite/appwrite-server"
import { withEnhancedSecurity } from "@/lib/middleware/security/security-middleware"
import { invalidateUserApiKey } from "@/lib/cache/runtime-caches"
import type { SecurityContext } from "@/types/type"

const VALID_API_STATUSES = new Set(["connected", "disconnected", "unknown"])
const MAX_API_KEY_LENGTH = 512
const MAX_LAST_TESTED_LENGTH = 100

function getKeyLast4(apiKey: unknown): string | null {
  if (typeof apiKey !== "string") return null
  const trimmed = apiKey.trim()
  if (!trimmed) return null
  return trimmed.length <= 4 ? trimmed : trimmed.slice(-4)
}

// GET: Get current user's settings without exposing the plaintext API key
async function getSettingsHandler(_request: NextRequest, context: SecurityContext) {
  try {
    const res = await databases.listDocuments(
      DATABASE_ID,
      COLLECTIONS.SETTINGS,
      [Query.equal("userId", context.user.$id), Query.limit(1)]
    )
    const doc = res.documents[0]
    if (!doc) {
      return NextResponse.json({
        apiKey: "",
        hasApiKey: false,
        apiKeyLast4: null,
        apiStatus: "unknown",
        lastTested: null,
      })
    }
    const hasApiKey = typeof doc.apiKey === "string" && doc.apiKey.trim().length > 0
    return NextResponse.json({
      apiKey: "",
      hasApiKey,
      apiKeyLast4: getKeyLast4(doc.apiKey),
      apiStatus: typeof doc.apiStatus === "string" && VALID_API_STATUSES.has(doc.apiStatus)
        ? doc.apiStatus
        : "unknown",
      lastTested: typeof doc.lastTested === "string" ? doc.lastTested : null,
    })
  } catch (error) {
    console.error("[Settings API] Failed to fetch settings:", error instanceof Error ? error.message : "Unknown error")
    return NextResponse.json({ error: "Failed to fetch settings" }, { status: 500 })
  }
}

// POST: Update current user's settings (API key, status, lastTested)
async function postSettingsHandler(request: NextRequest, context: SecurityContext) {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 })
  }

  const b = body as Record<string, unknown>

  if (b.apiKey !== undefined && (typeof b.apiKey !== "string" || b.apiKey.length > MAX_API_KEY_LENGTH)) {
    return NextResponse.json({ error: "Invalid apiKey value" }, { status: 400 })
  }
  if (b.apiStatus !== undefined && (typeof b.apiStatus !== "string" || !VALID_API_STATUSES.has(b.apiStatus))) {
    return NextResponse.json({ error: "Invalid apiStatus value" }, { status: 400 })
  }
  if (
    b.lastTested !== undefined &&
    b.lastTested !== null &&
    (typeof b.lastTested !== "string" || b.lastTested.length > MAX_LAST_TESTED_LENGTH)
  ) {
    return NextResponse.json({ error: "Invalid lastTested value" }, { status: 400 })
  }

  const submittedApiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : undefined

  try {
    const res = await databases.listDocuments(
      DATABASE_ID,
      COLLECTIONS.SETTINGS,
      [Query.equal("userId", context.user.$id), Query.limit(1)]
    )
    const doc = res.documents[0]

    if (doc) {
      const updates: Record<string, unknown> = {}
      if (submittedApiKey) updates.apiKey = submittedApiKey
      if (typeof b.apiStatus === "string") updates.apiStatus = b.apiStatus
      if (b.lastTested !== undefined) updates.lastTested = b.lastTested

      if (Object.keys(updates).length > 0) {
        await databases.updateDocument(
          DATABASE_ID,
          COLLECTIONS.SETTINGS,
          doc.$id,
          updates
        )
        if (submittedApiKey) invalidateUserApiKey(context.user.$id)
      }
      const nextApiKey = submittedApiKey || doc.apiKey
      return NextResponse.json({
        success: true,
        hasApiKey: typeof nextApiKey === "string" && nextApiKey.trim().length > 0,
        apiKeyLast4: getKeyLast4(nextApiKey),
      })
    }

    if (!submittedApiKey) {
      return NextResponse.json({ error: "API key is required" }, { status: 400 })
    }

    await databases.createDocument(
      DATABASE_ID,
      COLLECTIONS.SETTINGS,
      ID.unique(),
      {
        userId: context.user.$id,
        apiKey: submittedApiKey,
        apiStatus: typeof b.apiStatus === "string" ? b.apiStatus : "unknown",
        lastTested: b.lastTested ?? null,
      }
    )
    invalidateUserApiKey(context.user.$id)
    return NextResponse.json({
      success: true,
      hasApiKey: true,
      apiKeyLast4: getKeyLast4(submittedApiKey),
    })
  } catch (error) {
    console.error("[Settings API] Failed to update settings:", error instanceof Error ? error.message : "Unknown error")
    return NextResponse.json({ error: "Failed to update settings" }, { status: 500 })
  }
}

export const GET = withEnhancedSecurity(getSettingsHandler, {
  rateLimit: { windowMs: 60_000, maxRequests: 30 },
  allowedMethods: ["GET"],
  logAttempts: false,
})

export const POST = withEnhancedSecurity(postSettingsHandler, {
  rateLimit: { windowMs: 60_000, maxRequests: 15 },
  allowedMethods: ["POST"],
  logAttempts: false,
})
