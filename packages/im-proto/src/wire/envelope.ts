/* Signed envelopes, hop chain, identity primitives, encryption, and host-signed tickets. Isomorphic: Web Crypto only. */

import type {
  CreateImNodeIdentityOptions,
  CreatePeerRelayFrameOptions,
  EncryptedIdentityBundle,
  EncryptedPayload,
  EncryptedRecipientKey,
  EnvelopeEncryptionContext,
  ImNodeIdentity,
  ImNodeIdentityPublic,
  PeerEnvelope,
  PeerEnvelopeDraft,
  PeerEventType,
  PeerRelayFrame,
  SignedEnvelope,
  SignedHop,
  SignedInviteTicket,
  VerifyEnvelopeOptions,
} from './types.js'
import {
  ENCRYPTION_CIPHER,
  ENCRYPTION_KEY_BINDING_DOMAIN,
  EVENT_ID_PREFIX,
  IM_NODE_ID_PATTERN,
  IM_NODE_ID_PREFIX,
  PAIRING_HOP_DOMAIN,
  PAIRING_VERIFIER_DOMAIN,
  PEER_ENVELOPE_DOMAIN,
  PEER_EVENT_TYPES,
  PEER_HOP_DOMAIN,
  PEER_STREAM_DOMAIN,
  decodeBase64Url,
  encodeBase64Url,
  isEncryptedPayload,
  isImNodeReachability,
  isNodeCapabilities,
  nonEmpty,
  record,
  signatureIsValid,
  string,
  stringArray,
  targetNodeIdsMatchRecipientIds,
  validEventId,
  validNodeId,
  validPairTokenId,
  validPairTokenSecret,
  validPublicIdentity,
  validRoomId,
  validTimestamp,
  validatePeerRelayFrame,
} from './types.js'
import { validateInviteTicket, validatePeerEventPayload } from './rooms.js'

export const encoder = new TextEncoder()
export const decoder = new TextDecoder('utf-8', { fatal: true })
export const IDENTITY_PREFIX = 'im-id:v1:'
export const IDENTITY_SCRYPT = { n: 16_384, r: 8, p: 1 } as const

export function cryptoApi() {
  const value = globalThis.crypto
  if (!value?.subtle || !value.getRandomValues) throw new Error('Web Crypto is unavailable')
  return value
}
export type WebCryptoKey = Awaited<ReturnType<ReturnType<typeof cryptoApi>['subtle']['importKey']>>
export type WebCryptoKeyPair = { publicKey: WebCryptoKey; privateKey: WebCryptoKey }
export type DeriveBitsParams = Parameters<ReturnType<typeof cryptoApi>['subtle']['deriveBits']>[0]
export function ab(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer as ArrayBuffer
}
export function fromAb(value: ArrayBuffer): Uint8Array {
  return new Uint8Array(value)
}
export function randomBytes(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 1 || length > 65_536)
    throw new RangeError('invalid random byte count')
  const output = new Uint8Array(length)
  cryptoApi().getRandomValues(output)
  return output
}

