/*
 * The platform's addresses, read as `uri.ts` writes them: nothing here has a
 * host in it, so an address reads the same on every host and after a move.
 *
 *   space:<space_id>
 *   project:<space_id>:<project_id>
 *   proposal:<space_id>:<proposal_id>
 *   obj:<module>:<space_id>:<object_id>
 */

export const MODULES = ['im', 'doc', 'work', 'drive'] as const
export type Module = (typeof MODULES)[number]

export interface Address {
  kind: 'space' | 'object' | 'project' | 'proposal'
  space_id: string
  module?: Module
  object_id?: string
  project_id?: string
  proposal_id?: string
}

const isModule = (value: string): value is Module => (MODULES as readonly string[]).includes(value)

/** One part of an address as it is written: letters, digits, and `_ . @ -`. */
const PART = /^[A-Za-z0-9_.@-]{1,128}$/

/** What an address names, or `null` for anything that is not one. */
export function parseUri(uri: string): Address | null {
  const parts = uri.split(':')
  const [head, second] = parts
  if (!head || parts.length < 2) return null
  if (head === 'space')
    return parts.length === 2 && !!second ? { kind: 'space', space_id: second } : null
  if (!second || !PART.test(second)) return null
  if (head === 'project' || head === 'proposal') {
    const id = parts[2]
    return parts.length === 3 && id
      ? { kind: head, space_id: second, [head === 'project' ? 'project_id' : 'proposal_id']: id }
      : null
  }
  if (head === 'obj') {
    // `obj:<module>:<space_id>:<object_id>`
    const spaceId = parts[2]
    const id = parts[3]
    return parts.length === 4 && isModule(second) && !!spaceId && PART.test(spaceId) && !!id
      ? { kind: 'object', space_id: spaceId, module: second, object_id: id }
      : null
  }
  return null
}

export const spaceUri = (spaceId: string): string => `space:${spaceId}`
export const objectUri = (module: Module, spaceId: string, objectId: string): string =>
  `obj:${module}:${spaceId}:${objectId}`
export const projectUri = (spaceId: string, projectId: string): string =>
  `project:${spaceId}:${projectId}`

/** The id of the Space an address is in, or `null`. */
export const spaceOf = (uri: string): string | null => parseUri(uri)?.space_id ?? null

const OBJECT_URI_CANDIDATE = /\bobj:(?:im|doc|work|drive):[A-Za-z0-9_.@-]+:[A-Za-z0-9_.@-]+/g

/**
 * Extracts unique valid canonical object URIs mentioned in free text (such as
 * a chat message), trimming trailing sentence punctuation and capping count.
 */
export function extractObjectUris(text: string, max = 10): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of text.matchAll(OBJECT_URI_CANDIDATE)) {
    const cleaned = match[0].replace(/[.,;:!?)]+$/, '')
    const parsed = parseUri(cleaned)
    if (!parsed || parsed.kind !== 'object') continue
    if (seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= max) break
  }
  return out
}
