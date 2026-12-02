import { createHash } from 'node:crypto'

/**
 * One relation the model asked to record with a memory write or a `relate`
 * call. `op: 'add'` (the default) makes the relation active,
 * `op: 'invalidate'` closes the matching active relation and moves it to the
 * entity's history.
 */
export interface MemoryRelationInput {
  subject: string
  predicate: string
  object: string
  /** Defaults to `add` when omitted. */
  op?: 'add' | 'invalidate'
}

/** A relation whose optional `op` has been resolved, as stores consume it. */
export interface ResolvedMemoryRelation extends MemoryRelationInput {
  op: 'add' | 'invalidate'
}

/**
 * One temporal relationship between two entities. `valid_to === null` marks
 * an active relation; an ISO timestamp marks one that was invalidated.
 */
export interface GraphEdge {
  id: string
  owner: string
  subject_id: string
  subject_name: string
  predicate: string
  object_id: string
  object_name: string
  valid_from: string
  valid_to: string | null
  source_memory_id?: string
  score?: number
}

export interface GraphQueryOptions {
  /** Namespaces to read. The engine and scoped views fill this in. */
  owners?: string[]
  query: string
  queryVector?: number[] | null
  /** Memories whose recorded relations seed the walk, usually the search hits. */
  seedMemoryIds?: string[]
  start?: string
  end?: string
  maxHops?: number
  maxEdges?: number
}

export interface GraphQueryResult {
  edges: GraphEdge[]
  memoryIds: string[]
}

/** Collapses an entity name the way every graph operation compares it. */
export function normalizeEntityName(name: string): string {
  return String(name ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** The name as it should be shown in a file or a link, without side whitespace. */
export function displayEntityName(name: string): string {
  return String(name ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * A deterministic, collision-safe id for one entity name. Latin names keep a
 * readable slug; CJK and other non-ASCII names fall back to the stable digest.
 * The digest is always part of the id, so two names that slugify alike stay
 * distinct.
 */
export function canonicalEntityId(name: string): string {
  const normalized = normalizeEntityName(name)
  if (!normalized) return ''
  const digest = createHash('sha1').update(normalized, 'utf8').digest('hex')
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return slug ? `ent_${slug}_${digest.slice(0, 8)}` : `ent_${digest.slice(0, 12)}`
}

/** The Markdown file stem and Obsidian wikilink target of one entity. */
export function entityFileSlug(name: string): string {
  return canonicalEntityId(name)
}

function parseRelationParts(parts: string[]): MemoryRelationInput | null {
  if (parts.length !== 3) return null
  const [subject, predicate, object] = parts.map((part) => part.trim())
  if (!subject || !predicate || !object) return null
  return { subject, predicate, object, op: 'add' }
}

/**
 * Parses the compact relation spelling the summarize bubble writes:
 * `"Subject | Predicate | Object"`, `"!Subject | Predicate | Object"`, and the
 * arrow forms `Subject -> Predicate -> Object` / `Subject → Predicate → Object`
 * when no pipe is present. A malformed or half-empty line returns null.
 */
export function parseRelationString(raw: string): ResolvedMemoryRelation | null {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  let op: ResolvedMemoryRelation['op'] = 'add'
  if (text.startsWith('!')) {
    op = 'invalidate'
    text = text.slice(1).trim()
    if (!text) return null
  }
  let parsed: MemoryRelationInput | null = null
  if (text.includes('|')) {
    parsed = parseRelationParts(text.split('|'))
  } else if (text.includes('->')) {
    parsed = parseRelationParts(text.split('->'))
  } else if (text.includes('→')) {
    parsed = parseRelationParts(text.split('→'))
  }
  if (!parsed) return null
  return { ...parsed, op }
}

/**
 * Normalizes one relation from a tool call or programmatic caller. Standard
 * `{ subject, predicate, object, op? }` objects are trimmed and default `op`
 * to `add`; the legacy `"Subject | Predicate | Object"` spelling is accepted
 * for backward compatibility. Empty fields and unknown ops return null.
 */
export function normalizeRelationInput(entry: unknown): ResolvedMemoryRelation | null {
  if (typeof entry === 'string') return parseRelationString(entry)
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const record = entry as Record<string, unknown>
  const subject = typeof record['subject'] === 'string' ? record['subject'].trim() : ''
  const predicate = typeof record['predicate'] === 'string' ? record['predicate'].trim() : ''
  const object = typeof record['object'] === 'string' ? record['object'].trim() : ''
  if (!subject || !predicate || !object) return null
  const opRaw = record['op']
  const op = typeof opRaw === 'string' ? opRaw.trim() : opRaw
  if (op === undefined || op === null || op === '') {
    return { subject, predicate, object, op: 'add' }
  }
  if (op !== 'add' && op !== 'invalidate') return null
  return { subject, predicate, object, op }
}

/** Normalizes a relation list, silently dropping malformed entries. */
export function normalizeRelations(entries: unknown): ResolvedMemoryRelation[] {
  if (!Array.isArray(entries)) return []
  const out: ResolvedMemoryRelation[] = []
  for (const entry of entries) {
    const relation = normalizeRelationInput(entry)
    if (relation) out.push(relation)
  }
  return out
}

function isoMillis(value: string | undefined): number | null {
  if (!value) return null
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis : null
}

/**
 * Temporal matching for a relation. Without a window only active relations
 * match. With a start or an end the relation matches when its validity
 * interval overlaps the window.
 */
export function edgeMatchesTimeWindow(
  edge: { valid_from: string; valid_to: string | null },
  start?: string,
  end?: string,
): boolean {
  const startMs = isoMillis(start)
  const endMs = isoMillis(end)
  if (startMs === null && endMs === null) return edge.valid_to === null
  const fromMs = isoMillis(edge.valid_from)
  if (endMs !== null) {
    if (fromMs === null || fromMs > endMs) return false
  }
  if (startMs !== null && edge.valid_to !== null) {
    const toMs = isoMillis(edge.valid_to)
    if (toMs === null || toMs < startMs) return false
  }
  return true
}