export function canonicalValue(value: unknown, active = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('wire values cannot contain non-finite numbers')
    return value
  }
  if (Array.isArray(value)) {
    if (active.has(value)) throw new TypeError('cyclic wire value')
    active.add(value)
    const result = value.map((item) => canonicalValue(item, active))
    active.delete(value)
    return result
  }
  if (typeof value === 'object' && value !== null) {
    if (active.has(value)) throw new TypeError('cyclic wire value')
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError('wire objects must be plain objects')
    active.add(value)
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) throw new TypeError('wire values cannot contain undefined')
      result[key] = canonicalValue(item, active)
    }
    active.delete(value)
    return result
  }
  throw new TypeError('wire values must be JSON data')
}
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}
export async function sha256(value: Uint8Array): Promise<Uint8Array> {
  return fromAb(await cryptoApi().subtle.digest('SHA-256', ab(value)))
}
export async function sha256Hex(value: Uint8Array): Promise<string> {
  return [...(await sha256(value))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
export async function digestText(value: string): Promise<string> {
  return encodeBase64Url(await sha256(encoder.encode(value)))
}

export async function deriveImNodeId(publicKey: string | Uint8Array): Promise<string> {
  const raw = typeof publicKey === 'string' ? decodeBase64Url(publicKey) : publicKey
  if (raw.length !== 32) throw new TypeError('Ed25519 public keys must be 32 bytes')
  return `${IM_NODE_ID_PREFIX}${encodeBase64Url((await sha256(raw)).subarray(0, 9))}`
}
export const deriveNodeId = deriveImNodeId

export function createPeerEventId(): string {
  return `${EVENT_ID_PREFIX}${encodeBase64Url(randomBytes(16))}`
}
export const createEventId = createPeerEventId

export function getEncryptionKeyBindingMessage(
  identity: Pick<ImNodeIdentityPublic, 'node_id' | 'enc_public_key' | 'enc_key_epoch'>,
): Uint8Array {
  return encoder.encode(
    `${ENCRYPTION_KEY_BINDING_DOMAIN}\n${identity.node_id}\n${identity.enc_public_key}\n${identity.enc_key_epoch}`,
  )
}

export async function createImNodeIdentity(
  options: CreateImNodeIdentityOptions = {},
): Promise<ImNodeIdentity> {
  const subtle = cryptoApi().subtle
  const signing = (await subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as unknown as WebCryptoKeyPair
  const agreement = (await subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as WebCryptoKeyPair
  const edPublic = fromAb(await subtle.exportKey('raw', signing.publicKey))
  const xPublic = fromAb(await subtle.exportKey('raw', agreement.publicKey))
  const capabilities = options.capabilities ?? { participant: true, relay: false, host: false }
  if (!isNodeCapabilities(capabilities)) throw new TypeError('invalid node capabilities')
  const endpoints = options.endpoints ? [...options.endpoints] : undefined
  const actors = options.actors ? [...options.actors] : undefined
  const reachability = options.reachability
  if ((endpoints && !stringArray(endpoints)) || (actors && !stringArray(actors))) {
    throw new TypeError('identity endpoints and actors must be string arrays')
  }
  if (reachability !== undefined && !isImNodeReachability(reachability)) {
    throw new TypeError('invalid node reachability')
  }
  const enc_key_epoch = options.enc_key_epoch ?? 1
  if (!Number.isSafeInteger(enc_key_epoch) || enc_key_epoch < 1)
    throw new TypeError('invalid encryption key epoch')
  const publicIdentity: ImNodeIdentityPublic = {
    node_id: await deriveImNodeId(edPublic),
    public_key: encodeBase64Url(edPublic),
    enc_public_key: encodeBase64Url(xPublic),
    enc_key_epoch,
    enc_key_binding: '',
    capabilities,
    ...(endpoints ? { endpoints } : {}),
    ...(actors ? { actors } : {}),
    ...(reachability ? { reachability } : {}),
  }
  const binding = await subtle.sign(
    { name: 'Ed25519' },
    signing.privateKey,
    ab(getEncryptionKeyBindingMessage(publicIdentity)),
  )
  return {
    ...publicIdentity,
    enc_key_binding: encodeBase64Url(fromAb(binding)),
    private_key: encodeBase64Url(fromAb(await subtle.exportKey('pkcs8', signing.privateKey))),
    enc_private_key: encodeBase64Url(fromAb(await subtle.exportKey('pkcs8', agreement.privateKey))),
  }
}

export function publicImIdentity(identity: ImNodeIdentityPublic): ImNodeIdentityPublic {
  const { node_id, public_key, enc_public_key, enc_key_epoch, enc_key_binding, capabilities } =
    identity
  return {
    node_id,
    public_key,
    enc_public_key,
    enc_key_epoch,
    enc_key_binding,
    capabilities: {
      participant: capabilities.participant,
      relay: capabilities.relay,
      host: capabilities.host,
    },
    ...(identity.endpoints ? { endpoints: [...identity.endpoints] } : {}),
    ...(identity.actors ? { actors: [...identity.actors] } : {}),
    ...(identity.reachability ? { reachability: identity.reachability } : {}),
  }
}

/** Validates the node ID and encryption-key binding; role/discovery metadata remains advisory. */
export async function validateImNodeIdentityPublic(value: unknown): Promise<ImNodeIdentityPublic> {
  if (!validPublicIdentity(value)) throw new TypeError('invalid public node identity')
  if ((await deriveImNodeId(value.public_key)) !== value.node_id)
    throw new TypeError('node id is not bound to Ed25519 public key')
  const validBinding = await cryptoApi().subtle.verify(
    { name: 'Ed25519' },
    await importEdPublic(value.public_key),
    ab(decodeBase64Url(value.enc_key_binding)),
    ab(getEncryptionKeyBindingMessage(value)),
  )
  if (!validBinding) throw new TypeError('encryption key binding is invalid')
  return publicImIdentity(value)
}
export async function importEdPublic(value: string): Promise<WebCryptoKey> {
  const raw = decodeBase64Url(value)
  if (raw.length !== 32) throw new TypeError('Ed25519 public keys must be 32 bytes')
  return await cryptoApi().subtle.importKey('raw', ab(raw), { name: 'Ed25519' }, false, ['verify'])
}
export async function importEdPrivate(value: string): Promise<WebCryptoKey> {
  return await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(value)),
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
}
export async function importXPublic(value: string): Promise<WebCryptoKey> {
  const raw = decodeBase64Url(value)
  if (raw.length !== 32) throw new TypeError('X25519 public keys must be 32 bytes')
  return await cryptoApi().subtle.importKey('raw', ab(raw), { name: 'X25519' }, false, [])
}
export async function importXPrivate(value: string): Promise<WebCryptoKey> {
  return await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(value)),
    { name: 'X25519' },
    false,
    ['deriveBits'],
  )
}
export async function rawPublicFromPrivate(
  privateKey: string,
  algorithm: 'Ed25519' | 'X25519',
): Promise<string> {
  const key = await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(privateKey)),
    { name: algorithm },
    true,
    algorithm === 'Ed25519' ? ['sign'] : ['deriveBits'],
  )
  const jwk = await cryptoApi().subtle.exportKey('jwk', key)
  if (!jwk.x) throw new TypeError('private key does not expose a public component')
  return encodeBase64Url(decodeBase64Url(jwk.x))
}

export async function validatePrivateIdentity(value: unknown): Promise<ImNodeIdentity> {
  const item = record(value)
  if (!item || !string(item['private_key']) || !string(item['enc_private_key'])) {
    throw new TypeError('invalid private node identity')
  }
  await validateImNodeIdentityPublic(item)
  const [edPublic, xPublic] = await Promise.all([
    rawPublicFromPrivate(item['private_key'], 'Ed25519'),
    rawPublicFromPrivate(item['enc_private_key'], 'X25519'),
  ])
  if (edPublic !== item['public_key'] || xPublic !== item['enc_public_key']) {
    throw new TypeError('private and public identity keys do not match')
  }
  return item as unknown as ImNodeIdentity
}

export const MAX_HOP_SKEW_MS = 5 * 60 * 1000
export const MAX_ENVELOPE_AGE_MS = 24 * 60 * 60 * 1000

export function isPeerDraft(value: unknown): value is PeerEnvelopeDraft {
  const item = record(value)
  if (
    !item ||
    Object.keys(item).some(
      (key) =>
        !['protocol_version', 'event_id', 'from_node_id', 'timestamp', 'type', 'payload'].includes(
          key,
        ),
    )
  ) {
    return false
  }
  return (
    item['protocol_version'] === 1 &&
    validEventId(item['event_id']) &&
    string(item['from_node_id']) &&
    IM_NODE_ID_PATTERN.test(item['from_node_id']) &&
    string(item['timestamp']) &&
    validTimestamp(item['timestamp']) &&
    string(item['type']) &&
    (PEER_EVENT_TYPES as readonly string[]).includes(item['type']) &&
    item['payload'] !== undefined &&
    validatePeerEventPayload(item['type'] as PeerEventType, item['payload'])
  )
}

