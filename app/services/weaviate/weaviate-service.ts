// app/services/weaviate-service.ts
//
// Uses Google Gemini Embedding 2 (gemini-embedding-2-preview) for vectors.
// Requires: GEMINI_API_KEY, WEAVIATE_URL, WEAVIATE_API_KEY env vars.
//
//     UNIFIED SCHEMA: this Weaviate instance has a 1-collection limit
//     (USAGE_LIMIT_EXCEEDED on 2nd class creation). All record types
//     (search results, query intents, drift patterns) live in a SINGLE
//     collection "ExaRankingData" distinguished by a `recordType` property.
//
//     If you previously ran the old 3-class version and it partially
//     created "SearchResult" / "QueryIntent" / "DriftPattern" classes,
//     DELETE THOSE from the Weaviate console — they occupy your only
//     collection slot and will block creation of "ExaRankingData".

import weaviate, { WeaviateClient, ApiKey } from "weaviate-ts-client"
import type {
  FilterValue,
  Filters as WeaviateV3Filters,
  WeaviateClient as WeaviateV3Client,
} from "weaviate-client"
import type { RankingSnapshot, QueryConfig } from "@/types/type"
import { getDocumentIdentity } from "@/utils/canonicalize-document-url"
import {
  type EmbeddingCacheNamespace,
  createEmbeddingCacheFromEnvironment,
} from "@/app/services/embedding/embedding-cache"

// ─── Public types ─────────────────────────────────────────────────────────────

export interface SimilarQuery {
  id: string
  name: string
  query: string
  category: QueryConfig["category"]
  userId: string
  createdAt: Date
  lastRun?: Date
  similarity: number
}

export interface SearchHit {
  id: string
  url: string
  title: string
  snippet: string
  domain: string
  position: number
  score: number
  contentHash: string
  timestamp: Date
  similarity: number
  semanticDistance: number
}

type ExaCategory =
  | "company" | "research paper" | "news" | "pdf"
  | "github" | "tweet" | "personal site"
  | "linkedin profile" | "financial report"

interface WeaviateClassDefinition {
  class?: string
  vectorIndexType?: string
  vectorIndexConfig?: Record<string, unknown>
  [key: string]: unknown
}

export type WeaviateQuantization = "none" | "rq-8"

type WeaviateQuantizationStatus = "none" | "rq-8" | "hfresh"

export function getRequestedWeaviateQuantization(
  value = process.env.WEAVIATE_QUANTIZATION,
): WeaviateQuantization {
  const normalized = value?.trim().toLowerCase() || "none"

  if (normalized === "none" || normalized === "rq-8") {
    return normalized
  }

  throw new Error(
    "WEAVIATE_QUANTIZATION must be either 'none' or 'rq-8'",
  )
}

export function planNativeRqUpdate(
  existing: WeaviateClassDefinition,
  requested: WeaviateQuantization,
  serverVersion: string,
): {
  action: "none" | "update"
  classDefinition: WeaviateClassDefinition
  status: WeaviateQuantizationStatus
} {
  /*
   * If the application is not managing quantization, leave the
   * existing Weaviate configuration completely untouched.
   */
  if (requested === "none") {
    return {
      action: "none",
      classDefinition: existing,
      status: "none",
    }
  }

  const config = existing.vectorIndexConfig ?? {}
  const vectorIndexType = String(
    existing.vectorIndexType ?? "hnsw",
  ).toLowerCase()

  /*
   * HFresh is special.
   *
   * HFresh requires RQ and Weaviate fixes HFresh RQ at 1 bit.
   * Therefore:
   *
   *   vectorIndexType = "hfresh"
   *   rq.enabled       = true
   *   rq.bits          = 1
   *
   * is a valid, expected configuration.
   *
   * We must NOT try to change this to RQ-8.
   *
   * The requested application setting "rq-8" means:
   * "use RQ-8 when this service is creating/managing a compatible
   * collection."
   *
   * It does not mean:
   * "force every existing collection to become RQ-8."
   */
  if (vectorIndexType === "hfresh") {
    return {
      action: "none",
      classDefinition: existing,
      status: "hfresh",
    }
  }

  const rq = config.rq as
    | {
      enabled?: boolean
      bits?: number
    }
    | undefined

  /*
   * Existing configurable RQ.
   */
  if (rq?.enabled) {
    if ((rq.bits ?? 8) !== 8) {
      throw new Error(
        `Existing Weaviate RQ uses a conflicting bit width (${rq.bits}); ` +
        "it will not be overwritten",
      )
    }

    return {
      action: "none",
      classDefinition: existing,
      status: "rq-8",
    }
  }

  const [major, minor] = serverVersion
    .split(".")
    .map(Number)

  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    major < 1 ||
    (major === 1 && minor < 32)
  ) {
    throw new Error(
      `WEAVIATE_QUANTIZATION=rq-8 requires Weaviate 1.32+; detected ${serverVersion}`,
    )
  }

  /*
   * In-place native RQ-8 enablement is only supported for HNSW.
   */
  if (vectorIndexType !== "hnsw") {
    throw new Error(
      `WEAVIATE_QUANTIZATION=rq-8 in-place enablement is limited to HNSW collections; ` +
      `existing index type is "${vectorIndexType}"`,
    )
  }

  /*
   * Never replace another existing quantizer in place.
   */
  for (const name of ["bq", "pq", "sq"] as const) {
    const quantizer = config[name] as
      | { enabled?: boolean }
      | undefined

    if (quantizer?.enabled) {
      throw new Error(
        `Existing Weaviate ${name.toUpperCase()} quantization will not be overwritten`,
      )
    }
  }

  return {
    action: "update",
    status: "rq-8",
    classDefinition: {
      ...existing,
      vectorIndexConfig: {
        ...config,
        rq: {
          enabled: true,
          bits: 8,
          rescoreLimit: 20,
        },
      },
    },
  }
}

export interface SemanticSearchScope {
  sourceQueryId: string
  snapshotIds: string[]
}

interface SearchWhereOperand {
  path?: string[]
  operator: "Equal" | "Or"
  valueText?: string
  operands?: SearchWhereOperand[]
}

const SEARCH_CANDIDATE_MULTIPLIER = 10
const MIN_SEARCH_CANDIDATES = 40
const MAX_SEARCH_CANDIDATES = 1000

