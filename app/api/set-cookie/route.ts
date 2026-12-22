// app/api/set-cookie/route.ts
import { NextRequest, NextResponse } from "next/server"
import { Client, Account } from "appwrite"
import { jwtDecode } from "jwt-decode"

interface DecodedJWT {
  exp?: number
}

const MAX_COOKIE_AGE_SECONDS = 15 * 60 // Appwrite JWT lifetime (15 min)

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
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

function isSameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin")
  const referer = req.headers.get("referer")
  const allowed = getAllowedOrigins(req.nextUrl.origin)
  if (origin) return allowed.has(origin)
  if (referer) {
    try {
      return allowed.has(new URL(referer).origin)
    } catch {
      return false
    }
  }
  return true
}

function isAuthError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return [
    "jwt",
    "unauthorized",
    "missing scope",
    "invalid credentials",
    "user not found",
    "session not found",
  ].some(pattern => msg.includes(pattern))
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json(
      { error: "Cross-origin request rejected" },
      { status: 403, headers: SECURITY_HEADERS }
    )
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: SECURITY_HEADERS }
    )
  }

  const rawJwt = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).jwt
    : undefined

  const jwt = typeof rawJwt === "string" ? rawJwt.trim() : ""
  if (!jwt || jwt.length < 10) {
    return NextResponse.json(
      { error: "Invalid JWT provided" },
      { status: 400, headers: SECURITY_HEADERS }
    )
  }

  let remainingSeconds = MAX_COOKIE_AGE_SECONDS
  try {
    const decoded = jwtDecode<DecodedJWT>(jwt)
    const nowSeconds = Math.floor(Date.now() / 1000)
    if (!decoded.exp || decoded.exp <= nowSeconds) {
      return NextResponse.json(
        { error: "Invalid or expired JWT" },
        { status: 400, headers: SECURITY_HEADERS }
      )
    }
    remainingSeconds = Math.min(MAX_COOKIE_AGE_SECONDS, decoded.exp - nowSeconds)
  } catch {
    return NextResponse.json(
      { error: "Invalid JWT format" },
      { status: 400, headers: SECURITY_HEADERS }
    )
  }

  try {
    const client = new Client()
      .setEndpoint(process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT ?? "https://cloud.appwrite.io/v1")
      .setProject(process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID ?? "")
      .setJWT(jwt)
    await new Account(client).get()
  } catch (err) {
    if (isAuthError(err)) {
      return NextResponse.json(
        { error: "Invalid or expired JWT" },
        { status: 401, headers: SECURITY_HEADERS }
      )
    }
    console.error("[set-cookie] Failed to verify JWT with Appwrite:", err instanceof Error ? err.message : "Unknown error")
    return NextResponse.json(
      { error: "Unable to verify session" },
      { status: 503, headers: SECURITY_HEADERS }
    )
  }

  const res = NextResponse.json({ success: true }, { headers: SECURITY_HEADERS })

  res.cookies.set({
    name: "appwrite_jwt",
    value: jwt,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    sameSite: "strict",
    maxAge: remainingSeconds,
  })

  return res
}