export function isPeerEnvelopeInternal(value: unknown): value is SignedEnvelope {
  const item = record(value)
  if (
    !item ||
    Object.keys(item).some(
      (key) =>
        ![
          'protocol_version',
          'event_id',
          'from_node_id',
          'timestamp',
          'type',
          'payload',
          'signature',
        ].includes(key),
    )
  ) {
    return false
  }
  return Boolean(
    isPeerDraft({
      protocol_version: item['protocol_version'],
      event_id: item['event_id'],
      from_node_id: item['from_node_id'],
      timestamp: item['timestamp'],
      type: item['type'],
      payload: item['payload'],
    }) && signatureIsValid(item['signature']),
  )
}
export async function envelopeSigningText(draft: PeerEnvelopeDraft): Promise<string> {
  const payloadHash = await sha256Hex(encoder.encode(canonicalJson(draft.payload)))
  return [
    PEER_ENVELOPE_DOMAIN,
    draft.protocol_version,
    draft.event_id,
    draft.from_node_id,
    draft.timestamp,
    draft.type,
    payloadHash,
  ].join('\n')
}
export async function signEnvelope<T>(
  draft: PeerEnvelopeDraft<T>,
  identity: ImNodeIdentity,
): Promise<SignedEnvelope<T>> {
  await validatePrivateIdentity(identity)
  if ((await deriveImNodeId(identity.public_key)) !== draft.from_node_id)
    throw new TypeError('envelope node id does not match signing identity')
  if (!isPeerDraft(draft)) throw new TypeError('invalid peer envelope draft')
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode(await envelopeSigningText(draft))),
  )
  return { ...draft, signature: encodeBase64Url(fromAb(signature)) }
}
export const signPeerEnvelope = signEnvelope
export async function verifyEnvelope(
  value: unknown,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (!isPeerEnvelopeInternal(value)) return false
    const keyValue =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if ((await deriveImNodeId(keyValue)) !== value.from_node_id) return false
    const timestamp = Date.parse(value.timestamp)
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxAge = Math.max(0, Number(options.maxAgeMs ?? MAX_ENVELOPE_AGE_MS))
    const maxFutureSkew = Math.max(
      0,
      Number(options.maxFutureSkewMs ?? options.maxSkewMs ?? MAX_HOP_SKEW_MS),
    )
    if (now - timestamp > maxAge || timestamp - now > maxFutureSkew) return false
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(keyValue),
      ab(decodeBase64Url(value.signature)),
      ab(encoder.encode(await envelopeSigningText(value))),
    )
  } catch {
    return false
  }
}
export const verifyPeerEnvelope = verifyEnvelope
export function isPeerEnvelope(value: unknown): value is PeerEnvelope {
  return isPeerEnvelopeInternal(value)
}
export const isSignedEnvelope = isPeerEnvelope
export function validatePeerEnvelope(value: unknown): PeerEnvelope {
  if (!isPeerEnvelope(value)) throw new TypeError('invalid peer envelope or event payload')
  return value
}
export function validatePeerEnvelopeDraft(value: unknown): PeerEnvelopeDraft {
  if (!isPeerDraft(value)) throw new TypeError('invalid peer envelope draft or event payload')
  return value
}

export async function signHop(
  envelope: SignedEnvelope,
  identity: ImNodeIdentity,
  previousHop?: SignedHop,
  timestamp = new Date().toISOString(),
): Promise<SignedHop> {
  if (!isPeerEnvelope(envelope)) throw new TypeError('invalid signed envelope')
  if (!validTimestamp(timestamp)) throw new TypeError('invalid hop timestamp')
  await validatePrivateIdentity(identity)
  const envelopeHash = await digestText(canonicalJson(envelope))
  const previousHash = previousHop ? await digestText(canonicalJson(previousHop)) : undefined
  const draft = {
    signer_node_id: identity.node_id,
    timestamp,
    envelope_hash: envelopeHash,
    ...(previousHash ? { previous_hop_hash: previousHash } : {}),
  }
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode([PEER_HOP_DOMAIN, canonicalJson(draft)].join('\n'))),
  )
  return { ...draft, signature: encodeBase64Url(fromAb(signature)) }
}
export function isSignedHop(value: unknown): value is SignedHop {
  const item = record(value)
  if (
    !item ||
    !string(item['signer_node_id']) ||
    !IM_NODE_ID_PATTERN.test(item['signer_node_id']) ||
    !string(item['timestamp']) ||
    !validTimestamp(item['timestamp']) ||
    !string(item['envelope_hash']) ||
    !signatureIsValid(item['signature'])
  )
    return false
  try {
    if (decodeBase64Url(item['envelope_hash']).length !== 32) return false
    return (
      item['previous_hop_hash'] === undefined ||
      (string(item['previous_hop_hash']) &&
        decodeBase64Url(item['previous_hop_hash']).length === 32)
    )
  } catch {
    return false
  }
}
export async function verifyHop(
  envelope: SignedEnvelope,
  hop: SignedHop,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  previousHop?: SignedHop,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (!isPeerEnvelope(envelope) || !isSignedHop(hop)) return false
    const publicKey =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if (
      (await deriveImNodeId(publicKey)) !== hop.signer_node_id ||
      hop.envelope_hash !== (await digestText(canonicalJson(envelope)))
    )
      return false
    const previousHash = previousHop ? await digestText(canonicalJson(previousHop)) : undefined
    if (hop.previous_hop_hash !== previousHash) return false
    const timestamp = Date.parse(hop.timestamp)
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    if (Math.abs(now - timestamp) > Math.max(0, Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)))
      return false
    const { signature, ...draft } = hop
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(publicKey),
      ab(decodeBase64Url(signature)),
      ab(encoder.encode([PEER_HOP_DOMAIN, canonicalJson(draft)].join('\n'))),
    )
  } catch {
    return false
  }
}
export async function verifyHopChain(
  envelope: SignedEnvelope,
  hops: readonly SignedHop[],
  publicKeys: ReadonlyMap<string, string | ImNodeIdentityPublic>,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  let previous: SignedHop | undefined
  for (const hop of hops) {
    const key = publicKeys.get(hop.signer_node_id)
    if (!key || !(await verifyHop(envelope, hop, key, previous, options))) return false
    previous = hop
  }
  return hops.length > 0
}

export async function getHopRequestSigningText(
  nodeId: string,
  timestamp: string,
  rawBody: Uint8Array,
): Promise<string> {
  if (!validNodeId(nodeId) || !validTimestamp(timestamp) || !(rawBody instanceof Uint8Array)) {
    throw new TypeError('invalid hop request signing input')
  }
  return `${PEER_HOP_DOMAIN}\n${nodeId}\n${timestamp}\n${await sha256Hex(Uint8Array.from(rawBody))}`
}
/** Sign raw HTTP request bytes; callers should create a fresh timestamp/signature for every retry. */
export async function signHopRequest(
  rawBody: Uint8Array,
  identity: ImNodeIdentity,
  timestamp = new Date().toISOString(),
): Promise<string> {
  await validatePrivateIdentity(identity)
  const message = await getHopRequestSigningText(identity.node_id, timestamp, rawBody)
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode(message)),
  )
  return encodeBase64Url(fromAb(signature))
}
export const signPeerHopRequest = signHopRequest
/** Verify a raw-body HTTP signature and its default ±5 minute replay window. */
export async function verifyHopRequestSignature(
  rawBody: Uint8Array,
  nodeId: string,
  timestamp: string,
  signature: string,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (
      !(rawBody instanceof Uint8Array) ||
      !validNodeId(nodeId) ||
      !validTimestamp(timestamp) ||
      !signatureIsValid(signature)
    ) {
      return false
    }
    const publicKey =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if ((await deriveImNodeId(publicKey)) !== nodeId) return false
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxSkewMs = Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)
    if (
      !Number.isFinite(maxSkewMs) ||
      Math.abs(now - Date.parse(timestamp)) > Math.max(0, maxSkewMs)
    )
      return false
    const message = await getHopRequestSigningText(nodeId, timestamp, rawBody)
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(publicKey),
      ab(decodeBase64Url(signature)),
      ab(encoder.encode(message)),
    )
  } catch {
    return false
  }
}
export const verifyPeerHopRequest = verifyHopRequestSignature