export function buildSearchResultWhere(
  userId: string,
  category?: ExaCategory,
  scope?: SemanticSearchScope,
) {
  if (
    scope &&
    (!scope.sourceQueryId.trim() ||
      !scope.snapshotIds.length ||
      scope.snapshotIds.some(snapshotId => !snapshotId.trim()))
  ) {
    throw new TypeError("Semantic search scope requires a source query and snapshot IDs")
  }
  const operands: SearchWhereOperand[] = [
    { path: ["recordType"], operator: "Equal", valueText: "search_result" },
    { path: ["userId"], operator: "Equal", valueText: userId },
  ]
  if (category) operands.push({ path: ["category"], operator: "Equal", valueText: category })
  if (scope) {
    operands.push({ path: ["queryId"], operator: "Equal", valueText: scope.sourceQueryId })
    operands.push(scope.snapshotIds.length === 1
      ? { path: ["snapshotId"], operator: "Equal", valueText: scope.snapshotIds[0] }
      : {
        operator: "Or",
        operands: scope.snapshotIds.map(snapshotId => ({
          path: ["snapshotId"],
          operator: "Equal",
          valueText: snapshotId,
        })),
      })
  }
  return { operator: "And" as const, operands }
}

export function takeUniqueCanonicalSearchHits<T extends { url: string }>(
  ranked: T[],
  limit: number,
): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const hit of ranked) {
    let key: string
    try {
      key = getDocumentIdentity(hit.url).documentKey
    } catch {
      key = `raw:${hit.url.trim()}`
    }
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(hit)
    if (unique.length === limit) break
  }
  return unique
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function isFiniteVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "number" && Number.isFinite(item))
}

export function cosineSimilarity(a: number[], b: number[]): number | null {
  if (!isFiniteVector(a) || !isFiniteVector(b) || a.length !== b.length) return null
  let dot = 0, normA = 0, normB = 0
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index]
    normA += a[index] ** 2
    normB += b[index] ** 2
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB)
  return denominator ? Math.max(-1, Math.min(1, dot / denominator)) : null
}

interface VectorAnomalyRow {
  queryId?: string
  url?: string
  title?: string
  position?: number
  timestamp?: string
  _additional?: { vector?: unknown }
}

export interface ContentAnomaly {
  type: "content_anomaly"
  queryId: string
  url?: string
  title?: string
  description: string
  position?: number
  timestamp?: string
  anomalyScore: number
  avgSimilarity: number
  expectedSimilarity: number
  detectionMethod: "full-vector cosine centroid"
}

export function calculateFullVectorAnomalies(rows: VectorAnomalyRow[]): ContentAnomaly[] {
  const groups = new Map<string, Array<{ row: VectorAnomalyRow; vector: number[] }>>()
  for (const row of rows) {
    const vector = row?._additional?.vector
    if (!row?.queryId || !isFiniteVector(vector)) continue
    const existing = groups.get(row.queryId) ?? []
    if (existing.length && existing[0].vector.length !== vector.length) continue
    existing.push({ row, vector })
    groups.set(row.queryId, existing)
  }
  const anomalies: ContentAnomaly[] = []
  for (const [queryId, items] of groups) {
    if (items.length < 3) continue
    const dimensions = items[0].vector.length
    const centroid = new Array<number>(dimensions).fill(0)
    for (const { vector } of items) for (let index = 0; index < dimensions; index++) centroid[index] += vector[index]
    for (let index = 0; index < dimensions; index++) centroid[index] /= items.length
    const similarities = items.map(item => cosineSimilarity(item.vector, centroid)).filter((value): value is number => value !== null)
    if (similarities.length !== items.length) continue
    const mean = similarities.reduce((sum, value) => sum + value, 0) / similarities.length
    const deviation = Math.sqrt(similarities.reduce((sum, value) => sum + (value - mean) ** 2, 0) / similarities.length)
    items.forEach(({ row }, index) => {
      if (similarities[index] >= mean - 2 * deviation) return
      const dropPct = Math.round((mean - similarities[index]) * 100)
      anomalies.push({
        type: "content_anomaly",
        queryId,
        url: row.url,
        title: row.title,
        position: row.position,
        timestamp: row.timestamp,
        anomalyScore: deviation > 0 ? (mean - similarities[index]) / deviation : 0,
        avgSimilarity: similarities[index],
        expectedSimilarity: mean,
        detectionMethod: "full-vector cosine centroid",
        description: `Content similarity to its query's cluster centroid is ${dropPct} points below the expected average — this result may have drifted from the rest of the ranking or been mismatched.`,
      })
    })
  }
  return anomalies.sort((a, b) => b.anomalyScore - a.anomalyScore)
}

/**
 * Extract a readable message from any error shape.
 *
 * weaviate-ts-client and fetch-based clients throw inconsistent error
 * shapes — sometimes `Error` with a useful message, sometimes a plain
 * object `{ message, code }`, sometimes just a status code as a string.
 * This normalises all of them into one readable string so logs always
 * show WHICH service (Weaviate vs Gemini) and WHY, instead of a bare "429".
 */
function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>
    const parts: string[] = []
    if (e.message) parts.push(String(e.message))
    if (e.code) parts.push(`code=${e.code}`)
    if (e.status) parts.push(`status=${e.status}`)
    if (e.errorCode) parts.push(`errorCode=${e.errorCode}`)
    if (parts.length) return parts.join(" | ")
    try { return JSON.stringify(e) } catch { return String(e) }
  }
  return String(err)
}

export function classifyWeaviateFailure(err: unknown): "cancelled" | "timeout" | "transport_terminated" | "transport" {
  const record = err && typeof err === "object" ? err as Record<string, unknown> : {}
  const cause = record.cause && typeof record.cause === "object"
    ? record.cause as Record<string, unknown>
    : {}
  const name = String(record.name ?? "")
  const code = String(record.code ?? cause.code ?? "")
  const message = formatError(err).toLowerCase()
  if (name === "AbortError" || code === "ABORT_ERR") return "cancelled"
  if (/timeout|timed out/.test(message) || /TIMEOUT/i.test(code)) return "timeout"
  if (message.includes("terminated") || code === "UND_ERR_SOCKET") return "transport_terminated"
  return "transport"
}

// ─── Gemini Embedding 2 ────────────────────────────────────────────────────────
//
// Model: gemini-embedding-2-preview (GA April 2026)
//   - 8192 token input limit (~32000 chars; we cap at 16000 for safety)
//   - Flexible output dimensions 128–3072; we use 768
//   - taskType: SEMANTIC_SIMILARITY — chosen for symmetry, since BQ/PQ
//     Hamming/ADC distances assume query and document vectors live in
//     the same metric space. RETRIEVAL_DOCUMENT/RETRIEVAL_QUERY produce
//     asymmetric embeddings that could improve search relevance but would
//     require re-embedding all stored vectors if adopted later.

