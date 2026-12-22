import { type NextRequest, NextResponse } from "next/server"
import { Query } from "node-appwrite"
import { databases, DATABASE_ID, COLLECTIONS } from "@/app/server/appwrite/appwrite-server"
import { withEnhancedSecurity } from "@/lib/middleware/security/security-middleware"
import type { SecurityContext } from "@/types/type"

async function testConnectionHandler(request: NextRequest, context: SecurityContext) {
  try {
    let body: Record<string, unknown> = {}
    try {
      const parsed = await request.json()
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
    } catch {
      return NextResponse.json({ message: "Invalid JSON body" }, { status: 400 })
    }

    let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : ""

    if (!apiKey) {
      const res = await databases.listDocuments(
        DATABASE_ID,
        COLLECTIONS.SETTINGS,
        [Query.equal("userId", context.user.$id), Query.limit(1)]
      )
      apiKey = typeof res.documents[0]?.apiKey === "string" ? res.documents[0].apiKey.trim() : ""
    }

    if (!apiKey) {
      return NextResponse.json(
        { message: "API key is required" },
        { status: 400 }
      )
    }

    const response = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: "test",
        numResults: 1,
      }),
      signal: AbortSignal.timeout(15_000),
    })

    if (response.ok) {
      const data = await response.json()
      return NextResponse.json({
        success: true,
        message: "API key is valid",
        resultsCount: data.results?.length || 0,
      })
    }

    const errorData = await response.json().catch(() => ({}))
    return NextResponse.json(
      {
        success: false,
        message: "Invalid API key or API error",
        error: typeof errorData.message === "string" ? errorData.message : "Unknown error",
      },
      { status: 400 }
    )
  } catch (error: unknown) {
    console.error("[TestConnection] Failed:", error instanceof Error ? error.message : "Unknown error")
    return NextResponse.json({ success: false, message: "Connection test failed" }, { status: 500 })
  }
}

export const POST = withEnhancedSecurity(testConnectionHandler, {
  rateLimit: { windowMs: 60_000, maxRequests: 10 },
  allowedMethods: ["POST"],
  logAttempts: false,
})