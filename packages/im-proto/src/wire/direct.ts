/* Direct addresses, A2A agent cards, and pairing bundles. Isomorphic: no Node imports. */

import type {
  A2aAgentCard,
  DecodedPairingBundle,
  DecodedPairingInvite,
  ImA2aPeerExtensionParams,
  ImAddress,
  ImNodeIdentityPublic,
  PairingInviteBundle,
} from './types.js'
import {
  IM_A2A_PEER_EXTENSION_URI,
  IM_A2A_PROTOCOL_VERSION,
  IM_PAIRING_BUNDLE_PREFIX,
  IM_PAIRING_INVITE_PREFIX,
  PAIR_TOKEN_ID_PREFIX,
  decodeBase64Url,
  encodeBase64Url,
  nonEmpty,
  record,
  string,
  validNodeId,
  validPairTokenId,
  validPairTokenSecret,
  validPublicIdentity,
  validRoomActor,
  validRoomId,
  validTimestamp,
} from './types.js'
import { decoder, encoder, randomBytes, validateImNodeIdentityPublic } from './envelope.js'

export const PEER_ADDRESS_ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.@/:-]{0,127}$/
export const ADDRESS_ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,127}$/
export function validateAddress(address: ImAddress): void {
  switch (address.kind) {
    case 'node':
    case 'peer':
      if (!validNodeId(address.node_id)) throw new TypeError('invalid im node id')
      if (address.kind === 'peer' && !PEER_ADDRESS_ACTOR.test(address.actor))
        throw new TypeError('invalid peer actor')
      break
    case 'room':
      if (
        !validRoomId(address.room_id) ||
        (address.host_node_id !== undefined && !validNodeId(address.host_node_id))
      ) {
        throw new TypeError('invalid room address')
      }
      break
    case 'space':
      if (!validRoomId(address.space_id) || !validNodeId(address.host_node_id))
        throw new TypeError('invalid space address')
      break
    case 'invite':
      if (!nonEmpty(address.invite_id) || address.invite_id.includes(':'))
        throw new TypeError('invalid invite address')
      break
    case 'room_dm': {
      if (!validRoomId(address.room_id) || !validNodeId(address.host_node_id))
        throw new TypeError('invalid room DM address')
      if ('participants' in address) {
        const [first, second] = address.participants
        if (
          address.participants.length !== 2 ||
          !address.participants.every(
            ({ node_id, actor }) => validNodeId(node_id) && validRoomActor(actor),
          ) ||
          (first.node_id === second.node_id && first.actor === second.actor)
        )
          throw new TypeError('invalid room DM participants')
      } else if (
        address.actors.length !== 2 ||
        !address.actors.every((actor) => ADDRESS_ACTOR.test(actor))
      ) {
        throw new TypeError('invalid room DM address')
      }
      break
    }
    case 'control':
      break
  }
}
/** Format peer addresses and the local `node:`/`im:control` extensions. */
export function formatImAddress(address: ImAddress): string {
  validateAddress(address)
  switch (address.kind) {
    case 'node':
      return `node:${address.node_id}`
    case 'peer':
      return `peer:${address.node_id}:${address.actor}`
    case 'room':
      return `room:${address.room_id}${address.host_node_id ? `@${address.host_node_id}` : ''}`
    case 'space':
      return `space:${address.space_id}@${address.host_node_id}`
    case 'invite':
      return `invite:${address.invite_id}`
    case 'room_dm': {
      const prefix = `room_dm:${address.room_id}@${address.host_node_id}`
      if ('participants' in address) {
        const sides = address.participants
          .map(({ node_id, actor }) => `${node_id}:${encodeURIComponent(actor)}`)
          .sort()
        return `${prefix}:${sides.join(':')}`
      }
      return `${prefix}:${address.actors[0]}:${address.actors[1]}`
    }
    case 'control':
      return 'im:control'
  }
}
export function parseImAddress(value: string): ImAddress {
  if (!string(value)) throw new TypeError('invalid im address')
  if (value === 'im:control') return { kind: 'control' }
  if (value.startsWith('peer:')) {
    const actorStart = value.indexOf(':', 'peer:'.length)
    if (actorStart < 0) throw new TypeError('invalid peer address')
    const address: ImAddress = {
      kind: 'peer',
      node_id: value.slice('peer:'.length, actorStart),
      actor: value.slice(actorStart + 1),
    }
    validateAddress(address)
    return address
  }
  if (value.startsWith('node:')) {
    const node_id = value.slice('node:'.length)
    if (!validNodeId(node_id)) throw new TypeError('invalid node address')
    return { kind: 'node', node_id }
  }
  if (value.startsWith('room_dm:')) {
    const [scope, ...parts] = value.slice('room_dm:'.length).split(':')
    const [room_id, host_node_id, ...extra] = scope!.split('@')
    if (extra.length || !validRoomId(room_id) || !validNodeId(host_node_id))
      throw new TypeError('invalid room DM address')
    if (parts.length === 2) {
      const actors = parts as [string, string]
      if (actors.every((actor) => ADDRESS_ACTOR.test(actor)))
        return { kind: 'room_dm', room_id, host_node_id, actors }
    }
    if (parts.length === 4) {
      const [firstNode, firstActor, secondNode, secondActor] = parts as [
        string,
        string,
        string,
        string,
      ]
      // Percent encoding keeps Actor delimiters (including `sprite:`) out of the grammar.
      const decodeActor = (encoded: string) => {
        if (encoded.length > 128 * 9) throw new TypeError('invalid room DM participant')
        const actor = decodeURIComponent(encoded)
        if (encodeURIComponent(actor) !== encoded)
          throw new TypeError('invalid room DM participant')
        return actor
      }
      const address: ImAddress = {
        kind: 'room_dm',
        room_id,
        host_node_id,
        participants: [
          { node_id: firstNode, actor: decodeActor(firstActor) },
          { node_id: secondNode, actor: decodeActor(secondActor) },
        ],
      }
      validateAddress(address)
      return address
    }
    throw new TypeError('invalid room DM address')
  }
  if (value.startsWith('room:')) {
    const match = /^room:([a-z0-9][a-z0-9_-]{0,47})(?:@(im_[A-Za-z0-9_-]{12}))?$/.exec(value)
    if (!match) throw new TypeError('invalid room address')
    return { kind: 'room', room_id: match[1]!, ...(match[2] ? { host_node_id: match[2] } : {}) }
  }
  if (value.startsWith('space:')) {
    const match = /^space:([a-z0-9][a-z0-9_-]{0,47})@(im_[A-Za-z0-9_-]{12})$/.exec(value)
    if (!match) throw new TypeError('invalid space address')
    return { kind: 'space', space_id: match[1]!, host_node_id: match[2]! }
  }
  if (value.startsWith('invite:')) {
    const invite_id = value.slice('invite:'.length)
    const address: ImAddress = { kind: 'invite', invite_id }
    validateAddress(address)
    return address
  }
  throw new TypeError('unsupported im address scheme')
}
export function isImAddress(value: unknown): value is string {
  try {
    if (!string(value)) return false
    parseImAddress(value)
    return true
  } catch {
    return false
  }
}
export const buildImAddress = formatImAddress
export const parseImUri = parseImAddress
export async function buildImA2aAgentCard(input: {
  identity: ImNodeIdentityPublic
  name: string
  description?: string
  version?: string
  url?: string
}): Promise<A2aAgentCard> {
  const identity = await validateImNodeIdentityPublic(input.identity)
  const params: ImA2aPeerExtensionParams = { ...identity }
  return {
    name: nonEmpty(input.name) ? input.name.trim() : 'IM peer',
    description: input.description?.trim() ?? '',
    version: input.version?.trim() || '0.0.0',
    url: input.url?.trim() ?? '',
    protocolVersion: IM_A2A_PROTOCOL_VERSION,
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: IM_A2A_PEER_EXTENSION_URI,
          description: 'IM protocol peer identity and capabilities.',
          required: false,
          params: params as unknown as Record<string, unknown>,
        },
      ],
    },
    skills: [],
  }
}
export async function extractImA2aPeerExtension(
  card: unknown,
): Promise<ImA2aPeerExtensionParams | null> {
  const capabilities = record(record(card)?.['capabilities'])
  const extensions = capabilities?.['extensions']
  if (!Array.isArray(extensions)) return null
  for (const entry of extensions) {
    const extension = record(entry)
    if (extension?.['uri'] !== IM_A2A_PEER_EXTENSION_URI) continue
    const params = record(extension['params'])
    if (!params || !validPublicIdentity(params)) throw new TypeError('invalid A2A peer extension')
    return await validateImNodeIdentityPublic(params)
  }
  return null
}
export async function encodePairingBundle(
  card: A2aAgentCard,
  options: { note?: string } = {},
): Promise<string> {
  if (!record(card) || !nonEmpty(card.name)) throw new TypeError('invalid A2A card')
  return (
    IM_PAIRING_BUNDLE_PREFIX +
    encodeBase64Url(
      encoder.encode(
        JSON.stringify({ card, ...(options.note?.trim() ? { note: options.note.trim() } : {}) }),
      ),
    )
  )
}
export async function decodePairingBundle(value: string): Promise<DecodedPairingBundle> {
  const text = value.trim()
  if (!text) throw new TypeError('pairing bundle is empty')
  let parsed: Record<string, unknown> | null
  try {
    const decoded = text.startsWith(IM_PAIRING_BUNDLE_PREFIX)
      ? JSON.parse(decoder.decode(decodeBase64Url(text.slice(IM_PAIRING_BUNDLE_PREFIX.length))))
      : JSON.parse(text)
    parsed = record(decoded)
  } catch (error) {
    throw new TypeError('invalid pairing bundle', { cause: error })
  }
  if (!parsed) throw new TypeError('invalid pairing bundle')
  const cardValue = record(parsed['card']) ?? parsed
  if (!nonEmpty(cardValue['name'])) throw new TypeError('invalid A2A card')
  const card = cardValue as unknown as A2aAgentCard
  const peerExtension = await extractImA2aPeerExtension(card)
  return {
    card,
    peerExtension,
    ...(string(parsed['note']) && parsed['note'].trim() ? { note: parsed['note'].trim() } : {}),
  }
}
export const encodeImPairingBundle = encodePairingBundle
export const decodeImPairingBundle = decodePairingBundle

