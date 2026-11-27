import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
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

export function relaySessionPayload(
  kind: string,
  instanceId: string,
  connectionId: string,
  sessionId: string,
  sourceIp: string,
  origin: string,
): string {
  return [
    'coworker-relay-v1',
    kind,
    instanceId,
    connectionId,
    sessionId,
    sourceIp,
    origin,
  ].join('\n')
}

export function relayPairPayload(
  pairingId: string,
  nonce: string,
  instancePublicKey: string,
): string {
  return [
    'coworker-relay-v1',
    'pair',
    pairingId,
    nonce,
    instancePublicKey,
  ].join('\n')
}

export function relayPairOkPayload(
  instanceId: string,
  nonce: string,
  instancePublicKey: string,
  relayPublicKey: string,
): string {
  return [
    'coworker-relay-v1',
    'pair-ok',
    instanceId,
    nonce,
    instancePublicKey,
    relayPublicKey,
  ].join('\n')
}

export function relayClientProofPayload(
  instanceId: string,
  sessionId: string,
  nonce: string,
): string {
  return [
    'coworker-relay-v1',
    'inner-client',
    instanceId,
    sessionId,
    nonce,
  ].join('\n')
}

export function generateRelayInstanceKeyPair(): { privateKey: KeyObject; publicKeyText: string } {
  const { privateKey: priv, publicKey: pub } = generateKeyPairSync('ed25519')
  return { privateKey: priv, publicKeyText: relayPublicKeyText(pub) }
}

export function exportRelayPrivateKeyText(key: KeyObject): string {
  const der = key.export({ type: 'pkcs8', format: 'der' }) as Buffer
  return relayB64Encode(der.subarray(der.length - 32))
}

export function loadRelayPrivateKey(value: string): KeyObject {
  const raw = relayB64Decode(value)
  if (raw.length !== 32) {
    throw new Error('Invalid Ed25519 private key length')
  }
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  })
}

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(value.length), value])
}

function derSequence(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items))
}

function derPositiveInteger(rawUnsigned: Buffer): Buffer {
  let i = 0
  while (i < rawUnsigned.length - 1 && rawUnsigned[i] === 0) {
    i += 1
  }
  let sliced = rawUnsigned.subarray(i)
  if (sliced.length === 0) {
    sliced = Buffer.from([0])
  } else if ((sliced[0]! & 0x80) !== 0) {
    sliced = Buffer.concat([Buffer.from([0]), sliced])
  }
  return derTlv(0x02, sliced)
}

/**
 * Derive a deterministic self-signed X.509 v3 Ed25519 server certificate, PKCS#8 key PEM,
 * and raw public-key pin matching Python `derive_server_certificate`.
 */
export function deriveRelayServerCertificate(
  token: string,
  instanceId: string,
): { certPem: string; keyPem: string; publicKeyPin: string } {
  const key = deriveRelayPrivateKey(token, instanceId, 'inner-tls-server')
  const publicKeyPin = relayPublicKeyText(key)
  const spkiDer = createPublicKey(key).export({ type: 'spki', format: 'der' }) as Buffer

  // Serial: int.from_bytes(sha256(...)[0..20], "big") >> 1
  const serialDigest = createHash('sha256')
    .update(Buffer.concat([Buffer.from('coworker-relay-cert-v1\0', 'ascii'), relayB64Decode(publicKeyPin)]))
    .digest()
    .subarray(0, 20)
  const shifted = Buffer.alloc(20)
  let carry = 0
  for (let i = 0; i < 20; i += 1) {
    const cur = serialDigest[i]!
    shifted[i] = ((carry << 7) | (cur >>> 1)) & 0xff
    carry = cur & 1
  }
  const serialAsn1 = derPositiveInteger(shifted)

  const ed25519AlgId = derSequence(Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]))
  const cnOid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03])
  const cnValue = derTlv(0x0c, Buffer.from('coworker-relay-inner-v1', 'utf8'))
  const name = derSequence(derSet(derSequence(cnOid, cnValue)))

  // RFC 5280: UTCTime before 2050, GeneralizedTime from 2050 onward.
  const notBefore = derTlv(0x17, Buffer.from('240101000000Z', 'ascii'))
  const notAfter = derTlv(0x18, Buffer.from('20540101000000Z', 'ascii'))
  const validity = derSequence(notBefore, notAfter)

  const basicConstraintsOid = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13])
  const criticalTrue = Buffer.from([0x01, 0x01, 0xff])
  const basicConstraintsVal = derTlv(0x04, derSequence())
  const extensions = derTlv(0xa3, derSequence(derSequence(basicConstraintsOid, criticalTrue, basicConstraintsVal)))

  const versionV3 = derTlv(0xa0, Buffer.from([0x02, 0x01, 0x02]))
  const tbsCertificate = derSequence(
    versionV3,
    serialAsn1,
    ed25519AlgId,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  )

  const sig = sign(null, tbsCertificate, key)
  const signatureBitString = derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig]))
  const certDer = derSequence(tbsCertificate, ed25519AlgId, signatureBitString)

  const b64 = certDer.toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? [b64]
  const certPem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
  const keyPem = key.export({ type: 'pkcs8', format: 'pem' }) as string
  return { certPem, keyPem, publicKeyPin }
}
