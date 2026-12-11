/**
 * Host-free canonical URIs.
 *
 * Every persisted reference uses one of these forms. None of them names a host:
 * a Space keeps its identity when another host takes it over, so a stored
 * reference cannot go stale.
 *
 *   obj:<module>:<space_id>:<object_id>   an object of one of the four modules
 *   space:<space_id>                      the one `im-proto` Space
 *   project:<space_id>:<project_id>       a project container
 *   proposal:<space_id>:<proposal_id>     a change-approval proposal
 *
 * A message or a block inside an object is addressed by a `#` anchor.
 */
import { PlatformError } from './errors.js'

export const PLATFORM_MODULES = ['im', 'doc', 'work', 'drive'] as const
export type PlatformModule = (typeof PLATFORM_MODULES)[number]

export const URI_SCHEMES = ['obj', 'space', 'project', 'proposal'] as const

/** Same grammar as an `im-proto` room id, which is what a `space_id` is. */
const SPACE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/
const OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MODULE = new RegExp(`^(?:${PLATFORM_MODULES.join('|')})$`)
const ROUTING_HINT_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{2,5})?$/
export const ROUTING_HINT_PARAM = 'via'

export type UriAnchor = { kind: 'message'; seq: number } | { kind: 'block'; block_id: string }

export interface ObjectUri {
  kind: 'object'
  module: PlatformModule
  space_id: string
  object_id: string
  anchor?: UriAnchor
}
export interface SpaceUri {
  kind: 'space'
  space_id: string
}
export interface ProjectUri {
  kind: 'project'
  space_id: string
  project_id: string
}
export interface ProposalUri {
  kind: 'proposal'
  space_id: string
  proposal_id: string
}
export type CanonicalUri = ObjectUri | SpaceUri | ProjectUri | ProposalUri

const INVALID: unique symbol = Symbol('invalid')

function splitAnchor(body: string): { body: string; anchor?: UriAnchor } | typeof INVALID {
  const hash = body.lastIndexOf('#')
  if (hash < 0) return { body, anchor: undefined }
  const fragment = body.slice(hash + 1)
  const message = /^msg_(\d{1,15})$/.exec(fragment)
  if (message) {
    const seq = Number(message[1])
    return seq < 1 ? INVALID : { body: body.slice(0, hash), anchor: { kind: 'message', seq } }
  }
  const block = /^blk_([A-Za-z0-9_-]{1,40})$/.exec(fragment)
  if (block) {
    return {
      body: body.slice(0, hash),
      anchor: { kind: 'block', block_id: `blk_${block[1]}` },
    }
  }
  return INVALID
}

/**
 * Parses a canonical URI, with or without a `?via=<host>` routing hint. Returns
 * `null` for anything else: another module, an id with other characters, or an
 * address that carries a host.
 */
export function parseCanonicalUri(raw: string): CanonicalUri | null {
  if (typeof raw !== 'string' || raw.length > 256) return null
  const query = raw.indexOf('?')
  const body = query < 0 ? raw : raw.slice(0, query)
  const colon = body.indexOf(':')
  if (colon < 1) return null
  const scheme = body.slice(0, colon)
  const rest = body.slice(colon + 1)
  switch (scheme) {
    case 'obj': {
      const parts = rest.split(':')
      if (parts.length !== 3) return null
      const [module, spaceId, objectId] = parts as [string, string, string]
      if (!MODULE.test(module)) return null
      const tail = splitAnchor(objectId)
      if (tail === INVALID) return null
      if (!SPACE_ID.test(spaceId) || !OBJECT_ID.test(tail.body)) return null
      return {
        kind: 'object',
        module: module as PlatformModule,
        space_id: spaceId,
        object_id: tail.body,
        ...(tail.anchor ? { anchor: tail.anchor } : {}),
      }
    }
    case 'space':
      return SPACE_ID.test(rest) ? { kind: 'space', space_id: rest } : null
    case 'project':
    case 'proposal': {
      const [spaceId, resourceId, extra] = rest.split(':')
      // A missing part must not reach the pattern: it would be read as its name.
      if (extra !== undefined || resourceId === undefined) return null
      if (!SPACE_ID.test(spaceId!) || !OBJECT_ID.test(resourceId)) return null
      return scheme === 'project'
        ? { kind: 'project', space_id: spaceId!, project_id: resourceId! }
        : { kind: 'proposal', space_id: spaceId!, proposal_id: resourceId! }
    }
    default:
      return null
  }
}