export async function getStreamRequestSigningText(
  nodeId: string,
  method: string,
  path: string,
  timestamp: string,
  rawBody: Uint8Array = new Uint8Array(0),
): Promise<string> {
  const normalizedMethod = string(method) ? method.trim().toUpperCase() : ''
  if (
    !validNodeId(nodeId) ||
    !['GET', 'POST'].includes(normalizedMethod) ||
    !string(path) ||
    !path.startsWith('/') ||
    /[\s?#]/.test(path) ||
    !validTimestamp(timestamp) ||
    !(rawBody instanceof Uint8Array)
  ) {
    throw new TypeError('invalid stream request signing input')
  }
  return `${PEER_STREAM_DOMAIN}\n${nodeId}\n${normalizedMethod}\n${path}\n${timestamp}\n${await sha256Hex(Uint8Array.from(rawBody))}`
}

/** Sign a reverse-stream or ack request bound to HTTP method, route path, timestamp, and body hash. */
export async function signStreamRequest(
  method: 'GET' | 'POST',
  path: string,
  rawBody: Uint8Array,
  identity: ImNodeIdentity,
  timestamp = new Date().toISOString(),
): Promise<string> {
  await validatePrivateIdentity(identity)
  const message = await getStreamRequestSigningText(
    identity.node_id,
    method,
    path,
    timestamp,
    rawBody,
  )
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode(message)),
  )
  return encodeBase64Url(fromAb(signature))
}

/** Verify a reverse-stream or ack request signature within the ±5 minute replay window. */
export async function verifyStreamRequestSignature(
  method: string,
  path: string,
  rawBody: Uint8Array,
  nodeId: string,
  timestamp: string,
  signature: string,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (
      !(rawBody instanceof Uint8Array) ||
      !validNodeId(nodeId) ||
      !validTimestamp(timestamp) ||
      !signatureIsValid(signature)
    ) {
      return false
    }
    const publicKey =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if ((await deriveImNodeId(publicKey)) !== nodeId) return false
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxSkewMs = Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)
    if (
      !Number.isFinite(maxSkewMs) ||
      Math.abs(now - Date.parse(timestamp)) > Math.max(0, maxSkewMs)
    )
      return false
    const message = await getStreamRequestSigningText(nodeId, method, path, timestamp, rawBody)
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(publicKey),
      ab(decodeBase64Url(signature)),
      ab(encoder.encode(message)),
    )
  } catch {
    return false
  }
}

function constantTimeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index]! ^ right[index]!
  }
  return diff === 0
}

export async function derivePairingHopKey(tokenId: string, tokenSecret: string): Promise<string> {
  if (!validPairTokenId(tokenId) || !validPairTokenSecret(tokenSecret)) {
    throw new TypeError('invalid pairing token input')
  }
  const subtle = cryptoApi().subtle
  const baseKey = await subtle.importKey('raw', ab(decodeBase64Url(tokenSecret)), 'HKDF', false, [
    'deriveBits',
  ])
  const bits = fromAb(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: ab(encoder.encode(tokenId)),
        info: ab(encoder.encode(PAIRING_HOP_DOMAIN)),
      },
      baseKey,
      256,
    ),
  )
  return encodeBase64Url(bits)
}

export async function hashPairingSecret(tokenId: string, tokenSecret: string): Promise<string> {
  if (!validPairTokenId(tokenId) || !validPairTokenSecret(tokenSecret)) {
    throw new TypeError('invalid pairing token input')
  }
  return await sha256Hex(encoder.encode(`${PAIRING_VERIFIER_DOMAIN}\n${tokenId}\n${tokenSecret}`))
}

export async function verifyPairingSecretHash(
  tokenId: string,
  tokenSecret: string,
  expectedHash: string,
): Promise<boolean> {
  if (
    !validPairTokenId(tokenId) ||
    !validPairTokenSecret(tokenSecret) ||
    !string(expectedHash) ||
    !/^[a-f0-9]{64}$/.test(expectedHash)
  ) {
    return false
  }
  const actual = await hashPairingSecret(tokenId, tokenSecret)
  return constantTimeEqualBytes(encoder.encode(actual), encoder.encode(expectedHash))
}

export async function getPairingHopSigningText(
  tokenId: string,
  nodeId: string,
  timestamp: string,
  rawBody: Uint8Array,
): Promise<string> {
  if (
    !validPairTokenId(tokenId) ||
    !validNodeId(nodeId) ||
    !validTimestamp(timestamp) ||
    !(rawBody instanceof Uint8Array)
  ) {
    throw new TypeError('invalid pairing hop signing input')
  }
  return `${PAIRING_HOP_DOMAIN}\n${tokenId}\n${nodeId}\n${timestamp}\n${await sha256Hex(Uint8Array.from(rawBody))}`
}