const MAX_PAIRING_INVITE_BYTES = 16 * 1024

export function isPairingInviteCode(value: unknown): value is string {
  return string(value) && value.trim().startsWith(IM_PAIRING_INVITE_PREFIX)
}

export function createPairingTokenId(): string {
  return `${PAIR_TOKEN_ID_PREFIX}${encodeBase64Url(randomBytes(12))}`
}

export function createPairingSecret(): string {
  return encodeBase64Url(randomBytes(32))
}

export async function encodePairingInvite(input: Omit<PairingInviteBundle, 'v'>): Promise<string> {
  if (
    !record(input) ||
    !record(input.card) ||
    !nonEmpty(input.card.name) ||
    !validPairTokenId(input.token_id) ||
    !validPairTokenSecret(input.token_secret) ||
    !validTimestamp(input.expires_at)
  ) {
    throw new TypeError('invalid pairing invite')
  }
  const peerExtension = await extractImA2aPeerExtension(input.card)
  if (!peerExtension) throw new TypeError('pairing invite card missing valid IM identity')
  const bundle: PairingInviteBundle = {
    v: 1,
    card: input.card,
    token_id: input.token_id,
    token_secret: input.token_secret,
    expires_at: input.expires_at,
  }
  const encoded = IM_PAIRING_INVITE_PREFIX + encodeBase64Url(encoder.encode(JSON.stringify(bundle)))
  if (encoder.encode(encoded).length > MAX_PAIRING_INVITE_BYTES) {
    throw new TypeError('pairing invite exceeds size limit')
  }
  return encoded
}

