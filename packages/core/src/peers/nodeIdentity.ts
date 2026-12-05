import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'

/** Prefix that identifies a deterministic CoWorker node id. */
export const NODE_ID_PREFIX = 'cw_'
export const NODE_ID_PATTERN = /^cw_[A-Za-z0-9_-]{16}$/

/** Signing domain of a peer envelope. */
export const PEER_ENVELOPE_DOMAIN = 'coworker-f2f-v1'
/** Signing domain of a peer HTTP request. */
export const PEER_REQUEST_DOMAIN = 'coworker-f2f-auth-v1'

export const PEER_HEADER_NODE_ID = 'X-Coworker-Node-Id'
export const PEER_HEADER_TIMESTAMP = 'X-Coworker-Timestamp'
export const PEER_HEADER_SIGNATURE = 'X-Coworker-Signature'

const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000
const IDENTITY_KEY_FILE = 'node.key'
const IDENTITY_PUB_FILE = 'node.pub'
const IDENTITY_META_FILE = 'node.json'
const ENCRYPTED_IDENTITY_PREFIX = 'coworker-id:v1:'

/** The persistent Ed25519 identity of one CoWorker node. */
export interface NodeIdentity {
  node_id: string
  /** Raw 32-byte Ed25519 public key, base64url encoded without padding. */
  public_key: string
  /** PKCS#8 PEM private key. Never leaves the local node unencrypted. */
  private_key_pem: string
  created_at: string
  /** Absolute directory that owns `node.key`, `node.pub`, and `node.json`. */
  directory: string
}

/** Unsigned peer envelope. Every protocol event carries exactly one. */
export interface PeerEnvelopeDraft {
  event_id: string
  from_node_id: string
  timestamp: string
  type: string
  payload: unknown
}

/** A peer envelope signed with its origin node's Ed25519 key. */
export interface SignedPeerEnvelope extends PeerEnvelopeDraft {
  signature: string
}

export interface VerifyPeerEnvelopeOptions {
  maxSkewMs?: number
  nowMs?: number
}

export interface EncryptedIdentityBundle {
  node_id: string
  private_key_pem: string
  public_key: string
}

/**
 * Reserved credential seam. A local Ed25519 key is the only implementation in
 * this phase; an OAuth2/OIDC binding can later satisfy the same interface
 * without changing peer code.
 */
export interface CredentialProvider {
  readonly kind: 'local_key' | 'oauth' | string
  getIdentityId(): Promise<string>
  signChallenge?(challenge: Uint8Array): Promise<string>
}

export function nodeIdentityDirectory(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'identity')
}

function writeFileAtomically(filePath: string, data: string, mode?: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, data, { encoding: 'utf8', ...(mode ? { mode } : {}) })
    if (mode) {
      try {
        chmodSync(tmpPath, mode)
      } catch {
        // Windows does not implement POSIX permission bits; the write still succeeded.
      }
    }
    renameSync(tmpPath, filePath)
  } finally {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // The rename above already consumed the temporary file.
    }
  }
}