/** The canonical form of a URI, without any routing hint. */
export function formatCanonicalUri(uri: CanonicalUri): string {
  switch (uri.kind) {
    case 'object':
      return `obj:${uri.module}:${uri.space_id}:${uri.object_id}`
    case 'space':
      return `space:${uri.space_id}`
    case 'project':
      return `project:${uri.space_id}:${uri.project_id}`
    default:
      return `proposal:${uri.space_id}:${uri.proposal_id}`
  }
}

/** Parses a canonical URI, or rejects the request with `invalid_params`. */
export function requireCanonicalUri(raw: string, parameter = 'uri'): CanonicalUri {
  const uri = parseCanonicalUri(raw)
  if (!uri) throw PlatformError.invalid(parameter, 'not_a_canonical_uri')
  return uri
}

export function objectUri(module: PlatformModule, spaceId: string, objectId: string): string {
  return formatCanonicalUri({ kind: 'object', module, space_id: spaceId, object_id: objectId })
}
export function spaceUri(spaceId: string): string {
  return formatCanonicalUri({ kind: 'space', space_id: spaceId })
}
export function projectUri(spaceId: string, projectId: string): string {
  return formatCanonicalUri({ kind: 'project', space_id: spaceId, project_id: projectId })
}
export function proposalUri(spaceId: string, proposalId: string): string {
  return formatCanonicalUri({ kind: 'proposal', space_id: spaceId, proposal_id: proposalId })
}

export function parseObjectUri(raw: string): ObjectUri | null {
  const uri = parseCanonicalUri(raw)
  return uri?.kind === 'object' ? uri : null
}

/** The Space a canonical URI belongs to, or `null` when the address is not canonical. */
export function spaceIdOf(raw: string): string | null {
  return parseCanonicalUri(raw)?.space_id ?? null
}

/** Whether the address is canonical and free of any routing hint, as stored references must be. */
export function isHostFreeUri(raw: string): boolean {
  const uri = parseCanonicalUri(raw)
  return uri !== null && raw === formatCanonicalUri(uri) + anchorSuffix(uri)
}

function anchorSuffix(uri: CanonicalUri): string {
  if (uri.kind !== 'object' || !uri.anchor) return ''
  return uri.anchor.kind === 'message' ? `#msg_${uri.anchor.seq}` : `#${uri.anchor.block_id}`
}

/** A share link: the canonical URI plus the host that served it when it was copied. */
export function withRoutingHint(uri: string, host: string): string {
  if (!isHostFreeUri(uri)) throw PlatformError.invalid('uri', 'not_a_canonical_uri')
  if (!ROUTING_HINT_HOST.test(host)) throw PlatformError.invalid('host', 'invalid_host')
  return `${uri}?${ROUTING_HINT_PARAM}=${encodeURIComponent(host)}`
}

/** The host a share link named, or `null`. It is a hint for the client and is never stored. */
export function routingHintOf(raw: string): string | null {
  const query = raw.indexOf('?')
  if (query < 0) return null
  return new URLSearchParams(raw.slice(query + 1)).get(ROUTING_HINT_PARAM)
}

/** The canonical URI behind a share link, with the routing hint removed. */
export function withoutRoutingHint(raw: string): string {
  const query = raw.indexOf('?')
  return query < 0 ? raw : raw.slice(0, query)
}
