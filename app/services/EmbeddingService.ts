import { EmbeddingCache, type EmbeddingCacheNamespace, type EmbeddingCacheRequest, createEmbeddingCacheFromEnvironment } from "./embedding/embedding-cache"

const CLOUDFLARE_MODEL = "@cf/qwen/qwen3-embedding-0.6b"
const CLOUDFLARE_DIMENSIONS = 1024
const CLOUDFLARE_BATCH_LIMIT = 50
const GEMINI_MODEL = "gemini-embedding-2-preview"
const OPENAI_MODEL = "text-embedding-3-small"
const OUTPUT_DIMENSIONS = 768
const MAX_CHARS = 16_000
const BATCH_LIMIT = 100

const namespace = (
  provider: "cloudflare" | "gemini" | "openai",
  model: string,
  dimensions = OUTPUT_DIMENSIONS,
  preparationVersion = "sentence-similarity-v1",
): EmbeddingCacheNamespace => ({
  provider,
  model,
  task: "sentence-similarity",
  dimensions,
  preparationVersion,
})
const CLOUDFLARE_NAMESPACE = namespace("cloudflare", CLOUDFLARE_MODEL, CLOUDFLARE_DIMENSIONS, "qwen3-v1")
const GEMINI_NAMESPACE = namespace("gemini", GEMINI_MODEL)
const OPENAI_NAMESPACE = namespace("openai", OPENAI_MODEL)

export type EmbeddingMode = "cloudflare" | "gemini" | "openai" | "position-only"
export interface EmbeddingResult { vector: number[]; mode: EmbeddingMode; cached: boolean }
export interface BatchEmbeddingResult {
  vectors: (number[] | null)[]
  mode: EmbeddingMode
  cacheHits: number
  cacheMisses: number
}
export interface EmbeddingProviders {
  cloudflare?(texts: string[]): Promise<number[][]>
  gemini(texts: string[]): Promise<number[][]>
  openai(texts: string[]): Promise<number[][]>
}
export interface EmbeddingServiceOptions { cache?: EmbeddingCache; providers?: EmbeddingProviders }

export class EmbeddingService {
  private readonly cache: EmbeddingCache
  private readonly providers: EmbeddingProviders

  constructor(options: EmbeddingServiceOptions = {}) {
    this.cache = options.cache ?? createEmbeddingCacheFromEnvironment()
    this.providers = options.providers ?? {
      cloudflare: texts => this.callCloudflareBatch(texts),
      gemini: texts => this.callGeminiBatch(texts),
      openai: texts => this.callOpenAIBatch(texts),
    }
  }

  private hasCloudflareConfig(): boolean {
    return Boolean(
      process.env.CLOUDFLARE_ACCOUNT_ID?.trim() &&
      process.env.CLOUDFLARE_API_TOKEN?.trim(),
    )
  }

  async embed(text: string, contentHash?: string): Promise<EmbeddingResult> {
    const identity = contentHash ?? this.prepareText(text)
    const shouldTryCloudflare =
      Boolean(this.providers.cloudflare) &&
      (this.providers.cloudflare !== undefined && this.hasCloudflareConfig())

    if (shouldTryCloudflare && this.providers.cloudflare) {
      const cfRequest = this.request(CLOUDFLARE_NAMESPACE, identity)
      let cfCalled = false
      try {
        const [vector] = await this.cache.resolveMany([cfRequest], () => {
          cfCalled = true
          return this.providers.cloudflare!([text])
        })
        if (!vector) throw new Error("Cloudflare embedding was unavailable")
        return { vector, mode: "cloudflare", cached: !cfCalled }
      } catch (error) {
        this.logFailure("Cloudflare", error)
      }
    }

    const geminiRequest = this.request(GEMINI_NAMESPACE, identity)
    let geminiCalled = false
    try {
      const [vector] = await this.cache.resolveMany([geminiRequest], () => {
        geminiCalled = true
        return this.providers.gemini([text])
      })
      if (!vector) throw new Error("Gemini embedding was unavailable")
      return { vector, mode: "gemini", cached: !geminiCalled }
    } catch (error) {
      this.logFailure("Gemini", error)
    }

    const openaiRequest = this.request(OPENAI_NAMESPACE, identity)
    let openaiCalled = false
    try {
      const [vector] = await this.cache.resolveMany([openaiRequest], () => {
        openaiCalled = true
        return this.providers.openai([text])
      })
      if (!vector) throw new Error("OpenAI embedding was unavailable")
      return { vector, mode: "openai", cached: !openaiCalled }
    } catch (error) {
      this.logFailure("OpenAI", error)
      return { vector: [], mode: "position-only", cached: false }
    }
  }