function privateKeyFromPem(privateKeyPem: string): KeyObject {
  return createPrivateKey(privateKeyPem)
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function publicKeyObjectFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error(tr('peer.public_key_invalid', { key: '(wrong length)' }))
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

function rawPublicKeyBytes(publicKey: KeyObject): Buffer {
  const der = publicKey.export({ type: 'spki', format: 'der' })
  if (der.length < 32) throw new Error(tr('peer.public_key_invalid', { key: '(short DER)' }))
  // Ed25519 SPKI is a fixed 12-byte prefix followed by the raw 32-byte key.
  return der.subarray(der.length - 32)
}

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64url')
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Deterministic node id:
 * `cw_` + base64url(sha256(rawPublicKey).subarray(0, 12)).
 */
export function deriveNodeIdFromPublicKey(publicKeyB64: string): string {
  const raw = decodePublicKey(publicKeyB64)
  const digest = createHash('sha256').update(raw).digest().subarray(0, 12)
  return `${NODE_ID_PREFIX}${base64Url(digest)}`
}

/** Decode a raw base64/base64url or SPKI PEM Ed25519 public key into 32 bytes. */
export function decodePublicKey(publicKeyB64: string): Buffer {
  const value = typeof publicKeyB64 === 'string' ? publicKeyB64.trim() : ''
  if (!value) throw new Error(tr('peer.public_key_invalid', { key: '(empty)' }))
  if (value.includes('BEGIN PUBLIC KEY')) {
    try {
      return rawPublicKeyBytes(createPublicKey(value))
    } catch {
      throw new Error(tr('peer.public_key_invalid', { key: value }))
    }
  }
  let raw: Buffer
  try {
    raw = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  } catch {
    throw new Error(tr('peer.public_key_invalid', { key: value }))
  }
  if (raw.length === 44) {
    // Accept an SPKI DER body encoded as base64 as well.
    try {
      const key = createPublicKey({ key: raw, format: 'der', type: 'spki' })
      return rawPublicKeyBytes(key)
    } catch {
      // Fall through to reject a malformed value.
    }
  }
  if (raw.length !== 32) {
    throw new Error(tr('peer.public_key_invalid', { key: value }))
  }
  return raw
}

function derivePublicKeyFromPrivate(privateKeyPem: string): { publicKey: KeyObject; raw: Buffer } {
  const privateKey = privateKeyFromPem(privateKeyPem)
  const publicKey = createPublicKey(privateKey)
  return { publicKey, raw: rawPublicKeyBytes(publicKey) }
}

/**
 * Load the node identity from `<dataDir>/identity`, or generate and persist it
 * on first boot. A corrupt existing key is never silently replaced: rotating
 * the identity would break every peer relationship that trusts this node id.
 */
export function loadOrCreateNodeIdentity(dataDir: string): NodeIdentity {
  const directory = nodeIdentityDirectory(dataDir)
  mkdirSync(directory, { recursive: true })
  const keyPath = path.join(directory, IDENTITY_KEY_FILE)
  const pubPath = path.join(directory, IDENTITY_PUB_FILE)
  const metaPath = path.join(directory, IDENTITY_META_FILE)

  let privateKeyPem: string
  let created = false
  if (existsSync(keyPath)) {
    try {
      privateKeyPem = readFileSync(keyPath, 'utf8')
      privateKeyFromPem(privateKeyPem)
    } catch (err) {
      throw new Error(
        tr('peer.identity_bootstrap_failed', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
  } else {
    const pair = generateKeyPairSync('ed25519')
    privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    writeFileAtomically(keyPath, privateKeyPem, 0o600)
    created = true
  }

  let raw: Buffer
  try {
    raw = derivePublicKeyFromPrivate(privateKeyPem).raw
  } catch (err) {
    throw new Error(
      tr('peer.identity_bootstrap_failed', {
        detail: err instanceof Error ? err.message : String(err),
      }),
      { cause: err },
    )
  }
  const publicKey = base64Url(raw)
  const nodeId = deriveNodeIdFromPublicKey(publicKey)

  let createdAt = new Date().toISOString()
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
      if (typeof meta['created_at'] === 'string' && meta['created_at'].trim()) {
        createdAt = meta['created_at']
      }
      if (!created && typeof meta['node_id'] === 'string' && meta['node_id'] !== nodeId) {
        // The key files are authoritative. A stale metadata file is repaired
        // below rather than making the node unable to sign its own events.
        created = false
      }
    } catch {
      // A malformed metadata file is rewritten below.
    }
  }

  writeFileAtomically(pubPath, publicKey)
  writeFileAtomically(
    metaPath,
    `${JSON.stringify({ node_id: nodeId, public_key: publicKey, created_at: createdAt }, null, 2)}\n`,
  )
  if (created) {
    // Ensure the private key keeps the restrictive mode even on filesystems
    // that only apply it on an explicit chmod after generation.
    try {
      chmodSync(keyPath, 0o600)
    } catch {
      // Ignore unsupported permission modes.
    }
  }
  return {
    node_id: nodeId,
    public_key: publicKey,
    private_key_pem: privateKeyPem,
    created_at: createdAt,
    directory,
  }
}

/** Recursively sort object keys so a signature is independent of insertion order. */
function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(record).sort()) {
      const item = record[key]
      if (item === undefined) continue
      if (typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = canonicalizeValue(item)
    }
    return out
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  if (typeof value === 'bigint') return value.toString()
  return value
}

/** Deterministic JSON used by the envelope signing string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value)) ?? 'null'
}

export function canonicalPeerEnvelope(envelope: PeerEnvelopeDraft): string {
  return [
    PEER_ENVELOPE_DOMAIN,
    envelope.event_id,
    envelope.from_node_id,
    envelope.timestamp,
    envelope.type,
    sha256Hex(canonicalJson(envelope.payload)),
  ].join('\n')
}

/** Sign an envelope with the local Ed25519 private key. */
export function signPeerEnvelope(
  envelope: PeerEnvelopeDraft,
  privateKeyPem: string,
): SignedPeerEnvelope {
  const canonical = canonicalPeerEnvelope(envelope)
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKeyFromPem(privateKeyPem))
  return { ...envelope, signature: signature.toString('base64url') }
}

