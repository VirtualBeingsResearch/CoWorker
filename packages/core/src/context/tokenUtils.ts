export const IMAGE_TOKEN_ESTIMATE = 1000
export const DOCUMENT_TOKEN_ESTIMATE = 2500

const PUNCT_CLASS = '.,!?;(){}\\[\\]<>:/\\\\|@#$%^&*+=`~_-'
const TOKEN_SPLIT = new RegExp(`(\\s+|[${PUNCT_CLASS}]+)`, 'u')

const CJK_RE =
  /[\u4E00-\u9FFF\u3400-\u4DBF\u3000-\u303F\uFF00-\uFFEF\u30A0-\u30FF\u2E80-\u2EFF\u31C0-\u31EF\u3200-\u32FF\u3300-\u33FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/u
const NUMERIC_RE = /^\d+(?:[.,]\d+)*$/
const PUNCT_ONLY_RE = new RegExp(`^[${PUNCT_CLASS}]+$`, 'u')
const WHITESPACE_RE = /^\s+$/

const DEFAULT_CHARS_PER_TOKEN = 6
const SHORT_TOKEN_THRESHOLD = 3

const LANGUAGE_CONFIGS: Array<[RegExp, number]> = [
  [/[äöüßẞ]/i, 3.0],
  [/[éèêëàâîïôûùüÿçœæáíóúñ]/i, 3.0],
  [/[ąćęłńóśźżěščřžýůúďťň]/i, 3.5],
]

function langCharsPerToken(segment: string): number {
  for (const [pattern, ratio] of LANGUAGE_CONFIGS) {
    if (pattern.test(segment)) return ratio
  }
  return DEFAULT_CHARS_PER_TOKEN
}

function segmentTokens(segment: string): number {
  if (!segment || WHITESPACE_RE.test(segment)) return 0
  if (CJK_RE.test(segment)) return segment.length
  if (NUMERIC_RE.test(segment)) return 1
  if (segment.length <= SHORT_TOKEN_THRESHOLD) return 1
  if (PUNCT_ONLY_RE.test(segment)) return Math.ceil(segment.length / 2)
  return Math.ceil(segment.length / langCharsPerToken(segment))
}

/**
 * Estimate token count for plain text using segment-based heuristics aligned
 * with Python's `coworker.core.token_utils.estimate_text_tokens`.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let total = 0
  for (const seg of text.split(TOKEN_SPLIT)) {
    if (seg) total += segmentTokens(seg)
  }
  return total
}

function estimateDocumentTokens(block: Record<string, unknown>): number {
  const source = block['source']
  const data =
    source && typeof source === 'object' && !Array.isArray(source)
      ? String((source as Record<string, unknown>)['data'] ?? '')
      : ''
  if (!data) return DOCUMENT_TOKEN_ESTIMATE
  const binaryBytes = Math.floor((data.length * 3) / 4)
  return Math.max(DOCUMENT_TOKEN_ESTIMATE, Math.floor(binaryBytes / 40))
}

/**
 * Estimate token count for a message content value (string or content-block list).
 */
export function estimateContentTokens(content: string | unknown[]): number {
  if (typeof content === 'string') {
    return estimateTextTokens(content)
  }
  if (!Array.isArray(content)) {
    return estimateTextTokens(String(content ?? ''))
  }
  let total = 0
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
      total += estimateTextTokens(String(rawBlock ?? ''))
      continue
    }
    const block = rawBlock as Record<string, unknown>
    const btype = block['type']
    if (btype === 'image' || btype === 'image_url') {
      total += IMAGE_TOKEN_ESTIMATE
    } else if (btype === 'document') {
      total += estimateDocumentTokens(block)
    } else if (btype === 'text') {
      total += estimateTextTokens(typeof block['text'] === 'string' ? block['text'] : '')
    } else {
      const safe: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(block)) {
        if (k !== 'data' && k !== 'source') safe[k] = v
      }
      total += estimateTextTokens(JSON.stringify(safe))
    }
  }
  return total
}
