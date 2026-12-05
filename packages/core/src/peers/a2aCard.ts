import { tr } from '@coworker/i18n'
import type { NodeIdentity } from './nodeIdentity.js'
import { deriveNodeIdFromPublicKey } from './nodeIdentity.js'

/** Extension URI that identifies CoWorker F2F peer metadata inside an A2A card. */
export const COWORKER_A2A_PEER_EXTENSION_URI = 'urn:coworker:a2a:peer:v1'

export const COWORKER_A2A_PROTOCOL_VERSION = '0.3.0'
export const COWORKER_PAIRING_BUNDLE_PREFIX = 'coworker-card:v1:'
export const COWORKER_PEER_STREAM_PATH = '/api/peer/stream'
export const COWORKER_A2A_ENDPOINT_PATH = '/a2a'

/** One addressable actor advertised by this node to a trusted peer. */
export interface CoworkerPeerActor {
  /** `main` or `sprite:<id>`. */
  id: string
  name: string
  kind: 'main' | 'sprite'
  role?: string
  status?: string
}

export interface CoworkerPeerEndpoints {
  direct_urls: string[]
  relay_url?: string
}

/** Parameters of the `urn:coworker:a2a:peer:v1` card extension. */
export interface CoworkerPeerExtensionParams {
  node_id: string
  public_key: string
  endpoints: CoworkerPeerEndpoints
  peer_stream: string
  a2a_endpoint: string
  actors?: CoworkerPeerActor[]
}

export interface A2aAgentCardExtension {
  uri: string
  description?: string
  required?: boolean
  params?: Record<string, unknown>
}

export interface A2aAgentCard {
  name: string
  description: string
  version: string
  url: string
  protocolVersion: string
  defaultInputModes: string[]
  defaultOutputModes: string[]
  capabilities: {
    streaming: boolean
    pushNotifications: boolean
    stateTransitionHistory: boolean
    extensions?: A2aAgentCardExtension[]
  }
  securitySchemes?: Record<string, unknown>
  /** ALWAYS an empty array: internal tools and skills are never advertised. */
  skills: Array<Record<string, unknown>>
}

export interface BuildCoworkerAgentCardInput {
  identity: NodeIdentity
  displayName: string
  description?: string
  version: string
  baseUrl?: string
  directUrls?: string[]
  relayUrl?: string
  includePeerActors?: boolean
  mainName?: string
  exposedSprites?: Array<{ id: string; name: string; role?: string; status?: string }>
}

export interface DecodedPairingBundle {
  card: A2aAgentCard
  peerExtension: CoworkerPeerExtensionParams | null
  note?: string
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = cleanString(item)
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

function uniqueSprites(
  sprites: Array<{ id: string; name: string; role?: string; status?: string }> | undefined,
): Array<{ id: string; name: string; role?: string; status?: string }> {
  const out: Array<{ id: string; name: string; role?: string; status?: string }> = []
  const seen = new Set<string>()
  for (const sprite of sprites ?? []) {
    const id = cleanString(sprite?.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      name: cleanString(sprite.name) || id,
      ...(cleanString(sprite.role) ? { role: cleanString(sprite.role) } : {}),
      ...(cleanString(sprite.status) ? { status: cleanString(sprite.status) } : {}),
    })
  }
  return out
}

/**
 * Build the privacy-minimal A2A Agent Card of this node.
 *
 * `skills` is always empty. The CoWorker extension carries cryptographic
 * identity and endpoints; private sprites are included only when the caller
 * explicitly asks for actors (a trusted peer card, never the public well-known
 * card).
 */