export async function signPairingHopProof(
  rawBody: Uint8Array,
  tokenId: string,
  nodeId: string,
  timestamp: string,
  hopAuthKey: string,
): Promise<string> {
  if (!string(hopAuthKey)) throw new TypeError('invalid pairing hop auth key')
  const rawKey = decodeBase64Url(hopAuthKey)
  if (rawKey.length !== 32) throw new TypeError('invalid pairing hop auth key')
  const message = await getPairingHopSigningText(tokenId, nodeId, timestamp, rawBody)
  const subtle = cryptoApi().subtle
  const key = await subtle.importKey('raw', ab(rawKey), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const mac = await subtle.sign('HMAC', key, ab(encoder.encode(message)))
  return encodeBase64Url(fromAb(mac))
}

export async function verifyPairingHopProof(
  rawBody: Uint8Array,
  tokenId: string,
  nodeId: string,
  timestamp: string,
  proof: string,
  hopAuthKey: string,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (
      !(rawBody instanceof Uint8Array) ||
      !validPairTokenId(tokenId) ||
      !validNodeId(nodeId) ||
      !validTimestamp(timestamp) ||
      !string(proof) ||
      !string(hopAuthKey)
    ) {
      return false
    }
    const rawProof = decodeBase64Url(proof)
    const rawKey = decodeBase64Url(hopAuthKey)
    if (rawProof.length !== 32 || rawKey.length !== 32) return false
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxSkewMs = Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)
    if (
      !Number.isFinite(maxSkewMs) ||
      Math.abs(now - Date.parse(timestamp)) > Math.max(0, maxSkewMs)
    ) {
      return false
    }
    const message = await getPairingHopSigningText(tokenId, nodeId, timestamp, rawBody)
    const subtle = cryptoApi().subtle
    const key = await subtle.importKey(
      'raw',
      ab(rawKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    return await subtle.verify('HMAC', key, ab(rawProof), ab(encoder.encode(message)))
  } catch {
    return false
  }
}

export function isEnvelopeEncryptionContext(value: unknown): value is EnvelopeEncryptionContext {
  const item = record(value)
  return Boolean(
    item &&
    validEventId(item['event_id']) &&
    validNodeId(item['origin_node_id']) &&
    (item['room_id'] === undefined || item['room_id'] === '' || validRoomId(item['room_id'])),
  )
}
export function getEnvelopeEncryptionContext(envelope: unknown): EnvelopeEncryptionContext {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  const payload = record(envelope.payload)
  const roomId = payload?.['room_id']
  return {
    event_id: envelope.event_id,
    origin_node_id: envelope.from_node_id,
    ...(typeof roomId === 'string' ? { room_id: roomId } : {}),
  }
}
export function contentEncryptionAad(context: EnvelopeEncryptionContext): Uint8Array {
  return encoder.encode(
    `im-proto-e2ee-v1\0${context.event_id}\0${context.origin_node_id}\0${context.room_id ?? ''}`,
  )
}
export async function deriveWrapKey(
  secret: Uint8Array,
  recipient: Pick<ImNodeIdentityPublic, 'node_id' | 'enc_key_epoch' | 'enc_public_key'>,
  ephemeralPub: string,
  originNodeId: string,
): Promise<WebCryptoKey> {
  const ephemeralRaw = decodeBase64Url(ephemeralPub)
  const recipientRaw = decodeBase64Url(recipient.enc_public_key)
  const saltInput = new Uint8Array(ephemeralRaw.length + recipientRaw.length)
  saltInput.set(ephemeralRaw)
  saltInput.set(recipientRaw, ephemeralRaw.length)
  const salt = await sha256(saltInput)
  const info = encoder.encode(
    `im-proto-dek-wrap-v1\0${originNodeId}\0${recipient.node_id}\0${recipient.enc_key_epoch}`,
  )
  const base = await cryptoApi().subtle.importKey('raw', ab(secret), 'HKDF', false, ['deriveKey'])
  return await cryptoApi().subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
export function recipientWrapAad(eventId: string, recipientNodeId: string): Uint8Array {
  return encoder.encode(`${eventId}\0${recipientNodeId}`)
}
export async function encryptBytes(
  plaintext: Uint8Array,
  recipients: readonly ImNodeIdentityPublic[],
  context: EnvelopeEncryptionContext,
): Promise<EncryptedPayload> {
  if (!recipients.length) throw new TypeError('at least one encryption recipient is required')
  if (!isEnvelopeEncryptionContext(context))
    throw new TypeError('invalid envelope encryption context')
  const subtle = cryptoApi().subtle
  const ephemeral = (await subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as WebCryptoKeyPair
  const ephemeralPub = encodeBase64Url(fromAb(await subtle.exportKey('raw', ephemeral.publicKey)))
  const nonce = randomBytes(12)
  const contentKeyBytes = randomBytes(32)
  const wrapped: EncryptedRecipientKey[] = []
  const seen = new Set<string>()
  try {
    for (const identity of recipients) {
      await validateImNodeIdentityPublic(identity)
      const key = `${identity.node_id}\n${identity.enc_key_epoch}`
      if (seen.has(key)) throw new TypeError('duplicate encryption recipient')
      seen.add(key)
      const publicKey = await importXPublic(identity.enc_public_key)
      const secret = fromAb(
        await subtle.deriveBits(
          { name: 'X25519', public: publicKey } as DeriveBitsParams,
          ephemeral.privateKey,
          256,
        ),
      )
      try {
        const wrapKey = await deriveWrapKey(secret, identity, ephemeralPub, context.origin_node_id)
        const recipient: EncryptedRecipientKey = {
          node_id: identity.node_id,
          enc_key_epoch: identity.enc_key_epoch,
          wrap_nonce: encodeBase64Url(randomBytes(12)),
          wrapped_dek: '',
        }
        const wrappedDek = await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: ab(decodeBase64Url(recipient.wrap_nonce)),
            additionalData: ab(recipientWrapAad(context.event_id, recipient.node_id)),
          },
          wrapKey,
          ab(contentKeyBytes),
        )
        recipient.wrapped_dek = encodeBase64Url(fromAb(wrappedDek))
        wrapped.push(recipient)
      } finally {
        secret.fill(0)
      }
    }
    const payloadBase = {
      cipher: ENCRYPTION_CIPHER,
      ephemeral_pub: ephemeralPub,
      nonce: encodeBase64Url(nonce),
      recipients: wrapped,
    }
    const contentKey = await subtle.importKey(
      'raw',
      ab(contentKeyBytes),
      { name: 'AES-GCM' },
      false,
      ['encrypt'],
    )
    const ciphertext = await subtle.encrypt(
      { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(contentEncryptionAad(context)) },
      contentKey,
      ab(plaintext),
    )
    return { ...payloadBase, ciphertext: encodeBase64Url(fromAb(ciphertext)) }
  } finally {
    contentKeyBytes.fill(0)
  }
}
export async function encryptEnvelopeForRecipients(
  envelope: unknown,
  recipients: readonly ImNodeIdentityPublic[],
): Promise<EncryptedPayload> {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  return await encryptBytes(
    encoder.encode(canonicalJson(envelope)),
    recipients,
    getEnvelopeEncryptionContext(envelope),
  )
}

/** Builds a frame whose public event/origin fields are copied from its signed encrypted envelope. */
export async function createPeerRelayFrame(
  envelope: unknown,
  recipients: readonly ImNodeIdentityPublic[],
  options: CreatePeerRelayFrameOptions,
): Promise<PeerRelayFrame> {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  const recipientNodeIds = recipients.map((recipient) => recipient.node_id)
  if (!targetNodeIdsMatchRecipientIds(options.target_node_ids, recipientNodeIds)) {
    throw new TypeError('relay targets must match encrypted recipients')
  }
  const context = getEnvelopeEncryptionContext(envelope)
  const frame: PeerRelayFrame = {
    type: 'peer.relay',
    event_id: context.event_id,
    origin_node_id: context.origin_node_id,
    ...(context.room_id ? { room_id: context.room_id } : {}),
    target_node_ids: [...options.target_node_ids],
    priority: options.priority,
    hop_limit: options.hop_limit,
    route_trace: [...(options.route_trace ?? [context.origin_node_id])],
    encrypted: await encryptEnvelopeForRecipients(envelope, recipients),
    ...(options.created_at === undefined ? {} : { created_at: options.created_at }),
    ...(options.expires_at === undefined ? {} : { expires_at: options.expires_at }),
  }
  return validatePeerRelayFrame(frame)
}
export async function decryptBytes(
  payload: EncryptedPayload,
  identity: ImNodeIdentity,
  context: EnvelopeEncryptionContext,
): Promise<Uint8Array> {
  if (!isEncryptedPayload(payload)) throw new TypeError('invalid encrypted payload')
  if (!isEnvelopeEncryptionContext(context))
    throw new TypeError('invalid envelope encryption context')
  await validatePrivateIdentity(identity)
  const recipient = payload.recipients.find(
    (item) => item.node_id === identity.node_id && item.enc_key_epoch === identity.enc_key_epoch,
  )
  if (!recipient) throw new Error('encrypted payload is not addressed to this identity')
  const ephemeralPub = await importXPublic(payload.ephemeral_pub)
  const privateKey = await importXPrivate(identity.enc_private_key)
  const secret = fromAb(
    await cryptoApi().subtle.deriveBits(
      { name: 'X25519', public: ephemeralPub } as DeriveBitsParams,
      privateKey,
      256,
    ),
  )
  try {
    const wrapKey = await deriveWrapKey(
      secret,
      identity,
      payload.ephemeral_pub,
      context.origin_node_id,
    )
    const contentKeyBytes = new Uint8Array(
      await cryptoApi().subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: ab(decodeBase64Url(recipient.wrap_nonce)),
          additionalData: ab(recipientWrapAad(context.event_id, recipient.node_id)),
        },
        wrapKey,
        ab(decodeBase64Url(recipient.wrapped_dek)),
      ),
    )
    const contentKey = await cryptoApi().subtle.importKey(
      'raw',
      ab(contentKeyBytes),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    contentKeyBytes.fill(0)
    const clear = await cryptoApi().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: ab(decodeBase64Url(payload.nonce)),
        additionalData: ab(contentEncryptionAad(context)),
      },
      contentKey,
      ab(decodeBase64Url(payload.ciphertext)),
    )
    return fromAb(clear)
  } finally {
    secret.fill(0)
  }
}
export async function decryptEnvelopeForRecipient(
  payload: EncryptedPayload,
  identity: ImNodeIdentity,
  context: EnvelopeEncryptionContext,
): Promise<PeerEnvelope> {
  const clear = await decryptBytes(payload, identity, context)
  const envelope = validatePeerEnvelope(JSON.parse(decoder.decode(clear)))
  const expectedContext = getEnvelopeEncryptionContext(envelope)
  if (
    expectedContext.event_id !== context.event_id ||
    expectedContext.origin_node_id !== context.origin_node_id ||
    (expectedContext.room_id ?? '') !== (context.room_id ?? '')
  ) {
    throw new TypeError('encrypted envelope context does not match the signed envelope')
  }
  return envelope
}
export function stripRecipientsForBranch(
  payload: EncryptedPayload,
  localNodeId: string,
  branchNodeIds: readonly string[],
): EncryptedPayload {
  if (!isEncryptedPayload(payload)) throw new TypeError('invalid encrypted payload')
  if (!validNodeId(localNodeId) || !branchNodeIds.every(validNodeId))
    throw new TypeError('invalid branch node id')
  const branch = new Set(branchNodeIds)
  const recipients = payload.recipients.filter(
    (item) => item.node_id !== localNodeId && branch.has(item.node_id),
  )
  if (!recipients.length) throw new TypeError('branch has no downstream encryption recipients')
  return { ...payload, recipients: recipients.map((item) => ({ ...item })) }
}
export const encryptForRecipients = encryptEnvelopeForRecipients
export const decryptForRecipient = decryptEnvelopeForRecipient
export const stripRecipients = stripRecipientsForBranch