export async function decodePairingInvite(value: string): Promise<DecodedPairingInvite> {
  const text = string(value) ? value.trim() : ''
  if (
    !text ||
    !text.startsWith(IM_PAIRING_INVITE_PREFIX) ||
    encoder.encode(text).length > MAX_PAIRING_INVITE_BYTES
  ) {
    throw new TypeError('invalid pairing invite')
  }
  let parsed: Record<string, unknown> | null
  try {
    parsed = record(
      JSON.parse(decoder.decode(decodeBase64Url(text.slice(IM_PAIRING_INVITE_PREFIX.length)))),
    )
  } catch (error) {
    throw new TypeError('invalid pairing invite', { cause: error })
  }
  if (
    !parsed ||
    Object.keys(parsed).some(
      (key) => !['v', 'card', 'token_id', 'token_secret', 'expires_at'].includes(key),
    ) ||
    parsed['v'] !== 1 ||
    !validPairTokenId(parsed['token_id']) ||
    !validPairTokenSecret(parsed['token_secret']) ||
    !validTimestamp(parsed['expires_at'])
  ) {
    throw new TypeError('invalid pairing invite')
  }
  const cardValue = record(parsed['card'])
  if (!cardValue || !nonEmpty(cardValue['name'])) throw new TypeError('invalid A2A card')
  const card = cardValue as unknown as A2aAgentCard
  const peerExtension = await extractImA2aPeerExtension(card)
  if (!peerExtension) throw new TypeError('pairing invite does not contain a valid IM identity')
  return {
    v: 1,
    card,
    peerExtension,
    token_id: parsed['token_id'],
    token_secret: parsed['token_secret'],
    expires_at: parsed['expires_at'],
  }
}
