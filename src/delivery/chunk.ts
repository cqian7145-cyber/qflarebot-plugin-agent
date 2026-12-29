/**
 * Safe QQ message chunking for decoupled proactive delivery.
 *
 * Splits long reports/newsletters along paragraph or line boundaries so messages
 * stay within QQ platform limits without breaking mid-sentence.
 */
export const DEFAULT_MAX_CHUNK_CHARS = 3_500

export function splitDeliveryContent(
  content: string,
  maxChars = DEFAULT_MAX_CHUNK_CHARS,
): string[] {
  const normalized = content.trim()
  if (!normalized) return []
  const limit = Math.max(200, Math.min(4_000, Math.trunc(maxChars)))
  if (normalized.length <= limit) return [normalized]

  const parts: string[] = []
  let remaining = normalized

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit)
    // Prefer double newline (paragraph), then single newline, then space, then hard cut.
    let splitAt = window.lastIndexOf('\n\n')
    if (splitAt < Math.floor(limit * 0.4)) splitAt = window.lastIndexOf('\n')
    if (splitAt < Math.floor(limit * 0.4)) splitAt = window.lastIndexOf(' ')
    if (splitAt < Math.floor(limit * 0.2)) splitAt = limit

    const chunk = remaining.slice(0, splitAt).trim()
    if (chunk) parts.push(chunk)
    remaining = remaining.slice(splitAt).trim()
  }

  if (remaining) parts.push(remaining)
  return parts
}