/* RFC 7914 scrypt: PBKDF2-HMAC-SHA256 + ROMix(BlockMix(Salsa20/8)). */
export function readLE32(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24)) >>>
    0
  )
}
export function writeLE32(data: Uint8Array, offset: number, value: number): void {
  data.set(
    [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff],
    offset,
  )
}
export function salsa208(block: Uint32Array): Uint32Array {
  const x = new Uint32Array(block)
  for (let i = 0; i < 8; i += 2) {
    x[4] = x[4]! ^ ((Math.imul((x[0]! + x[12]!) >>> 0, 1) << 7) | ((x[0]! + x[12]!) >>> 25))
    x[8] = x[8]! ^ ((Math.imul((x[4]! + x[0]!) >>> 0, 1) << 9) | ((x[4]! + x[0]!) >>> 23))
    x[12] = x[12]! ^ ((Math.imul((x[8]! + x[4]!) >>> 0, 1) << 13) | ((x[8]! + x[4]!) >>> 19))
    x[0] = x[0]! ^ ((Math.imul((x[12]! + x[8]!) >>> 0, 1) << 18) | ((x[12]! + x[8]!) >>> 14))
    x[9] = x[9]! ^ ((Math.imul((x[5]! + x[1]!) >>> 0, 1) << 7) | ((x[5]! + x[1]!) >>> 25))
    x[13] = x[13]! ^ ((Math.imul((x[9]! + x[5]!) >>> 0, 1) << 9) | ((x[9]! + x[5]!) >>> 23))
    x[1] = x[1]! ^ ((Math.imul((x[13]! + x[9]!) >>> 0, 1) << 13) | ((x[13]! + x[9]!) >>> 19))
    x[5] = x[5]! ^ ((Math.imul((x[1]! + x[13]!) >>> 0, 1) << 18) | ((x[1]! + x[13]!) >>> 14))
    x[14] = x[14]! ^ ((Math.imul((x[10]! + x[6]!) >>> 0, 1) << 7) | ((x[10]! + x[6]!) >>> 25))
    x[2] = x[2]! ^ ((Math.imul((x[14]! + x[10]!) >>> 0, 1) << 9) | ((x[14]! + x[10]!) >>> 23))
    x[6] = x[6]! ^ ((Math.imul((x[2]! + x[14]!) >>> 0, 1) << 13) | ((x[2]! + x[14]!) >>> 19))
    x[10] = x[10]! ^ ((Math.imul((x[6]! + x[2]!) >>> 0, 1) << 18) | ((x[6]! + x[2]!) >>> 14))
    x[3] = x[3]! ^ ((Math.imul((x[15]! + x[11]!) >>> 0, 1) << 7) | ((x[15]! + x[11]!) >>> 25))
    x[7] = x[7]! ^ ((Math.imul((x[3]! + x[15]!) >>> 0, 1) << 9) | ((x[3]! + x[15]!) >>> 23))
    x[11] = x[11]! ^ ((Math.imul((x[7]! + x[3]!) >>> 0, 1) << 13) | ((x[7]! + x[3]!) >>> 19))
    x[15] = x[15]! ^ ((Math.imul((x[11]! + x[7]!) >>> 0, 1) << 18) | ((x[11]! + x[7]!) >>> 14))
    x[1] = x[1]! ^ ((Math.imul((x[0]! + x[3]!) >>> 0, 1) << 7) | ((x[0]! + x[3]!) >>> 25))
    x[2] = x[2]! ^ ((Math.imul((x[1]! + x[0]!) >>> 0, 1) << 9) | ((x[1]! + x[0]!) >>> 23))
    x[3] = x[3]! ^ ((Math.imul((x[2]! + x[1]!) >>> 0, 1) << 13) | ((x[2]! + x[1]!) >>> 19))
    x[0] = x[0]! ^ ((Math.imul((x[3]! + x[2]!) >>> 0, 1) << 18) | ((x[3]! + x[2]!) >>> 14))
    x[6] = x[6]! ^ ((Math.imul((x[5]! + x[4]!) >>> 0, 1) << 7) | ((x[5]! + x[4]!) >>> 25))
    x[7] = x[7]! ^ ((Math.imul((x[6]! + x[5]!) >>> 0, 1) << 9) | ((x[6]! + x[5]!) >>> 23))
    x[4] = x[4]! ^ ((Math.imul((x[7]! + x[6]!) >>> 0, 1) << 13) | ((x[7]! + x[6]!) >>> 19))
    x[5] = x[5]! ^ ((Math.imul((x[4]! + x[7]!) >>> 0, 1) << 18) | ((x[4]! + x[7]!) >>> 14))
    x[11] = x[11]! ^ ((Math.imul((x[10]! + x[9]!) >>> 0, 1) << 7) | ((x[10]! + x[9]!) >>> 25))
    x[8] = x[8]! ^ ((Math.imul((x[11]! + x[10]!) >>> 0, 1) << 9) | ((x[11]! + x[10]!) >>> 23))
    x[9] = x[9]! ^ ((Math.imul((x[8]! + x[11]!) >>> 0, 1) << 13) | ((x[8]! + x[11]!) >>> 19))
    x[10] = x[10]! ^ ((Math.imul((x[9]! + x[8]!) >>> 0, 1) << 18) | ((x[9]! + x[8]!) >>> 14))
    x[12] = x[12]! ^ ((Math.imul((x[15]! + x[14]!) >>> 0, 1) << 7) | ((x[15]! + x[14]!) >>> 25))
    x[13] = x[13]! ^ ((Math.imul((x[12]! + x[15]!) >>> 0, 1) << 9) | ((x[12]! + x[15]!) >>> 23))
    x[14] = x[14]! ^ ((Math.imul((x[13]! + x[12]!) >>> 0, 1) << 13) | ((x[13]! + x[12]!) >>> 19))
    x[15] = x[15]! ^ ((Math.imul((x[14]! + x[13]!) >>> 0, 1) << 18) | ((x[14]! + x[13]!) >>> 14))
  }
  const out = new Uint32Array(16)
  for (let i = 0; i < 16; i += 1) out[i] = (x[i]! + block[i]!) >>> 0
  return out
}
export function blockMix(input: Uint32Array, r: number): Uint32Array {
  const blocks = 2 * r
  let x: Uint32Array<ArrayBufferLike> = input.slice((blocks - 1) * 16, blocks * 16)
  const y = new Uint32Array(input.length)
  for (let i = 0; i < blocks; i += 1) {
    const mixed = new Uint32Array(16)
    for (let j = 0; j < 16; j += 1) mixed[j] = x[j]! ^ input[i * 16 + j]!
    x = salsa208(mixed)
    y.set(x, i * 16)
  }
  const output = new Uint32Array(input.length)
  for (let i = 0; i < r; i += 1) {
    output.set(y.subarray(i * 32, i * 32 + 16), i * 16)
    output.set(y.subarray((i * 2 + 1) * 16, (i * 2 + 2) * 16), (i + r) * 16)
  }
  return output
}
export function integerify(value: Uint32Array, r: number): number {
  return value[(2 * r - 1) * 16]! >>> 0
}
export async function scrypt(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const subtle = cryptoApi().subtle
  const passwordBytes = encoder.encode(passphrase)
  const material = await subtle.importKey('raw', ab(passwordBytes), 'PBKDF2', false, ['deriveBits'])
  const initial = fromAb(
    await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: ab(salt), iterations: 1 },
      material,
      128 * IDENTITY_SCRYPT.r * 8,
    ),
  )
  const words = new Uint32Array(initial.length / 4)
  for (let i = 0; i < words.length; i += 1) words[i] = readLE32(initial, i * 4)
  const blockWords = words.length
  const v = new Uint32Array(IDENTITY_SCRYPT.n * blockWords)
  let x: Uint32Array<ArrayBufferLike> = words
  for (let i = 0; i < IDENTITY_SCRYPT.n; i += 1) {
    v.set(x, i * blockWords)
    x = blockMix(x, IDENTITY_SCRYPT.r)
  }
  for (let i = 0; i < IDENTITY_SCRYPT.n; i += 1) {
    const j = integerify(x, IDENTITY_SCRYPT.r) & (IDENTITY_SCRYPT.n - 1)
    const start = j * blockWords
    for (let k = 0; k < blockWords; k += 1) x[k] = x[k]! ^ v[start + k]!
    x = blockMix(x, IDENTITY_SCRYPT.r)
  }
  const mixed = new Uint8Array(x.length * 4)
  for (let i = 0; i < x.length; i += 1) writeLE32(mixed, i * 4, x[i]!)
  const finalMaterial = await subtle.importKey('raw', ab(passwordBytes), 'PBKDF2', false, [
    'deriveBits',
  ])
  return fromAb(
    await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: ab(mixed), iterations: 1 },
      finalMaterial,
      256,
    ),
  )
}