  async embedBatch(texts: string[], contentHashes?: string[]): Promise<BatchEmbeddingResult> {
    if (contentHashes && contentHashes.length !== texts.length) throw new TypeError("contentHashes must align with texts")
    if (!texts.length) return { vectors: [], mode: "gemini", cacheHits: 0, cacheMisses: 0 }

    const identities = texts.map((text, index) => contentHashes?.[index] ?? this.prepareText(text))

    // Primary: Cloudflare Workers AI Qwen3-0.6B (1024-dim, separate cache namespace).
    // If any chunk fails, fall back cleanly to Gemini/OpenAI so we never mix 1024-dim and 768-dim vectors.
    if (this.providers.cloudflare && this.hasCloudflareConfig()) {
      const cfRequests = identities.map(identity => this.request(CLOUDFLARE_NAMESPACE, identity))
      const cfCached = await this.cache.getMany(cfRequests)
      const cfMissing = cfCached.flatMap((value, index) => (value ? [] : [index]))
      const cfHits = texts.length - cfMissing.length
      if (!cfMissing.length) {
        return { vectors: cfCached, mode: "cloudflare", cacheHits: cfHits, cacheMisses: 0 }
      }
      const cfTextByRequest = new Map(cfMissing.map(index => [cfRequests[index], texts[index]] as const))
      const cfTextForRequest = (request: EmbeddingCacheRequest): string => {
        const text = cfTextByRequest.get(request)
        if (text === undefined) throw new Error("Embedding cache returned an unrecognized request")
        return text
      }
      try {
        const missRequests = cfMissing.map(index => cfRequests[index])
        const missVectors = await this.cache.resolveMany(
          missRequests,
          unresolved => this.providers.cloudflare!(unresolved.map(cfTextForRequest)),
          new Array(missRequests.length).fill(null),
        )
        cfMissing.forEach((index, offset) => { cfCached[index] = missVectors[offset] })
        return { vectors: cfCached, mode: "cloudflare", cacheHits: cfHits, cacheMisses: cfMissing.length }
      } catch (error) {
        this.logFailure("Cloudflare batch", error)
      }
    }

    const requests = identities.map(identity => this.request(GEMINI_NAMESPACE, identity))
    const geminiCached = await this.cache.getMany(requests)
    const missing = geminiCached.flatMap((value, index) => (value ? [] : [index]))
    const initialHits = texts.length - missing.length
    if (!missing.length) return { vectors: geminiCached, mode: "gemini", cacheHits: initialHits, cacheMisses: 0 }

    // Map each request object -> its source text, by reference. Avoids O(n^2)
    // indexOf scans and fails loudly (instead of silently sending the wrong
    // text) if the cache ever hands back a request we didn't give it.
    const textByRequest = new Map(missing.map(index => [requests[index], texts[index]] as const))
    const textForRequest = (request: EmbeddingCacheRequest): string => {
      const text = textByRequest.get(request)
      if (text === undefined) throw new Error("Embedding cache returned an unrecognized request")
      return text
    }

    try {
      const missRequests = missing.map(index => requests[index])
      const missVectors = await this.cache.resolveMany(
        missRequests,
        unresolved => this.providers.gemini(unresolved.map(textForRequest)),
        new Array(missRequests.length).fill(null),
      )
      missing.forEach((index, offset) => { geminiCached[index] = missVectors[offset] })
      return { vectors: geminiCached, mode: "gemini", cacheHits: initialHits, cacheMisses: missing.length }
    } catch (error) {
      this.logFailure("Gemini batch", error)
    }

    const fallbackRequests = missing.map(index => this.request(OPENAI_NAMESPACE, identities[index]))
    const fallbackTextByRequest = new Map(missing.map((index, offset) => [fallbackRequests[offset], texts[index]] as const))
    const fallbackTextForRequest = (request: EmbeddingCacheRequest): string => {
      const text = fallbackTextByRequest.get(request)
      if (text === undefined) throw new Error("Embedding cache returned an unrecognized request")
      return text
    }

    const fallbackCached = await this.cache.getMany(fallbackRequests)
    const fallbackMissing = fallbackCached.flatMap((value, index) => (value ? [] : [index]))
    fallbackCached.forEach((vector, offset) => { if (vector) geminiCached[missing[offset]] = vector })

    if (!fallbackMissing.length) {
      // Every remaining slot was resolved from the OpenAI cache directly —
      // no provider call happened, so this is NOT a cache miss.
      return { vectors: geminiCached, mode: "openai", cacheHits: initialHits + fallbackCached.filter(Boolean).length, cacheMisses: 0 }
    }

    try {
      const unresolvedRequests = fallbackMissing.map(index => fallbackRequests[index])
      const vectors = await this.cache.resolveMany(
        unresolvedRequests,
        unresolved => this.providers.openai(unresolved.map(fallbackTextForRequest)),
        new Array(unresolvedRequests.length).fill(null),
      )
      fallbackMissing.forEach((offset, vectorIndex) => { geminiCached[missing[offset]] = vectors[vectorIndex] })
      return {
        vectors: geminiCached,
        mode: "openai",
        cacheHits: initialHits + fallbackCached.filter(Boolean).length,
        cacheMisses: fallbackMissing.length,
      }
    } catch (error) {
      this.logFailure("OpenAI batch", error)
      return {
        vectors: geminiCached,
        mode: "position-only",
        cacheHits: initialHits + fallbackCached.filter(Boolean).length,
        cacheMisses: fallbackMissing.length,
      }
    }
  }

