/**
 * Minimal YAML frontmatter writer and reader for the Markdown memory files.
 *
 * The store always writes values as JSON literals, which are valid YAML flow
 * scalars, sequences and mappings. That keeps dates, hashes and multi-byte
 * text unambiguous without adding a YAML dependency, and leaves the body as
 * untouched Markdown that may contain any number of `---` lines.
 *
 * Parsing is deliberately lenient: hand-edited Obsidian notes may use plain
 * scalars or unquoted flow sequences such as `tags: [coffee, morning]`.
 */

/** The subset of a `---` fenced document this package reads. */
export interface FrontmatterDocument {
  frontmatter: Record<string, unknown>
  /** Everything after the closing fence and its single blank separator line. */
  body: string
}

const DELIMITER = '---'

/**
 * Copies a value into the JSON data model. Non-finite numbers become `null`,
 * big integers become strings, dates become ISO strings, and unsupported
 * values (functions, symbols, `undefined`) are left out. Cycles are cut with a
 * marker instead of failing the write.
 */
export function jsonSafeValue(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value as number) ? value : null
  if (type === 'bigint') return String(value)
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString()
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    const out = value.map((entry) => {
      const safe = jsonSafeValue(entry, seen)
      return safe === undefined ? null : safe
    })
    seen.delete(value)
    return out
  }
  if (type === 'object') {
    const object = value as object
    if (seen.has(object)) return '[circular]'
    seen.add(object)
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(object)) {
      const safe = jsonSafeValue(entry, seen)
      if (safe !== undefined) out[key] = safe
    }
    seen.delete(object)
    return out
  }
  return undefined
}

/** One `key: value` line; JSON keeps every scalar and flow collection valid YAML. */
function serializeValue(value: unknown): string {
  const safe = jsonSafeValue(value)
  if (safe === undefined) return 'null'
  return JSON.stringify(safe) ?? 'null'
}

/** Renders frontmatter fields and a raw Markdown body into a document. */
export function serializeDocument(frontmatter: Record<string, unknown>, body: string): string {
  const lines = [DELIMITER]
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) continue
    lines.push(`${key}: ${serializeValue(value)}`)
  }
  lines.push(DELIMITER, '', body)
  return lines.join('\n')
}

/** Splits flow collections on commas that are outside quotes and nested brackets. */
function splitFlowEntries(text: string): string[] {
  const entries: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let depth = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!
    if (quote !== null) {
      current += character
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
      continue
    }
    if (character === '[' || character === '{') {
      depth += 1
      current += character
      continue
    }
    if (character === ']' || character === '}') {
      depth -= 1
      current += character
      continue
    }
    if (character === ',' && depth === 0) {
      entries.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') entries.push(current)
  return entries
}

/** Index of the colon that separates a flow mapping key from its value, or -1. */
function flowMappingColon(text: string): number {
  let quote: '"' | "'" | null = null
  let depth = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!
    if (quote !== null) {
      if (character === quote) quote = null
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '[' || character === '{') {
      depth += 1
      continue
    }
    if (character === ']' || character === '}') {
      depth -= 1
      continue
    }
    if (character === ':' && depth === 0) return index
  }
  return -1
}

/** Removes matching single or double quotes around a plain YAML scalar. */
function unquoteScalar(text: string): string {
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' || first === "'") && last === first) return text.slice(1, -1)
  }
  return text
}

/**
 * Reads one frontmatter value. JSON is tried first, then the YAML flow forms a
 * person may write by hand; anything else stays a plain string.
 */
export function parseFrontmatterValue(raw: string): unknown {
  const text = raw.trim()
  if (text === '' || text === '~' || text === 'null') return text === '' ? '' : null
  try {
    return JSON.parse(text) as unknown
  } catch {
    // Not JSON: fall through to the lenient YAML forms below.
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    return splitFlowEntries(text.slice(1, -1)).map((entry) => parseFrontmatterValue(entry))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const out: Record<string, unknown> = {}
    for (const entry of splitFlowEntries(text.slice(1, -1))) {
      if (!entry.trim()) continue
      const colon = flowMappingColon(entry)
      if (colon < 0) return text
      const key = unquoteScalar(entry.slice(0, colon).trim())
      out[key] = parseFrontmatterValue(entry.slice(colon + 1))
    }
    return out
  }
  return unquoteScalar(text)
}

/**
 * Reads a `---` fenced document. Returns `null` when the leading or closing
 * fence is missing. CRLF and a UTF-8 BOM are accepted.
 */
export function parseDocument(text: string): FrontmatterDocument | null {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== DELIMITER) return null
  let closing = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === DELIMITER) {
      closing = index
      break
    }
  }
  if (closing < 0) return null

  const frontmatter: Record<string, unknown> = {}
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index] ?? ''
    if (!line.trim()) continue
    const match = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(line)
    if (!match) continue
    frontmatter[match[1]!] = parseFrontmatterValue(match[2] ?? '')
  }

  // The writer puts exactly one blank line between the fence and the body;
  // hand-written files without it keep their body unchanged.
  let bodyStart = closing + 1
  if (lines[bodyStart] === '') bodyStart += 1
  return { frontmatter, body: lines.slice(bodyStart).join('\n') }
}