export function buildCoworkerAgentCard(input: BuildCoworkerAgentCardInput): A2aAgentCard {
  const directUrls = input.directUrls
    ? stringArray(input.directUrls)
    : cleanString(input.baseUrl)
      ? [cleanString(input.baseUrl)]
      : []
  const relayUrl = cleanString(input.relayUrl)
  const url = cleanString(input.baseUrl) || directUrls[0] || relayUrl || ''
  const mainName = cleanString(input.mainName) || cleanString(input.displayName) || 'main'
  const actors: CoworkerPeerActor[] = []
  if (input.includePeerActors) {
    actors.push({ id: 'main', name: mainName, kind: 'main' })
    for (const sprite of uniqueSprites(input.exposedSprites)) {
      actors.push({
        id: `sprite:${sprite.id}`,
        name: sprite.name,
        kind: 'sprite',
        ...(sprite.role ? { role: sprite.role } : {}),
        ...(sprite.status ? { status: sprite.status } : {}),
      })
    }
  }
  const extensionParams: CoworkerPeerExtensionParams = {
    node_id: input.identity.node_id,
    public_key: input.identity.public_key,
    endpoints: {
      direct_urls: directUrls,
      ...(relayUrl ? { relay_url: relayUrl } : {}),
    },
    peer_stream: COWORKER_PEER_STREAM_PATH,
    a2a_endpoint: COWORKER_A2A_ENDPOINT_PATH,
    ...(input.includePeerActors ? { actors } : {}),
  }
  return {
    name: cleanString(input.displayName) || 'CoWorker',
    description: cleanString(input.description) || tr('peer.card_description_default'),
    version: cleanString(input.version) || '0.0.0',
    url,
    protocolVersion: COWORKER_A2A_PROTOCOL_VERSION,
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: COWORKER_A2A_PEER_EXTENSION_URI,
          description: 'CoWorker F2F peer identity and endpoints.',
          required: false,
          params: extensionParams as unknown as Record<string, unknown>,
        },
      ],
    },
    skills: [],
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseCard(value: unknown): A2aAgentCard {
  const record = asRecord(value)
  if (!record) throw new Error(tr('peer.card_invalid', { detail: 'not an object' }))
  const name = cleanString(record['name'])
  if (!name) throw new Error(tr('peer.card_invalid', { detail: tr('peer.card_name_required') }))
  const url = cleanString(record['url'])
  const capabilities = asRecord(record['capabilities']) ?? {}
  const rawExtensions = Array.isArray(capabilities['extensions']) ? capabilities['extensions'] : []
  const extensions: A2aAgentCardExtension[] = []
  for (const item of rawExtensions) {
    const extension = asRecord(item)
    if (!extension) continue
    const uri = cleanString(extension['uri'])
    if (!uri) continue
    extensions.push({
      uri,
      ...(cleanString(extension['description'])
        ? { description: cleanString(extension['description']) }
        : {}),
      ...(extension['required'] !== undefined ? { required: Boolean(extension['required']) } : {}),
      ...(asRecord(extension['params']) ? { params: asRecord(extension['params'])! } : {}),
    })
  }
  const skills = Array.isArray(record['skills'])
    ? record['skills'].filter((item) => asRecord(item))
    : []
  return {
    name,
    description: cleanString(record['description']),
    version: cleanString(record['version']) || '0.0.0',
    url,
    protocolVersion: cleanString(record['protocolVersion']) || COWORKER_A2A_PROTOCOL_VERSION,
    defaultInputModes: stringArray(record['defaultInputModes']),
    defaultOutputModes: stringArray(record['defaultOutputModes']),
    capabilities: {
      streaming: Boolean(capabilities['streaming']),
      pushNotifications: Boolean(capabilities['pushNotifications']),
      stateTransitionHistory: Boolean(capabilities['stateTransitionHistory']),
      ...(extensions.length > 0 ? { extensions } : {}),
    },
    ...(asRecord(record['securitySchemes'])
      ? { securitySchemes: asRecord(record['securitySchemes'])! }
      : {}),
    // A pasted external card may advertise skills; CoWorker only ever stores
    // this metadata for display and never forwards it into its own card.
    skills: skills as Array<Record<string, unknown>>,
  }
}