  get cacheStats() {
    const stats = this.cache.stats
    return { ...stats, lruSize: stats.l1Size, lruHitRate: stats.hitRate }
  }

  private request(namespaceValue: EmbeddingCacheNamespace, identity: string): EmbeddingCacheRequest {
    return { namespace: namespaceValue, identity }
  }

  private assertBatch(
    vectors: Array<number[] | undefined | null>,
    expected: number,
    expectedDimensions = OUTPUT_DIMENSIONS,
  ): asserts vectors is number[][] {

    if (vectors.length !== expected) throw new Error(`Embedding provider returned an incomplete batch (expected ${expected}, got ${vectors.length})`)
   
      vectors.forEach((vector, index) => {
      if (!vector) throw new Error(`Embedding provider returned no vector for item ${index}`)
      if (vector.length !== expectedDimensions) throw new Error(`Embedding provider returned wrong dimensions for item ${index} (expected ${expectedDimensions}, got ${vector.length})`)
      if (vector.some(value => !Number.isFinite(value))) throw new Error(`Embedding provider returned a non-finite value for item ${index}`)
    })
  }

  private prepareText(text: string): string {
    return `task: sentence similarity | query: ${text.slice(0, MAX_CHARS)}`
  }

  private async callCloudflareBatch(texts: string[]): Promise<number[][]> {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim().replace(/^["']|["']$/g, "")
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim().replace(/^["']|["']$/g, "")
    if (!accountId || !apiToken) {
      throw new Error("CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN not set")
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_MODEL}`
    const results: Array<number[] | undefined> = []

    for (let index = 0; index < texts.length; index += CLOUDFLARE_BATCH_LIMIT) {
      const chunk = texts.slice(index, index + CLOUDFLARE_BATCH_LIMIT).map(text => text.slice(0, MAX_CHARS))
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify({ text: chunk }),
      })
      if (!response.ok) {
        const errorBody = await response.text().catch(() => "")
        throw new Error(`Cloudflare embedding request failed (${response.status}): ${errorBody.slice(0, 500)}`)
      }
      const payload = await response.json() as { success?: boolean; result?: { data?: number[][] }; errors?: unknown[] }
      const batch = payload?.result?.data
      if (payload?.success === false || !Array.isArray(batch)) {
        throw new Error(`Cloudflare response missing 'result.data' array`)
      }
      results.push(...batch)
    }

    this.assertBatch(results, texts.length, CLOUDFLARE_DIMENSIONS)
    return results
  }

  private async callGeminiBatch(texts: string[]): Promise<number[][]> {
    const key = process.env.GEMINI_API_KEY

    if (!key) throw new Error("GEMINI_API_KEY not set")

    const results: Array<number[] | undefined> = []
    const base = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`

    for (let index = 0; index < texts.length; index += BATCH_LIMIT) {
      const chunk = texts.slice(index, index + BATCH_LIMIT)
      const isSingle = chunk.length === 1
      const body = isSingle
        ? { model: `models/${GEMINI_MODEL}`, content: { parts: [{ text: this.prepareText(chunk[0]) }] }, outputDimensionality: OUTPUT_DIMENSIONS }
        : { requests: chunk.map(text => ({ model: `models/${GEMINI_MODEL}`, content: { parts: [{ text: this.prepareText(text) }] }, outputDimensionality: OUTPUT_DIMENSIONS })) }
      const response = await fetch(`${base}:${isSingle ? "embedContent" : "batchEmbedContents"}?key=${key}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      })
      if (!response.ok) {
        const errorBody = await response.text().catch(() => "")
        throw new Error(`Gemini embedding request failed (${response.status}): ${errorBody.slice(0, 500)}`)
      }
      const data = await response.json()
      if (isSingle) {
        results.push(data?.embedding?.values)
      } else {
        const embeddings = data?.embeddings
        if (!Array.isArray(embeddings)) throw new Error("Gemini batch response missing 'embeddings' array")
        results.push(...embeddings.map((item: { values?: number[] }) => item?.values))
      }
    }
    this.assertBatch(results, texts.length)
    return results
  }

  private async callOpenAIBatch(texts: string[]): Promise<number[][]> {
    const key = process.env.OPENAI_API_KEY
    if (!key) throw new Error("OPENAI_API_KEY not set")
    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: OPENAI_MODEL, input: texts.map(text => text.slice(0, MAX_CHARS)), dimensions: OUTPUT_DIMENSIONS }),
    })
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "")
      throw new Error(`OpenAI embedding request failed (${response.status}): ${errorBody.slice(0, 500)}`)
    }
    const data = await response.json()
    if (!Array.isArray(data?.data)) throw new Error("OpenAI response missing 'data' array")
    const vectors = (data.data as Array<{ embedding?: number[]; index: number }>)
      .sort((a, b) => a.index - b.index)
      .map(item => item.embedding)
    this.assertBatch(vectors, texts.length)
    return vectors
  }

  private logFailure(provider: string, error: unknown): void {
    const message = error instanceof Error ? error.message : "provider request failed"
    console.warn(`[EmbeddingService] ${provider} unavailable: ${message}`)
  }
}

let instance: EmbeddingService | null = null
export function getEmbeddingService(): EmbeddingService {
  if (!instance) instance = new EmbeddingService()
  return instance
}