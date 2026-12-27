export type ComposerTokenKind = 'mention' | 'reference' | 'command'

export type ComposerToken = {
  kind: ComposerTokenKind
  id: string
  label: string
  text: string
}

export type ComposerSegment = { type: 'text'; text: string } | ({ type: 'token' } & ComposerToken)

export type ComposerDocument = {
  segments: readonly ComposerSegment[]
}

const SERIALIZED_MARKER = 1

type SerializedComposerDocument = {
  v: typeof SERIALIZED_MARKER
  segments: ComposerSegment[]
}

const EMPTY_DOC: ComposerDocument = Object.freeze({ segments: Object.freeze([]) })

export function emptyComposerDocument(): ComposerDocument {
  return EMPTY_DOC
}

export function composerDocumentFromText(text: string): ComposerDocument {
  if (!text) return EMPTY_DOC
  return { segments: [{ type: 'text', text }] }
}

export function isComposerDocumentEmpty(doc: ComposerDocument): boolean {
  return doc.segments.every((segment) =>
    segment.type === 'text' ? segment.text.length === 0 : false,
  )
}

export function composerDocumentToText(doc: ComposerDocument): string {
  let result = ''
  for (const segment of doc.segments) {
    result += segment.text
  }
  return result
}

export function composerDocumentTokens(
  doc: ComposerDocument,
  kind?: ComposerTokenKind,
): ComposerToken[] {
  const seen = new Set<string>()
  const tokens: ComposerToken[] = []
  for (const segment of doc.segments) {
    if (segment.type !== 'token') continue
    if (kind && segment.kind !== kind) continue
    const key = `${segment.kind}:${segment.id}`
    if (seen.has(key)) continue
    seen.add(key)
    tokens.push({
      kind: segment.kind,
      id: segment.id,
      label: segment.label,
      text: segment.text,
    })
  }
  return tokens
}

export function composerDocumentsEqual(a: ComposerDocument, b: ComposerDocument): boolean {
  if (a === b) return true
  if (a.segments.length !== b.segments.length) return false
  for (let i = 0; i < a.segments.length; i += 1) {
    const left = a.segments[i]!
    const right = b.segments[i]!
    if (left.type !== right.type) return false
    if (left.type === 'text' && right.type === 'text') {
      if (left.text !== right.text) return false
    } else if (left.type === 'token' && right.type === 'token') {
      if (
        left.kind !== right.kind ||
        left.id !== right.id ||
        left.label !== right.label ||
        left.text !== right.text
      ) {
        return false
      }
    }
  }
  return true
}

function normalizeSegments(segments: readonly ComposerSegment[]): ComposerSegment[] {
  const normalized: ComposerSegment[] = []
  for (const segment of segments) {
    if (segment.type === 'text') {
      if (!segment.text) continue
      const previous = normalized[normalized.length - 1]
      if (previous?.type === 'text') previous.text += segment.text
      else normalized.push({ type: 'text', text: segment.text })
    } else if (segment.type === 'token') {
      normalized.push({
        type: 'token',
        kind: segment.kind,
        id: segment.id,
        label: segment.label,
        text: segment.text,
      })
    }
  }
  return normalized
}

export function serializeComposerDocument(doc: ComposerDocument): string {
  const payload: SerializedComposerDocument = {
    v: SERIALIZED_MARKER,
    segments: normalizeSegments(doc.segments),
  }
  return JSON.stringify(payload)
}

function isTokenKind(value: unknown): value is ComposerTokenKind {
  return value === 'mention' || value === 'reference' || value === 'command'
}

export function deserializeComposerDocument(raw: string | null | undefined): ComposerDocument {
  if (!raw) return EMPTY_DOC
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Partial<SerializedComposerDocument> | null
      if (parsed && parsed.v === SERIALIZED_MARKER && Array.isArray(parsed.segments)) {
        const valid: ComposerSegment[] = []
        for (const item of parsed.segments) {
          if (!item || typeof item !== 'object') continue
          if (item.type === 'text' && typeof item.text === 'string') {
            valid.push({ type: 'text', text: item.text })
          } else if (
            item.type === 'token' &&
            isTokenKind(item.kind) &&
            typeof item.id === 'string' &&
            typeof item.label === 'string' &&
            typeof item.text === 'string'
          ) {
            valid.push({
              type: 'token',
              kind: item.kind,
              id: item.id,
              label: item.label,
              text: item.text,
            })
          }
        }
        return valid.length > 0 ? { segments: normalizeSegments(valid) } : EMPTY_DOC
      }
    } catch {
      return composerDocumentFromText(raw)
    }
  }
  return composerDocumentFromText(raw)
}

export type ComposerTriggerMatch = {
  char: string
  query: string
  start: number
}

export function detectComposerTrigger(
  textBeforeCaret: string,
  triggers: readonly { char: string; allowMiddle?: boolean }[],
): ComposerTriggerMatch | null {
  if (!textBeforeCaret || triggers.length === 0) return null
  let best: ComposerTriggerMatch | null = null
  for (const trigger of triggers) {
    if (!trigger.char) continue
    const index = textBeforeCaret.lastIndexOf(trigger.char)
    if (index === -1) continue
    const query = textBeforeCaret.slice(index + trigger.char.length)
    if (/[\s\n]/.test(query)) continue
    if (!trigger.allowMiddle && index > 0) {
      const before = textBeforeCaret[index - 1]!
      if (!/[\s\n([{"'（【「]/.test(before)) continue
    }
    if (!best || index > best.start) {
      best = { char: trigger.char, query, start: index }
    }
  }
  return best
}