/** Extract the CoWorker peer extension from any standard A2A card. */
export function extractPeerExtension(card: A2aAgentCard): CoworkerPeerExtensionParams | null {
  for (const extension of card.capabilities.extensions ?? []) {
    if (extension.uri !== COWORKER_A2A_PEER_EXTENSION_URI) continue
    const params = asRecord(extension.params)
    if (!params) {
      throw new Error(tr('peer.card_invalid', { detail: 'missing peer extension params' }))
    }
    const nodeId = cleanString(params['node_id'])
    const publicKey = cleanString(params['public_key'])
    if (!nodeId || !publicKey) {
      throw new Error(tr('peer.card_invalid', { detail: 'missing node_id or public_key' }))
    }
    // The node id must be derived from the advertised key. A card that claims
    // a different identity is unusable and must not be trusted.
    let derived: string
    try {
      derived = deriveNodeIdFromPublicKey(publicKey)
    } catch (err) {
      throw new Error(
        tr('peer.card_invalid', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
    if (derived !== nodeId) {
      throw new Error(tr('peer.node_id_mismatch', { node_id: nodeId }))
    }
    const endpoints = asRecord(params['endpoints']) ?? {}
    return {
      node_id: nodeId,
      public_key: publicKey,
      endpoints: {
        direct_urls: stringArray(endpoints['direct_urls']),
        ...(cleanString(endpoints['relay_url'])
          ? { relay_url: cleanString(endpoints['relay_url']) }
          : {}),
      },
      peer_stream: cleanString(params['peer_stream']) || COWORKER_PEER_STREAM_PATH,
      a2a_endpoint: cleanString(params['a2a_endpoint']) || COWORKER_A2A_ENDPOINT_PATH,
      ...(Array.isArray(params['actors'])
        ? {
            actors: params['actors']
              .map((item) => asRecord(item))
              .filter((item): item is Record<string, unknown> => Boolean(item))
              .map((actor) => ({
                id: cleanString(actor['id']),
                name: cleanString(actor['name']),
                kind: actor['kind'] === 'main' ? ('main' as const) : ('sprite' as const),
                ...(cleanString(actor['role']) ? { role: cleanString(actor['role']) } : {}),
                ...(cleanString(actor['status']) ? { status: cleanString(actor['status']) } : {}),
              }))
              .filter((actor) => actor.id && actor.name),
          }
        : {}),
    }
  }
  return null
}

/** Encode a card (plus an optional human note) as an out-of-band pairing string. */
export function encodePairingBundle(card: A2aAgentCard, options: { note?: string } = {}): string {
  const note = cleanString(options.note)
  const payload = JSON.stringify({ card, ...(note ? { note } : {}) })
  return `${COWORKER_PAIRING_BUNDLE_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`
}

/**
 * Decode a pairing bundle, or a raw standard A2A Agent Card JSON document.
 *
 * Accepting a raw card is what lets a human paste a card from any external A2A
 * implementation; such a card has no CoWorker extension and is treated as an
 * `external_a2a` peer.
 */
export function decodePairingBundle(raw: string): DecodedPairingBundle {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) throw new Error(tr('peer.pairing_bundle_invalid', { detail: 'empty' }))
  let parsed: unknown
  if (text.startsWith(COWORKER_PAIRING_BUNDLE_PREFIX)) {
    try {
      parsed = JSON.parse(
        Buffer.from(text.slice(COWORKER_PAIRING_BUNDLE_PREFIX.length), 'base64url').toString(
          'utf8',
        ),
      )
    } catch (err) {
      throw new Error(
        tr('peer.pairing_bundle_invalid', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
  } else {
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(
        tr('peer.pairing_bundle_invalid', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
  }
  const record = asRecord(parsed)
  if (!record) throw new Error(tr('peer.pairing_bundle_invalid', { detail: 'not an object' }))
  const cardValue = asRecord(record['card']) ? record['card'] : record
  const card = parseCard(cardValue)
  const note = cleanString(record['note']) || undefined
  return {
    card,
    peerExtension: extractPeerExtension(card),
    ...(note ? { note } : {}),
  }
}

/** Whether a card still exposes CoWorker's peer extension. */
export function isCoworkerPeerCard(card: A2aAgentCard): boolean {
  try {
    return extractPeerExtension(card) !== null
  } catch {
    return false
  }
}
