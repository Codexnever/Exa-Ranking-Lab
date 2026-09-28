
import { createHash } from "crypto"

import type { SearchResult } from "@/types/type"

function sha256(value: string): string {
  return createHash("sha256")
    .update(value, "utf8")
    .digest("hex")
}

export function computeContentHash(
  result: SearchResult,
): string {
  const title = result.title ?? ""
  const fullText = result.fullText?.slice(0, 5000) ?? ""
  const url = result.url ?? ""

  const normalizedTitle = title.trim().toLowerCase()
  const normalizedFullText = fullText.trim().toLowerCase()
  const normalizedUrl = url.trim().toLowerCase()

  const content = [
    title,
    fullText,
    url,
  ]
    .join("|")
    .trim()
    .toLowerCase()

  const contentHash = createHash("sha256")
    .update(content)
    .digest("hex")

  console.log("[ContentHash] Generated", {
    url,
    title,

    // These are the actual inputs used by the hash
    titleLength: title.length,
    fullTextLength: result.fullText?.length ?? 0,
    hashedFullTextLength: fullText.length,
    urlLength: url.length,

    // Useful for comparing two executions without dumping fullText
    titleInputHash: sha256(normalizedTitle),
    fullTextInputHash: sha256(normalizedFullText),
    urlInputHash: sha256(normalizedUrl),

    finalHash: contentHash,

    // Diagnostic only. Snippet is NOT part of the hash.
    snippetLength: result.snippet?.length ?? 0,
    snippetHash: sha256(
      (result.snippet ?? "").trim().toLowerCase(),
    ),
  })

  return contentHash
}

export function getContentHash(
  result: SearchResult,
): string {
  if (result.contentHash) {
    console.log("[ContentHash] Using existing stored hash", {
      url: result.url,
      existingHash: result.contentHash,
    })

    return result.contentHash
  }

  console.log("[ContentHash] No stored hash, computing new hash", {
    url: result.url,
  })

  return computeContentHash(result)
}