/** Verify a peer envelope's node binding, timestamp window, and signature. */
export function verifyPeerEnvelope(
  envelope: SignedPeerEnvelope,
  expectedPublicKeyB64: string,
  options: VerifyPeerEnvelopeOptions = {},
): boolean {
  try {
    if (
      !envelope ||
      typeof envelope.event_id !== 'string' ||
      !envelope.event_id ||
      typeof envelope.from_node_id !== 'string' ||
      typeof envelope.timestamp !== 'string' ||
      typeof envelope.type !== 'string' ||
      typeof envelope.signature !== 'string'
    ) {
      return false
    }
    if (deriveNodeIdFromPublicKey(expectedPublicKeyB64) !== envelope.from_node_id) return false
    const timestamp = Date.parse(envelope.timestamp)
    if (!Number.isFinite(timestamp)) return false
    const maxSkewMs = Math.max(0, Number(options.maxSkewMs ?? DEFAULT_MAX_SKEW_MS))
    const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    if (Math.abs(nowMs - timestamp) > maxSkewMs) return false
    const publicKey = publicKeyObjectFromRaw(decodePublicKey(expectedPublicKeyB64))
    const signature = Buffer.from(envelope.signature, 'base64url')
    if (signature.length === 0) return false
    return verify(null, Buffer.from(canonicalPeerEnvelope(envelope), 'utf8'), publicKey, signature)
  } catch {
    return false
  }
}

export function peerRequestSigningString(nodeId: string, timestamp: string, body: string): string {
  return [PEER_REQUEST_DOMAIN, nodeId, timestamp, sha256Hex(body ?? '')].join('\n')
}

/** Signed headers that authenticate one peer HTTP request. */
export function signPeerRequestHeaders(input: {
  nodeId: string
  body: string
  privateKeyPem: string
  timestamp?: string
}): Record<string, string> {
  const timestamp = input.timestamp?.trim() || new Date().toISOString()
  const signature = sign(
    null,
    Buffer.from(peerRequestSigningString(input.nodeId, timestamp, input.body ?? ''), 'utf8'),
    privateKeyFromPem(input.privateKeyPem),
  )
  return {
    [PEER_HEADER_NODE_ID]: input.nodeId,
    [PEER_HEADER_TIMESTAMP]: timestamp,
    [PEER_HEADER_SIGNATURE]: signature.toString('base64url'),
  }
}

/** Verify signed peer HTTP headers against the public key recorded in the roster. */
export function verifyPeerRequestSignature(input: {
  nodeId: string
  timestamp: string
  signature: string
  body: string
  publicKeyB64: string
  maxSkewMs?: number
  nowMs?: number
}): boolean {
  try {
    if (!input.nodeId || !input.timestamp || !input.signature) return false
    if (deriveNodeIdFromPublicKey(input.publicKeyB64) !== input.nodeId) return false
    const timestamp = Date.parse(input.timestamp)
    if (!Number.isFinite(timestamp)) return false
    const maxSkewMs = Math.max(0, Number(input.maxSkewMs ?? DEFAULT_MAX_SKEW_MS))
    const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now()
    if (Math.abs(nowMs - timestamp) > maxSkewMs) return false
    const publicKey = publicKeyObjectFromRaw(decodePublicKey(input.publicKeyB64))
    return verify(
      null,
      Buffer.from(
        peerRequestSigningString(input.nodeId, input.timestamp, input.body ?? ''),
        'utf8',
      ),
      publicKey,
      Buffer.from(input.signature, 'base64url'),
    )
  } catch {
    return false
  }
}

interface EncryptedIdentityEnvelope {
  version: 1
  node_id: string
  public_key: string
  kdf: {
    name: 'scrypt'
    salt: string
    n: number
    r: number
    p: number
  }
  cipher: {
    name: 'aes-256-gcm'
    iv: string
    tag: string
  }
  ciphertext: string
}

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1

function requirePassphrase(passphrase: string): string {
  const value = typeof passphrase === 'string' ? passphrase : ''
  if (!value) throw new Error(tr('peer.passphrase_required'))
  return value
}

/**
 * Password-encrypted identity export (scrypt + AES-256-GCM).
 *
 * The bundle is deliberately self-contained so a human can move a node
 * identity between machines out of band. It is prefixed with
 * `coworker-id:v1:` and never contains the passphrase or the scrypt key.
 */