export async function deriveIdentityExportKey(
  passphrase: string,
  salt: Uint8Array,
): Promise<Uint8Array> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  if (!(salt instanceof Uint8Array) || salt.length !== 16)
    throw new TypeError('identity salt must be 16 bytes')
  return await scrypt(passphrase, salt)
}

export async function exportEncryptedIdentity(
  identity: ImNodeIdentity,
  passphrase: string,
): Promise<string> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  const validatedIdentity = await validatePrivateIdentity(identity)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const keyMaterial = await deriveIdentityExportKey(passphrase, salt)
  const key = await cryptoApi().subtle.importKey(
    'raw',
    ab(keyMaterial),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )
  keyMaterial.fill(0)
  const plaintext = encoder.encode(canonicalJson(validatedIdentity))
  const aad = encoder.encode('im-identity-bundle-v1')
  const ciphertext = await cryptoApi().subtle.encrypt(
    { name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad) },
    key,
    ab(plaintext),
  )
  plaintext.fill(0)
  const outer = JSON.stringify({
    version: 1,
    kdf: 'scrypt',
    scrypt: IDENTITY_SCRYPT,
    cipher: 'AES-256-GCM',
    salt: encodeBase64Url(salt),
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(fromAb(ciphertext)),
  })
  return IDENTITY_PREFIX + encodeBase64Url(encoder.encode(outer))
}
export async function importEncryptedIdentity(
  bundle: string,
  passphrase: string,
): Promise<EncryptedIdentityBundle> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  if (!string(bundle) || !bundle.startsWith(IDENTITY_PREFIX))
    throw new TypeError('invalid encrypted identity bundle')
  let outer: Record<string, unknown> | null
  try {
    outer = record(
      JSON.parse(decoder.decode(decodeBase64Url(bundle.slice(IDENTITY_PREFIX.length)))),
    )
  } catch (error) {
    throw new TypeError('invalid encrypted identity bundle', { cause: error })
  }
  const params = record(outer?.['scrypt'])
  if (
    !outer ||
    outer['version'] !== 1 ||
    outer['kdf'] !== 'scrypt' ||
    outer['cipher'] !== 'AES-256-GCM' ||
    !params ||
    params['n'] !== IDENTITY_SCRYPT.n ||
    params['r'] !== IDENTITY_SCRYPT.r ||
    params['p'] !== IDENTITY_SCRYPT.p ||
    !string(outer['salt']) ||
    !string(outer['iv']) ||
    !string(outer['ciphertext'])
  )
    throw new TypeError('unsupported encrypted identity bundle')
  try {
    const salt = decodeBase64Url(outer['salt'])
    const iv = decodeBase64Url(outer['iv'])
    if (salt.length !== 16 || iv.length !== 12) throw new TypeError('invalid salt or nonce')
    const keyMaterial = await deriveIdentityExportKey(passphrase, salt)
    const key = await cryptoApi().subtle.importKey(
      'raw',
      ab(keyMaterial),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    keyMaterial.fill(0)
    const clear = await cryptoApi().subtle.decrypt(
      { name: 'AES-GCM', iv: ab(iv), additionalData: encoder.encode('im-identity-bundle-v1') },
      key,
      ab(decodeBase64Url(outer['ciphertext'])),
    )
    const raw = record(JSON.parse(decoder.decode(clear)))
    if (!raw || !string(raw['private_key']) || !string(raw['enc_private_key']))
      throw new TypeError('invalid decrypted identity')
    const identity = await validatePrivateIdentity(raw)
    return identity
  } catch (error) {
    throw new TypeError('identity decryption failed or passphrase incorrect', { cause: error })
  }
}

