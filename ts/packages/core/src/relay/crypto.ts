import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'

export const RELAY_TOKEN_PREFIX = 'cwct_v1_'
const DOMAIN = Buffer.from('coworker-relay-e2ee-v1', 'ascii')
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export function relayB64Encode(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url')
}

export function relayB64Decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error('Invalid base64url string')
  }
  return Buffer.from(value, 'base64url')
}

export function generateRelayCommunicationToken(): string {
  return RELAY_TOKEN_PREFIX + relayB64Encode(randomBytes(32))
}

export function isRelaySafeToken(token: string): boolean {
  if (!token.startsWith(RELAY_TOKEN_PREFIX)) return false
  try {
    return relayB64Decode(token.slice(RELAY_TOKEN_PREFIX.length)).length === 32
  } catch {
    return false
  }
}

function deriveSeed(token: string, instanceId: string, purpose: string): Buffer {
  if (!isRelaySafeToken(token)) {
    throw new Error('Relay requires a Coworker-generated high-entropy communication token')
  }
  const salt = createHash('sha256')
    .update(Buffer.concat([DOMAIN, Buffer.from([0]), Buffer.from(instanceId, 'utf8')]))
    .digest()
  const info = Buffer.concat([DOMAIN, Buffer.from([0]), Buffer.from(purpose, 'ascii')])
  return Buffer.from(hkdfSync('sha256', Buffer.from(token, 'utf8'), salt, info, 32))
}

export function deriveRelayPrivateKey(
  token: string,
  instanceId: string,
  purpose: string,
): KeyObject {
  const seed = deriveSeed(token, instanceId, purpose)
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  })
}

export function relayPublicKeyText(key: KeyObject): string {
  const pub = key.type === 'private' ? createPublicKey(key) : key
  const der = pub.export({ type: 'spki', format: 'der' }) as Buffer
  return relayB64Encode(der.subarray(der.length - 32))
}

export function loadRelayPublicKey(value: string): KeyObject {
  const raw = relayB64Decode(value)
  if (raw.length !== 32) throw new Error('Invalid Ed25519 public key length')
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

export function signRelayText(key: KeyObject, payload: string): string {
  return relayB64Encode(sign(null, Buffer.from(payload, 'utf8'), key))
}

export function verifyRelayText(key: KeyObject, payload: string, signature: string): boolean {
  return verify(null, Buffer.from(payload, 'utf8'), key, relayB64Decode(signature))
}

export function relayChallengePayload(
  kind: string,
  instanceId: string,
  connectionId: string,
  nonce: string,
  epoch: number,
  expiresAt: number,
): string {
  return [
    'coworker-relay-v1',
    kind,
    instanceId,
    connectionId,
    nonce,
    String(epoch),
    String(expiresAt),
  ].join('\n')
}

export function relayKeySyncPayload(
  instanceId: string,
  connectionId: string,
  publicKey: string,
  epoch: number,
): string {
  return [
    'coworker-relay-v1',
    'auth-key',
    instanceId,
    connectionId,
    String(epoch),
    publicKey,
  ].join('\n')
}