export function exportEncryptedIdentity(
  privateKeyPem: string,
  publicKeyB64: string,
  passphrase: string,
): string {
  const secret = requirePassphrase(passphrase)
  const { raw } = derivePublicKeyFromPrivate(privateKeyPem)
  const providedRaw = decodePublicKey(publicKeyB64)
  if (!raw.equals(providedRaw)) {
    throw new Error(
      tr('peer.node_id_mismatch', { node_id: deriveNodeIdFromPublicKey(publicKeyB64) }),
    )
  }
  const nodeId = deriveNodeIdFromPublicKey(publicKeyB64)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(secret, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(privateKeyPem, 'utf8')),
    cipher.final(),
  ])
  const envelope: EncryptedIdentityEnvelope = {
    version: 1,
    node_id: nodeId,
    public_key: publicKeyB64,
    kdf: {
      name: 'scrypt',
      salt: salt.toString('base64url'),
      n: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    },
    cipher: {
      name: 'aes-256-gcm',
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    },
    ciphertext: ciphertext.toString('base64url'),
  }
  return `${ENCRYPTED_IDENTITY_PREFIX}${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`
}

/** Decrypt an exported identity bundle. A wrong passphrase always throws. */
export function importEncryptedIdentity(
  bundle: string,
  passphrase: string,
): EncryptedIdentityBundle {
  const secret = requirePassphrase(passphrase)
  const raw = typeof bundle === 'string' ? bundle.trim() : ''
  if (!raw.startsWith(ENCRYPTED_IDENTITY_PREFIX)) {
    throw new Error(tr('peer.bundle_invalid', { detail: 'missing prefix' }))
  }
  let envelope: EncryptedIdentityEnvelope
  try {
    const parsed = JSON.parse(
      Buffer.from(raw.slice(ENCRYPTED_IDENTITY_PREFIX.length), 'base64url').toString('utf8'),
    ) as Partial<EncryptedIdentityEnvelope>
    if (
      parsed.version !== 1 ||
      typeof parsed.node_id !== 'string' ||
      typeof parsed.public_key !== 'string' ||
      !parsed.kdf ||
      parsed.kdf.name !== 'scrypt' ||
      typeof parsed.kdf.salt !== 'string' ||
      !parsed.cipher ||
      parsed.cipher.name !== 'aes-256-gcm' ||
      typeof parsed.cipher.iv !== 'string' ||
      typeof parsed.cipher.tag !== 'string' ||
      typeof parsed.ciphertext !== 'string'
    ) {
      throw new Error('unsupported envelope')
    }
    envelope = parsed as EncryptedIdentityEnvelope
  } catch (err) {
    throw new Error(
      tr('peer.bundle_invalid', { detail: err instanceof Error ? err.message : String(err) }),
      { cause: err },
    )
  }
  const salt = Buffer.from(envelope.kdf.salt, 'base64url')
  const iv = Buffer.from(envelope.cipher.iv, 'base64url')
  const tag = Buffer.from(envelope.cipher.tag, 'base64url')
  if (
    salt.length === 0 ||
    iv.length !== 12 ||
    tag.length !== 16 ||
    envelope.kdf.n < 2 ||
    envelope.kdf.n > 32_768 ||
    envelope.kdf.r < 1 ||
    envelope.kdf.r > 16 ||
    envelope.kdf.p < 1 ||
    envelope.kdf.p > 4
  ) {
    throw new Error(tr('peer.bundle_invalid', { detail: 'invalid crypto parameters' }))
  }
  let privateKeyPem: string
  try {
    const key = scryptSync(secret, salt, 32, {
      N: Math.max(2, Math.trunc(envelope.kdf.n)),
      r: Math.max(1, Math.trunc(envelope.kdf.r)),
      p: Math.max(1, Math.trunc(envelope.kdf.p)),
    })
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    privateKeyPem = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new Error(tr('peer.passphrase_wrong'))
  }
  let derivedPublic: string
  try {
    derivedPublic = base64Url(derivePublicKeyFromPrivate(privateKeyPem).raw)
  } catch (err) {
    throw new Error(
      tr('peer.bundle_invalid', { detail: err instanceof Error ? err.message : String(err) }),
      { cause: err },
    )
  }
  if (derivedPublic !== envelope.public_key) {
    throw new Error(tr('peer.node_id_mismatch', { node_id: envelope.node_id }))
  }
  const nodeId = deriveNodeIdFromPublicKey(envelope.public_key)
  if (nodeId !== envelope.node_id) {
    throw new Error(tr('peer.node_id_mismatch', { node_id: envelope.node_id }))
  }
  return {
    node_id: nodeId,
    private_key_pem: privateKeyPem,
    public_key: envelope.public_key,
  }
}

/** A local-key credential provider backed by a persistent node identity. */
export function localKeyCredentialProvider(identity: NodeIdentity): CredentialProvider {
  return {
    kind: 'local_key',
    async getIdentityId() {
      return identity.node_id
    },
    async signChallenge(challenge: Uint8Array) {
      const signature = sign(
        null,
        Buffer.from(challenge),
        privateKeyFromPem(identity.private_key_pem),
      )
      return signature.toString('base64url')
    },
  }
}