export async function signHostDocument(
  domain: string,
  fields: unknown,
  host: ImNodeIdentity,
): Promise<string> {
  await validatePrivateIdentity(host)
  const signed = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(host.private_key),
    ab(encoder.encode(`${domain}\n${canonicalJson(fields)}`)),
  )
  return encodeBase64Url(fromAb(signed))
}

export async function verifyHostDocument(
  domain: string,
  fields: unknown,
  signature: string,
  host: ImNodeIdentityPublic,
): Promise<boolean> {
  const trusted = await validateImNodeIdentityPublic(host)
  return cryptoApi().subtle.verify(
    { name: 'Ed25519' },
    await importEdPublic(trusted.public_key),
    ab(decodeBase64Url(signature)),
    ab(encoder.encode(`${domain}\n${canonicalJson(fields)}`)),
  )
}

export const INVITE_DOMAIN = 'im-proto-invite-v1'

export async function signInviteTicket(
  draft: Omit<SignedInviteTicket, 'host_signature'>,
  host: ImNodeIdentity,
): Promise<SignedInviteTicket> {
  if (draft.host.node_id !== host.node_id) throw new TypeError('invite host identity mismatch')
  const fields = { ...draft, host: await validateImNodeIdentityPublic(draft.host) }
  const ticket = { ...fields, host_signature: await signHostDocument(INVITE_DOMAIN, fields, host) }
  if (!validateInviteTicket(ticket)) throw new TypeError('invalid invite ticket')
  return ticket
}

export async function verifyInviteTicket(value: unknown, nowMs = Date.now()): Promise<boolean> {
  try {
    if (!validateInviteTicket(value) || !Number.isFinite(nowMs)) return false
    if (
      Date.parse(value.expires_at) <= nowMs ||
      Date.parse(value.issued_at) > nowMs + MAX_HOP_SKEW_MS
    )
      return false
    const { host_signature, ...fields } = value
    return await verifyHostDocument(INVITE_DOMAIN, fields, host_signature, fields.host)
  } catch {
    return false
  }
}
