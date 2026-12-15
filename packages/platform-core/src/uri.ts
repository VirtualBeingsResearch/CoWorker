/**
 * Host-free canonical URIs, server functions included.
 *
 * The parser and the forms live in `canonicalUri.ts`, which imports nothing
 * of Node's and so can be read by a browser as well. What needs the
 * platform's errors is here.
 */
import { PlatformError } from './errors.js'
import {
  ROUTING_HINT_HOST,
  ROUTING_HINT_PARAM,
  formatCanonicalUri,
  parseCanonicalUri,
  type CanonicalUri,
  type ObjectUri,
  type PlatformModule,
} from './canonicalUri.js'

export * from './canonicalUri.js'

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
