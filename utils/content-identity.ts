
import { sha256 } from "@/utils/hashing"
import type { SearchResult } from "@/types/type"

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

  const contentHash = sha256(content)


  return contentHash
}

export function getContentHash(
  result: SearchResult,
): string {
  if (result.contentHash) {

    return result.contentHash
  }


  return computeContentHash(result)
}