const GEMINI_MODEL = "gemini-embedding-2-preview"
const GEMINI_BASE = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`
const GEMINI_DIM = 768
const GEMINI_MAX_CHARS = 16_000
const GEMINI_BATCH_LIMIT = 100
const GEMINI_CACHE_NAMESPACE: EmbeddingCacheNamespace = {
  provider: "gemini",
  model: GEMINI_MODEL,
  task: "semantic-similarity",
  dimensions: GEMINI_DIM,
  preparationVersion: "weaviate-semantic-similarity-v1",
}

function getGeminiApiKey(): string {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new Error("[WeaviateService] GEMINI_API_KEY not set")
  return key
}

async function fetchGeminiEmbedding(text: string): Promise<number[]> {
  const key = getGeminiApiKey()
  const res = await fetch(`${GEMINI_BASE}:embedContent?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: `models/${GEMINI_MODEL}`,
      content: { parts: [{ text: text.slice(0, GEMINI_MAX_CHARS) }] },
      taskType: "SEMANTIC_SIMILARITY",
      outputDimensionality: GEMINI_DIM,
    }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(`[Gemini] embedContent failed (${res.status}): ${err?.error?.message ?? res.statusText}`)
  }
  const data = await res.json()
  const values = data?.embedding?.values as number[] | undefined
  if (!values?.length) throw new Error("[Gemini] empty embedding returned")
  return values
}

async function fetchGeminiBatchEmbeddings(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return []
  if (texts.length === 1) return [await fetchGeminiEmbedding(texts[0])]

  const key = getGeminiApiKey()
  const results: number[][] = []

  for (let i = 0; i < texts.length; i += GEMINI_BATCH_LIMIT) {
    const chunk = texts.slice(i, i + GEMINI_BATCH_LIMIT)
    const res = await fetch(`${GEMINI_BASE}:batchEmbedContents?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: chunk.map(text => ({
          model: `models/${GEMINI_MODEL}`,
          content: { parts: [{ text: text.slice(0, GEMINI_MAX_CHARS) }] },
          taskType: "SEMANTIC_SIMILARITY",
          outputDimensionality: GEMINI_DIM,
        })),
      }),
    })

    if (!res.ok) {
      console.warn(`[Gemini] batchEmbedContents failed (${res.status}), falling back to sequential`)
      results.push(...await Promise.all(chunk.map(fetchGeminiEmbedding)))
      continue
    }

    const data = await res.json()
    const embeddings = data?.embeddings as Array<{ values: number[] }> | undefined
    if (!embeddings?.length) throw new Error("[Gemini] batchEmbedContents returned empty response")
    results.push(...embeddings.map(e => e.values))
  }

  return results
}

// ─── Token-aware chunker ──────────────────────────────────────────────────────

class TokenAwareChunker {
  constructor(
    private maxTokens = 380,
    private overlapTokens = 40,
    private minChunkTokens = 120
  ) { }

  async chunk(text: string): Promise<string[]> {
    if (!text?.trim()) return []

    const blocks = text
      .split(/\n{2,}/g)
      .flatMap(blk => blk.split(/(?=^#{1,6}\s)|(?=^\S.*:\s*$)/gm))
      .map(x => x.trim())
      .filter(Boolean)

    const chunks: string[] = []
    let buf: string[] = []
    let bufTokens = 0

    const pushBuf = (force = false) => {
      if (!buf.length) return
      if (force || bufTokens >= this.minChunkTokens) {
        chunks.push(buf.join("\n"))
        if (this.overlapTokens > 0) {
          const back = this.takeLastTokens(buf.join("\n"), this.overlapTokens)
          buf = back ? [back] : []
          bufTokens = this.estimateTokens(back)
        } else {
          buf = []; bufTokens = 0
        }
      }
    }

    for (const block of blocks) {
      const tok = this.estimateTokens(block)
      if (tok > this.maxTokens) {
        const sentences = block
          .replace(/([.!?])\s+(?=[A-Z(])/g, "$1|S|")
          .split("|S|").map(s => s.trim()).filter(Boolean)
        let cur: string[] = [], curTok = 0
        for (const s of sentences) {
          const sTok = this.estimateTokens(s)
          if (curTok + sTok > this.maxTokens && cur.length) {
            const merged = cur.join(" ")
            buf.push(merged); bufTokens += this.estimateTokens(merged)
            if (bufTokens >= this.maxTokens) pushBuf(true)
            cur = []; curTok = 0
          }
          cur.push(s); curTok += sTok
        }
        if (cur.length) {
          const merged = cur.join(" ")
          buf.push(merged); bufTokens += this.estimateTokens(merged)
          if (bufTokens >= this.maxTokens) pushBuf(true)
        }
      } else {
        if (bufTokens + tok > this.maxTokens) pushBuf(true)
        buf.push(block); bufTokens += tok
      }
    }
    pushBuf(true)
    return chunks
  }

  estimateTokens(text: string): number {
    return Math.ceil(text.split(/\s+/).filter(Boolean).length * 0.75)
  }

  private takeLastTokens(text: string, t: number): string {
    const words = text.split(/\s+/).filter(Boolean)
    return words.slice(-Math.ceil(t / 0.75)).join(" ")
  }
}

// Vector-index compression and rescoring are owned by Weaviate. Legacy
// binaryCode/pqCode properties remain readable but are no longer produced.
// ─── Weaviate Service ─────────────────────────────────────────────────────────

//  Single unified collection — this instance allows only 1 collection.
//  Exported so WeaviateAnalyticsService.ts (and any other consumer) uses
//    the same collection name — single source of truth.
export const COLLECTION_NAME = "ExaRankingData"

const EXA_RANKING_PROPERTIES = [
  // ── Discriminator ──────────────────────────────────────────────────
  { name: "recordType", dataType: ["text"] },  // search_result | query_intent | drift_pattern

  // ── Common fields ───────────────────────────────────────────────────
  { name: "userId", dataType: ["text"] },
  { name: "queryId", dataType: ["text"] },
  { name: "timestamp", dataType: ["date"] },
  { name: "binaryCode", dataType: ["blob"] },
  { name: "pqCode", dataType: ["blob"] },
  { name: "quantizationMethod", dataType: ["text"] },

  // ── search_result fields ────────────────────────────────────────────
  { name: "url", dataType: ["text"] },
  { name: "title", dataType: ["text"] },
  { name: "snippet", dataType: ["text"] },
  { name: "domain", dataType: ["text"] },
  { name: "position", dataType: ["int"] },
  { name: "score", dataType: ["number"] },
  { name: "snapshotId", dataType: ["text"] },
  { name: "contentHash", dataType: ["text"] },
  { name: "category", dataType: ["text"] },

  // ── query_intent fields ─────────────────────────────────────────────
  { name: "name", dataType: ["text"] },
  { name: "query", dataType: ["text"] },
  { name: "lastRun", dataType: ["date"] },

  // ── drift_pattern fields ────────────────────────────────────────────
  { name: "previousSnapshotId", dataType: ["text"] },
  { name: "driftScore", dataType: ["number"] },
  { name: "contentChanges", dataType: ["int"] },
]

// Legacy class names from the old 3-class schema. If these exist, they
// occupy the 1-collection slot and must be deleted via the Weaviate console.
export const LEGACY_CLASS_NAMES = ["SearchResult", "QueryIntent", "DriftPattern"]

function extractDefaultVector(vectors: unknown): number[] | undefined {
  if (isFiniteVector(vectors)) return vectors
  if (vectors && typeof vectors === "object") {
    const def = (vectors as Record<string, unknown>).default
    if (isFiniteVector(def)) return def
    for (const value of Object.values(vectors as Record<string, unknown>)) {
      if (isFiniteVector(value)) return value
    }
  }
  return undefined
}

export class WeaviateService {
  private _client!: WeaviateClient
  private _v3Client: WeaviateV3Client | null = null
  private _v3Filters: typeof WeaviateV3Filters | null = null
  private _v3ClientPromise: Promise<WeaviateV3Client> | null = null
  private multiTenancyEnabled = false
  private knownTenants = new Set<string>()
  private isConnected = false
  private initPromise: Promise<void> | null = null

  //  Circuit breaker — after a failed initialize(), don't retry for a
  //    cooldown period. Without this, every query run (run/route.ts)
  //    calls initialize() again, which re-hits the same rate limit and
  //    produces a fresh 429 on every single request.
  private lastInitError: { time: number; error: unknown } | null = null
  private readonly INIT_RETRY_COOLDOWN_MS = 60_000   // 1 minute

  private readonly embeddingCache = createEmbeddingCacheFromEnvironment()

  private chunker: TokenAwareChunker
  private quantizationStatus: WeaviateQuantizationStatus = "none"

  private readonly MAX_RETRIES = 3
  private readonly RETRY_DELAY = 2000
  private readonly CONNECTION_TIMEOUT = 30_000
  private readonly BATCH_SIZE = 20

  constructor() {
    this.chunker = new TokenAwareChunker(380, 40, 120)
  }

  get client(): WeaviateClient {
    if (!this._client) throw new Error("[WeaviateService] Client not initialized. Call initialize() first.")
    return this._client
  }

  /**
   * Lazily initializes the Weaviate v3 gRPC client for read/search queries.
   * Newer Weaviate Cloud clusters (including HFresh serverless) disable the
   * legacy GraphQL API (HTTP 410), so all reads must go over gRPC instead.
   */
  private async getV3Client(): Promise<WeaviateV3Client> {
    if (this._v3Client) return this._v3Client
    if (this._v3ClientPromise) return this._v3ClientPromise

    const configuredUrl = process.env.WEAVIATE_URL?.trim() ?? ""
    const apiKey = process.env.WEAVIATE_API_KEY?.trim() ?? ""
    if (!configuredUrl) throw new Error("[WeaviateService] WEAVIATE_URL not set")
    if (!apiKey) throw new Error("[WeaviateService] WEAVIATE_API_KEY not set")
    const origin = /^https?:\/\//i.test(configuredUrl) ? configuredUrl : `https://${configuredUrl}`

    this._v3ClientPromise = import("weaviate-client")
      .then(async mod => {
        const weaviateV3 = mod.default
        const client = await weaviateV3.connectToWeaviateCloud(origin, {
          authCredentials: new weaviateV3.ApiKey(apiKey),
          skipInitChecks: true,
          timeout: {
            init: Math.ceil(this.CONNECTION_TIMEOUT / 1000),
            query: Math.ceil(this.CONNECTION_TIMEOUT / 1000),
            insert: Math.ceil(this.CONNECTION_TIMEOUT / 1000),
          },
        })
        this._v3Filters = mod.Filters
        this._v3Client = client
        return client
      })
      .catch(err => {
        this._v3ClientPromise = null
        throw err
      })

    return this._v3ClientPromise
  }

  private getFilters(): typeof WeaviateV3Filters {
    if (!this._v3Filters) {
      throw new Error("[WeaviateService] Weaviate v3 filters are not initialized")
    }
    return this._v3Filters
  }

  private async ensureTenant(tenant: string): Promise<void> {
    if (!this.multiTenancyEnabled || !tenant || this.knownTenants.has(tenant)) return
    const v3 = await this.getV3Client()
    const base = v3.collections.use(COLLECTION_NAME)
    const existing = await this.withRetry(
      () => base.tenants.getByName(tenant),
      `Check Weaviate tenant ${tenant}`
    )
    if (!existing) {
      await this.withRetry(
        () => base.tenants.create({ name: tenant }),
        `Create Weaviate tenant ${tenant}`
      )
    } else if (existing.activityStatus !== "ACTIVE") {
      await this.withRetry(
        () => base.tenants.activate(tenant),
        `Activate Weaviate tenant ${tenant}`
      )
    }
    this.knownTenants.add(tenant)
  }

  private async getCollection(tenant?: string) {
    const v3 = await this.getV3Client()
    const base = v3.collections.use(COLLECTION_NAME)
    if (this.multiTenancyEnabled) {
      if (!tenant) {
        throw new Error(`[WeaviateService] Collection "${COLLECTION_NAME}" has multi-tenancy enabled; userId/tenant is required`)
      }
      await this.ensureTenant(tenant)
      return base.withTenant(tenant)
    }
    return base
  }

  async fetchSearchResults(options: {
    userId: string
    timeRangeMs: number
    limit?: number
    offset?: number
    returnProperties?: string[]
    includeVector?: boolean
  }): Promise<Array<{ id: string; properties: Record<string, unknown>; vector?: number[] }>> {
    if (!this.isConnected) await this.initialize()
    const collection = await this.getCollection(options.userId)
    const cutoffDate = new Date(Date.now() - options.timeRangeMs)

    const Filters = this.getFilters()
    const filters = Filters.and(
      collection.filter.byProperty("recordType").equal("search_result"),
      collection.filter.byProperty("userId").equal(options.userId),
      collection.filter.byProperty("timestamp").greaterThan(cutoffDate),
    )

    const res = await this.withRetry(
      () =>
        collection.query.fetchObjects({
          filters,
          limit: options.limit ?? 300,
          ...(options.offset ? { offset: options.offset } : {}),
          ...(options.returnProperties ? { returnProperties: options.returnProperties } : {}),
          ...(options.includeVector ? { includeVector: true } : {}),
        }),
      "fetch search results (gRPC)"
    )

    return res.objects.map(obj => ({
      id: obj.uuid,
      properties: obj.properties as Record<string, unknown>,
      vector: options.includeVector ? extractDefaultVector(obj.vectors) : undefined,
    }))
  }

  // ── Initialization ─────────────────────────────────────────────────────────

  async initialize(): Promise<void> {
    if (this.isConnected) return
    if (this.initPromise) return this.initPromise

    //  Circuit breaker — if we failed recently, don't retry yet.
    //    Throws the SAME cached error so callers see a consistent message,
    //    without making another network call that will likely also 429.
    if (this.lastInitError) {
      const elapsed = Date.now() - this.lastInitError.time
      if (elapsed < this.INIT_RETRY_COOLDOWN_MS) {
        const waitSec = Math.ceil((this.INIT_RETRY_COOLDOWN_MS - elapsed) / 1000)
        throw new Error(
          `[WeaviateService] Skipping init — recent failure ${Math.round(elapsed / 1000)}s ago ` +
          `(retry in ${waitSec}s). Original error: ${formatError(this.lastInitError.error)}`
        )
      }
      // Cooldown elapsed — allow a fresh attempt
      this.lastInitError = null
    }

    this.initPromise = this._doInitialize()
    try {
      await this.initPromise
      this.lastInitError = null
    } catch (err) {
      this.lastInitError = { time: Date.now(), error: err }
      throw err
    } finally {
      this.initPromise = null
    }
  }

  private async _doInitialize(): Promise<void> {
    const url = process.env.WEAVIATE_URL ?? ""
    const key = process.env.WEAVIATE_API_KEY ?? ""

    if (!url) throw new Error("[WeaviateService] WEAVIATE_URL not set")
    if (!key) throw new Error("[WeaviateService] WEAVIATE_API_KEY not set")

    // Fail fast if Gemini key missing
    getGeminiApiKey()

    console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━")
    console.log("[WeaviateService] INITIALIZATION START")
    console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━")

    console.log("[WeaviateService] URL:", url)
    console.log(
      "[WeaviateService] Requested quantization:",
      process.env.WEAVIATE_QUANTIZATION ?? "(not set)",
    )

    // Do NOT print the API key.
    console.log(
      "[WeaviateService] API key:",
      key ? "configured" : "missing",
    )

    console.log("[WeaviateService] Initializing client...")

    this._client = weaviate.client({
      scheme: "https",
      host: url,
      apiKey: new ApiKey(key),
      headers: {
        "X-Request-Timeout": this.CONNECTION_TIMEOUT.toString(),
      },
    })

    console.log("[WeaviateService] Client initialized")
    console.log("[WeaviateService] Testing connection...")

    const meta = await this.withRetry(
      () => this._client.misc.metaGetter().do(),
      "Connection test",
    )

    const version =
      (meta as any)?.version ??
      (meta as any)?.info?.version ??
      "unknown"

    console.log("[WeaviateService] Weaviate version:", version)

    // Useful metadata, but avoid dumping the whole response if it contains
    // unnecessary/internal information.
    console.log("[WeaviateService] Server metadata:", {
      version,
      hostname: (meta as any)?.hostname ?? "unknown",
      modules: (meta as any)?.modules
        ? Object.keys((meta as any).modules)
        : [],
    })

    console.log("[WeaviateService] Running ensureSchema()...")
    await this.ensureSchema(version)

    this.isConnected = true

    console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━")
    console.log("[WeaviateService] INITIALIZATION COMPLETE")
    console.log("[WeaviateService] Final native quantization status:", {
      requested:
        process.env.WEAVIATE_QUANTIZATION ?? "(not set)",
      applied: this.quantizationStatus,
      weaviateVersion: version,
    })
    console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━")
  }

  // ── Schema (unified single collection) ─────────────────────────────────────

  private async ensureSchema(serverVersion: string): Promise<void> {
    const existing = await this.withRetry(
      () => this._client.schema.getter().do(),
      "Schema getter"
    )
    if (!existing) throw new Error("[WeaviateService] Schema getter returned null")

    const classes = (existing.classes ?? []) as WeaviateClassDefinition[]
    const names = new Set(classes.map(collection => collection.class))

    if (names.has(COLLECTION_NAME)) {
      console.log(
        `[WeaviateService] Collection "${COLLECTION_NAME}" already exists.`,
      )

      const collection = classes.find(
        candidate => candidate.class === COLLECTION_NAME,
      )

      if (!collection) {
        throw new Error(
          `[WeaviateService] Collection "${COLLECTION_NAME}" was reported as existing, ` +
          "but its class definition could not be found.",
        )
      }

      console.log(
        "[WeaviateService] Existing vector configuration:",
        JSON.stringify(
          {
            vectorIndexType: collection.vectorIndexType,
            vectorIndexConfig: collection.vectorIndexConfig,
          },
          null,
          2,
        ),
      )

      const requestedQuantization =
        getRequestedWeaviateQuantization()

      this.multiTenancyEnabled = Boolean(
        (collection.multiTenancyConfig as { enabled?: boolean } | undefined)?.enabled,
      )
      if (this.multiTenancyEnabled) {
        console.log(`[WeaviateService] Collection "${COLLECTION_NAME}" has multi-tenancy enabled (tenant = userId).`)
      }

      const plan = planNativeRqUpdate(
        collection,
        requestedQuantization,
        serverVersion,
      )

      this.quantizationStatus = plan.status

      if (plan.status === "hfresh") {
        console.log(
          "[WeaviateService] Existing collection uses HFresh. " +
          "HFresh manages its own mandatory RQ configuration; " +
          "leaving it unchanged.",
        )
      }

      if (plan.action === "update") {
        await this.withRetry(
          () => this.updateClassDefinition(plan.classDefinition),
          `Enable native RQ-8 on ${COLLECTION_NAME}`,
        )

        console.warn(
          "[WeaviateService] Enabled native RQ-8. " +
          "This quantizer cannot be disabled in place.",
        )
      }

      // Self-heal missing properties if the collection was created empty or from an older schema.
      const existingProps = new Set(
        Array.isArray(collection.properties)
          ? (collection.properties as Array<{ name?: string }>)
              .map(prop => prop.name)
              .filter((name): name is string => Boolean(name))
          : [],
      )
      const missingProps = EXA_RANKING_PROPERTIES.filter(prop => !existingProps.has(prop.name))
      if (missingProps.length > 0) {
        console.warn(
          `[WeaviateService] Collection "${COLLECTION_NAME}" is missing ${missingProps.length} property(ies): ` +
          `${missingProps.map(p => p.name).join(", ")}. Adding them now...`,
        )
        for (const prop of missingProps) {
          await this.withRetry(
            () =>
              this._client.schema
                .propertyCreator()
                .withClassName(COLLECTION_NAME)
                .withProperty(prop)
                .do(),
            `Add property ${prop.name} to ${COLLECTION_NAME}`,
          )
        }
        console.log(`[WeaviateService] Added ${missingProps.length} missing property(ies) to "${COLLECTION_NAME}".`)
      }

      return
    }

    // Warn if legacy classes are occupying the only collection slot
    const legacyPresent = LEGACY_CLASS_NAMES.filter(n => names.has(n))
    if (legacyPresent.length > 0) {
      console.warn(
        `[WeaviateService] ⚠️  Legacy class(es) found: ${legacyPresent.join(", ")}. ` +
        `This instance has a 1-collection limit. Delete these from the Weaviate ` +
        `console to free up the slot for "${COLLECTION_NAME}".`
      )
    }

    const requestedQuantization = getRequestedWeaviateQuantization()
    if (requestedQuantization === "rq-8") {
      planNativeRqUpdate({ vectorIndexType: "hnsw" }, requestedQuantization, serverVersion)
    }
    const baseClass = {
      class: COLLECTION_NAME,
      vectorizer: "none",
      description: "Unified collection for search results, query intents, and drift patterns",
      properties: EXA_RANKING_PROPERTIES,
    }
    const unifiedClass = {
      ...baseClass,
      vectorIndexType: "hnsw",
      ...(requestedQuantization === "rq-8"
        ? { vectorIndexConfig: { rq: { enabled: true, bits: 8, rescoreLimit: 20 } } }
        : {}),
    }
    try {
      console.log(`[WeaviateService] Creating collection "${COLLECTION_NAME}" with native quantization: ${requestedQuantization} & ${requestedQuantization === "rq-8" ? "RQ-8 enabled" : "no quantization"}`)
      await this.withRetry(
        () => this._client.schema.classCreator().withClass(unifiedClass).do(),
        `Create collection ${COLLECTION_NAME}`
      )
      console.log(`[WeaviateService] Created collection: ${COLLECTION_NAME}`)
      this.quantizationStatus = requestedQuantization
    } catch (err: any) {
      const msg = formatError(err)
      if (/CONFIG_NOT_ALLOWED/i.test(msg) && /hfresh/i.test(msg)) {
        console.warn(
          `[WeaviateService] Server restricts vector_index_type to "hfresh"; ` +
          `creating "${COLLECTION_NAME}" with HFresh (mandatory 1-bit RQ managed by Weaviate).`
        )
        const hfreshClass = {
          ...baseClass,
          vectorIndexType: "hfresh",
        }
        await this.withRetry(
          () => this._client.schema.classCreator().withClass(hfreshClass).do(),
          `Create collection ${COLLECTION_NAME} (hfresh)`
        )
        console.log(`[WeaviateService] Created collection: ${COLLECTION_NAME} (hfresh)`)
        this.quantizationStatus = "hfresh"
        const createdSchema = await this._client.schema.classGetter().withClassName(COLLECTION_NAME).do()
        this.multiTenancyEnabled = Boolean(
          (createdSchema?.multiTenancyConfig as { enabled?: boolean } | undefined)?.enabled,
        )
        return
      }
      if (msg.includes("USAGE_LIMIT_EXCEEDED") || msg.includes("429")) {
        console.error(
          `[WeaviateService] ❌ Cannot create "${COLLECTION_NAME}" — collection limit reached. ` +
          (legacyPresent.length
            ? `Delete legacy class(es) [${legacyPresent.join(", ")}] from the Weaviate console, then restart.`
            : `Check your Weaviate instance's collection usage in the console — limit is 1 for this plan.`)
        )
      }
      throw err
    }
  }

  // ── Retry helper ───────────────────────────────────────────────────────────

  private async updateClassDefinition(classDefinition: WeaviateClassDefinition): Promise<void> {
    const configuredUrl = process.env.WEAVIATE_URL?.trim() ?? ""
    const apiKey = process.env.WEAVIATE_API_KEY?.trim() ?? ""
    const origin = /^https?:\/\//i.test(configuredUrl) ? configuredUrl : `https://${configuredUrl}`
    const response = await fetch(`${origin.replace(/\/$/, "")}/v1/schema/${encodeURIComponent(COLLECTION_NAME)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(classDefinition),
      signal: AbortSignal.timeout(this.CONNECTION_TIMEOUT),
    })
    if (!response.ok) throw new Error(`Weaviate schema update failed (${response.status})`)
  }

  private async withRetry<T>(fn: () => Promise<T>, ctx: string): Promise<T> {
    let last: any
    for (let i = 1; i <= this.MAX_RETRIES; i++) {
      try { return await fn() }
      catch (e: any) {
        last = e
        // ✅ formatError() extracts message/code/status from any error
        //    shape — weaviate-ts-client sometimes throws plain objects
        //    or bare status codes instead of Error instances.
        const msg = formatError(e)
        if (/\b4\d{2}\b/.test(msg) || /no such prop with name|multi-tenancy enabled/i.test(msg) || (e?.status >= 400 && e?.status < 500)) {
          console.warn(`[WeaviateService][Weaviate] ${ctx} — non-retryable: ${msg}`)
          throw e
        }
        const failureType = classifyWeaviateFailure(e)
        if (failureType === "cancelled") {
          console.warn(`[WeaviateService][Weaviate] ${ctx} — cancelled: ${msg}`)
          throw e
        }
        console.warn(`[WeaviateService][Weaviate] ${ctx} attempt ${i}/${this.MAX_RETRIES} (${failureType}): ${msg}`)
        if (i < this.MAX_RETRIES) await new Promise(r => setTimeout(r, this.RETRY_DELAY * i))
      }
    }
    throw last
  }

  // ── Embedding (Gemini, cache-aware) ────────────────────────────────────────

  /** Single embedding — cache-first, then Gemini. */
  private async getEmbedding(text: string, contentKey?: string): Promise<number[]> {
    const request = { namespace: GEMINI_CACHE_NAMESPACE, identity: contentKey ?? text.slice(0, GEMINI_MAX_CHARS) }
    const [vector] = await this.embeddingCache.resolveMany([request], () => fetchGeminiEmbedding(text).then(value => [value]))
    if (!vector) throw new Error("Gemini embedding was unavailable")
    return vector
  }

  /**
   * Batch embedding — cache-first, single Gemini batchEmbedContents call
   * for all cache misses. Preserves input order.
   */
  private async getBatchEmbeddings(texts: string[], keys: string[]): Promise<number[][]> {
    const requests = keys.map(identity => ({ namespace: GEMINI_CACHE_NAMESPACE, identity }))
    const results = await this.embeddingCache.resolveMany(
      requests,
      missing => fetchGeminiBatchEmbeddings(missing.map(request => texts[requests.indexOf(request)])),
    )
    if (results.some(vector => !vector)) throw new Error("Gemini embedding batch was incomplete")
    return results as number[][]
  }

  // ── Public helpers ─────────────────────────────────────────────────────────

  isWeaviateConnected(): boolean { return this.isConnected }

  getCacheStats() {
    const stats = this.embeddingCache.stats
    return {
      ...stats,
      size: stats.l1Size,
      hitRate: Math.round(stats.hitRate * 100) / 100,
      maxSize: stats.l1MaxSize,
      nativeQuantization: this.quantizationStatus,
    }
  }

  private inferExaCategory(domain: string, title: string, snippet = ""): ExaCategory {
    const d = domain.toLowerCase(), combined = `${title} ${snippet}`.toLowerCase()
    if (d.includes("github.com")) return "github"
    if (d.includes("linkedin.com")) return "linkedin profile"
    if (d.includes("twitter.com") || d.includes("x.com")) return "tweet"
    if (combined.includes(".pdf") || /\bpdf\b/.test(combined)) return "pdf"
    if (d.includes("sec.gov") || /\b(10-k|10-q|earnings|financial report)\b/i.test(combined)) return "financial report"
    if (/\b(research|paper|study|journal|arxiv|academic)\b/i.test(combined)) return "research paper"
    if (/\b(news|breaking|headlines|report|article|press)\b/i.test(combined)) return "news"
    if (/\b(personal|blog|portfolio|about me|resume|cv)\b/i.test(combined)) return "personal site"
    return "company"
  }

  // ── Core operations ────────────────────────────────────────────────────────

  /**
   * Sync a snapshot's search results into the unified collection
   * as recordType="search_result".
   *
   *   All chunk texts across all results are collected first, then embedded
   *    in ONE batchEmbedContents call (vs N individual Gemini calls before).
   */
  async syncSnapshot(snapshot: RankingSnapshot): Promise<void> {
    if (!this.isConnected) await this.initialize()

    // Phase 1: chunk all results, collect texts to embed
    interface PendingObj {
      properties: Record<string, unknown>
      text: string
      key: string
    }
    const pending: PendingObj[] = []

    for (let i = 0; i < snapshot.results.length; i++) {
      const r = snapshot.results[i]
      const fullText = `${r.title ?? ""}\n${r.snippet ?? ""}`.trim()
      if (!fullText) {
        console.warn(`[WeaviateService] syncSnapshot: empty text for result ${i} in snapshot ${snapshot.id}`)
        continue
      }

      const chunks = await this.chunker.chunk(fullText)
      const category = this.inferExaCategory(r.domain ?? "", r.title ?? "", r.snippet ?? "")

      chunks.forEach((chunk, ci) => {
        pending.push({
          text: chunk,
          key: `${r.contentHash}_${ci}`,
          properties: {
            recordType: "search_result",
            url: r.url ?? "",
            title: r.title ?? "",
            snippet: chunk,
            domain: r.domain ?? "",
            position: r.position ?? (i + 1),
            score: r.score ?? 0,
            queryId: snapshot.queryId,
            snapshotId: snapshot.id,
            userId: snapshot.userId ?? "",
            timestamp: snapshot.timestamp.toISOString(),
            contentHash: `${r.contentHash ?? ""}_chunk_${ci}`,
            category,
          },
        })
      })
    }

    if (pending.length === 0) return

    // Phase 2: ONE batch embedding call for everything
    const vectors = await this.getBatchEmbeddings(
      pending.map(p => p.text),
      pending.map(p => p.key)
    )

    // Phase 3: batch insert via v3 gRPC (supports both single-tenant and multi-tenant clusters)
    const collection = await this.getCollection(snapshot.userId)
    const toInsert = pending.map((p, idx) => ({
      properties: p.properties as Record<string, string | number>,
      vectors: vectors[idx],
    }))

    // Phase 4: batch insert in chunks of BATCH_SIZE
    for (let i = 0; i < toInsert.length; i += this.BATCH_SIZE) {
      const batch = toInsert.slice(i, i + this.BATCH_SIZE)
      await this.withRetry(
        () => collection.data.insertMany(batch),
        `batch insert snapshot ${snapshot.id} (${i}-${i + batch.length})`
      )
      if (i + this.BATCH_SIZE < toInsert.length) {
        await new Promise(r => setTimeout(r, 300))
      }
    }
  }


  /**
     * Sync multiple query intents in a single batch operation.
     * Leverages the shared L1/Redis cache for embeddings and
     * Weaviate's objectsBatcher for database writes.
     */
  async syncQueriesBatch(queries: SimilarQuery[]): Promise<void> {
    if (!queries.length) return
    if (!this.isConnected) await this.initialize()

    // 1. Prepare combined text for embeddings
    const texts = queries.map(q => `${q.name} ${q.query}`)

    // We use the raw text as the cache identity key, which aligns with
    // the single getEmbedding approach and the new cache namespace rules.
    const vectors = await this.getBatchEmbeddings(texts, texts)

    // 2. Group by userId so multi-tenant inserts write to the owning user's tenant
    const byUser = new Map<string, Array<{ properties: Record<string, string | null>; vectors: number[] }>>()
    queries.forEach((query, idx) => {
      const bucket = byUser.get(query.userId) ?? []
      bucket.push({
        properties: {
          recordType: "query_intent",
          queryId: query.id,
          name: query.name,
          query: query.query,
          category: query.category,
          userId: query.userId,
          timestamp: query.createdAt.toISOString(),
          lastRun: query.lastRun?.toISOString() ?? null,
        },
        vectors: vectors[idx],
      })
      byUser.set(query.userId, bucket)
    })

    // 3. Insert into Weaviate using BATCH_SIZE chunks (defaults to 20)
    for (const [userId, items] of byUser) {
      const collection = await this.getCollection(userId)
      for (let i = 0; i < items.length; i += this.BATCH_SIZE) {
        const batch = items.slice(i, i + this.BATCH_SIZE)
        await this.withRetry(
          () => collection.data.insertMany(batch),
          `batch insert queries (${i} to ${i + batch.length})`
        )
        if (i + this.BATCH_SIZE < items.length) {
          await new Promise(r => setTimeout(r, 300))
        }
      }
    }
  }

  async syncQuery(query: SimilarQuery): Promise<void> {
    await this.syncQueriesBatch([query])
  }
  async semanticSearch(
    query: string,
    userId: string,
    limit = 20,
    certainty = 0.7,
    category?: ExaCategory,
    scope?: SemanticSearchScope,
  ): Promise<SearchHit[]> {
    const { hits } = await this.semanticSearchWithTiming(
      query,
      userId,
      limit,
      certainty,
      category,
      scope,
    )
    return hits
  }

  async semanticSearchWithTiming(
    query: string,
    userId: string,
    limit = 20,
    certainty = 0.7,
    category?: ExaCategory,
    scope?: SemanticSearchScope,
  ): Promise<{
    hits: SearchHit[]
    timing: { embeddingMs: number; weaviateSearchMs: number; searchTotalMs: number }
  }> {
    if (!this.isConnected) await this.initialize()

    const embeddingStartedAt = performance.now()
    const qVec = await this.getEmbedding(query)
    const embeddingMs = Math.round(performance.now() - embeddingStartedAt)

    // Historical storage remains broad. Benchmark callers add an explicit
    // source-query + frozen snapshot scope without changing analytics queries.
    buildSearchResultWhere(userId, category, scope) // validates scope arguments
    const candidateLimit = Math.min(
      MAX_SEARCH_CANDIDATES,
      Math.max(MIN_SEARCH_CANDIDATES, limit * SEARCH_CANDIDATE_MULTIPLIER),
    )

    const collection = await this.getCollection(userId)
    const Filters = this.getFilters()

    const operands: FilterValue[] = [
      collection.filter.byProperty("recordType").equal("search_result"),
      collection.filter.byProperty("userId").equal(userId),
    ]
    if (category) {
      operands.push(collection.filter.byProperty("category").equal(category))
    }
    if (scope) {
      operands.push(collection.filter.byProperty("queryId").equal(scope.sourceQueryId))
      operands.push(
        scope.snapshotIds.length === 1
          ? collection.filter.byProperty("snapshotId").equal(scope.snapshotIds[0])
          : Filters.or(
              ...scope.snapshotIds.map(snapshotId =>
                collection.filter.byProperty("snapshotId").equal(snapshotId)
              )
            )
      )
    }

    const searchStartedAt = performance.now()
    const result = await this.withRetry(
      () =>
        collection.query.nearVector(qVec, {
          ...(certainty > 0 ? { certainty } : {}),
          filters: Filters.and(...operands),
          limit: candidateLimit,
          returnProperties: [
            "url",
            "title",
            "snippet",
            "domain",
            "position",
            "score",
            "queryId",
            "timestamp",
            "contentHash",
            "category",
          ],
          returnMetadata: ["certainty", "distance"],
        }),
      "semantic search"
    )
    const weaviateSearchMs = Math.round(performance.now() - searchStartedAt)

    const hits = result.objects.map(obj => {
      const it = obj.properties as Record<string, any>
      return {
        id: `${it.queryId}_${it.position}`,
        url: it.url,
        title: it.title,
        snippet: it.snippet,
        domain: it.domain,
        position: it.position,
        score: it.score,
        contentHash: it.contentHash,
        timestamp: new Date(it.timestamp),
        similarity: obj.metadata?.certainty ?? 0,
        semanticDistance: obj.metadata?.distance ?? 0,
      }
    })

    // Preserve native Weaviate order and deduplicate before the final limit.
    return {
      hits: takeUniqueCanonicalSearchHits(hits, limit),
      timing: {
        embeddingMs,
        weaviateSearchMs,
        searchTotalMs: embeddingMs + weaviateSearchMs,
      },
    }
  }

  async findSimilarQueries(queryId: string, limit = 5, userId?: string): Promise<SimilarQuery[]> {
    if (!this.isConnected) await this.initialize()

    if (this.multiTenancyEnabled && !userId) {
      console.warn(`[WeaviateService] findSimilarQueries skipped: "${COLLECTION_NAME}" requires a tenant (userId).`)
      return []
    }

    const collection = await this.getCollection(userId)
    const Filters = this.getFilters()

    const refFilter = Filters.and(
      collection.filter.byProperty("recordType").equal("query_intent"),
      collection.filter.byProperty("queryId").equal(queryId),
    )

    const ref = await this.withRetry(
      () =>
        collection.query.fetchObjects({
          filters: refFilter,
          limit: 1,
          includeVector: true,
          returnProperties: ["name", "query", "category", "userId", "timestamp", "lastRun", "queryId"],
        }),
      "ref query"
    )

    const refItem = ref.objects[0]
    if (!refItem) return []

    const refVec = extractDefaultVector(refItem.vectors)
    if (!isFiniteVector(refVec)) return []

    const similarFilter = Filters.and(
      collection.filter.byProperty("recordType").equal("query_intent"),
      collection.filter.byProperty("queryId").notEqual(queryId),
    )

    const similar = await this.withRetry(
      () =>
        collection.query.nearVector(refVec, {
          certainty: 0.6,
          filters: similarFilter,
          limit: limit * 3,
          returnProperties: ["queryId", "name", "query", "category", "userId", "timestamp", "lastRun"],
          returnMetadata: ["certainty"],
        }),
      "similar queries"
    )

    return similar.objects.slice(0, limit).map(obj => {
      const row = obj.properties as Record<string, any>
      return {
        id: row.queryId,
        name: row.name,
        query: row.query,
        category: row.category,
        userId: row.userId,
        createdAt: new Date(row.timestamp),
        lastRun: row.lastRun ? new Date(row.lastRun) : undefined,
        similarity: obj.metadata?.certainty ?? 0,
      }
    })
  }

  async detectContentAnomalies(
    userId: string,
    timeRangeMs: number,
    preloadedObjects?: Array<{ id: string; properties: Record<string, unknown>; vector?: number[] }>,
  ): Promise<any[]> {
    const objects =
      preloadedObjects ??
      (await (async () => {
        if (!this.isConnected) await this.initialize()
        return this.fetchSearchResults({
          userId,
          timeRangeMs,
          limit: 1000,
          returnProperties: ["url", "title", "snippet", "position", "timestamp", "queryId"],
          includeVector: true,
        })
      })())

    const rows = objects.map(obj => ({
      ...obj.properties,
      _additional: { vector: obj.vector },
    }))
    if (rows.length < 10) return []

    return calculateFullVectorAnomalies(rows)
  }
}
