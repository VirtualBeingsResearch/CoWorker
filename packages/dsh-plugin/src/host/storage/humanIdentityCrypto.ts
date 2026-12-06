import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  scryptSync,
  sign,
} from 'node:crypto'
interface CredentialIdentity {
  node_id: string
  private_key_pem: string
}

const IDENTITY_PREFIX = 'coworker-id:v1:'
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1

type JsonRecord = Record<string, unknown>

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type IdentityBundle = { node_id: string; private_key_pem: string; public_key: string }

function decodePublicKey(value: string): Buffer {
  if (value.includes('BEGIN PUBLIC KEY')) {
    const der = createPublicKey(value).export({ format: 'der', type: 'spki' })
    if (der.length < 32) throw new Error('invalid Ed25519 public key')
    return der.subarray(der.length - 32)
  }
  const raw = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (raw.length !== 32) throw new Error('invalid Ed25519 public key')
  return raw
}

function publicKeyFromPrivate(privateKeyPem: string): Buffer {
  const der = createPublicKey(createPrivateKey(privateKeyPem)).export({
    format: 'der',
    type: 'spki',
  })
  if (der.length < 32) throw new Error('invalid Ed25519 private key')
  return der.subarray(der.length - 32)
}

export function deriveNodeIdFromPublicKey(publicKey: string): string {
  const digest = createHash('sha256').update(decodePublicKey(publicKey)).digest().subarray(0, 12)
  return `cw_${digest.toString('base64url')}`
}

function requirePassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || !passphrase) throw new Error('passphrase is required')
  return passphrase
}

export function exportEncryptedIdentity(
  privateKeyPem: string,
  publicKey: string,
  passphrase: string,
): string {
  const secret = requirePassphrase(passphrase)
  if (!publicKeyFromPrivate(privateKeyPem).equals(decodePublicKey(publicKey))) {
    throw new Error('identity public key does not match private key')
  }
  const nodeId = deriveNodeIdFromPublicKey(publicKey)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(secret, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(privateKeyPem, 'utf8'), cipher.final()])
  const envelope = {
    version: 1,
    node_id: nodeId,
    public_key: publicKey,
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
  return IDENTITY_PREFIX + Buffer.from(JSON.stringify(envelope)).toString('base64url')
}

export function importEncryptedIdentity(bundle: string, passphrase: string): IdentityBundle {
  const secret = requirePassphrase(passphrase)
  if (!bundle.startsWith(IDENTITY_PREFIX)) throw new Error('invalid identity bundle prefix')
  const envelope = JSON.parse(
    Buffer.from(bundle.slice(IDENTITY_PREFIX.length), 'base64url').toString(),
  ) as JsonRecord
  const kdf = envelope.kdf
  const cipher = envelope.cipher
  if (
    envelope.version !== 1 ||
    typeof envelope.node_id !== 'string' ||
    typeof envelope.public_key !== 'string' ||
    !isJsonRecord(kdf) ||
    kdf.name !== 'scrypt' ||
    !isJsonRecord(cipher) ||
    cipher.name !== 'aes-256-gcm' ||
    typeof envelope.ciphertext !== 'string'
  )
    throw new Error('invalid identity bundle')
  const salt = String(kdf.salt)
  const n = Number(kdf.n)
  const r = Number(kdf.r)
  const p = Number(kdf.p)
  const iv = String(cipher.iv)
  const tag = String(cipher.tag)
  const saltBytes = Buffer.from(salt, 'base64url')
  const ivBytes = Buffer.from(iv, 'base64url')
  const tagBytes = Buffer.from(tag, 'base64url')
  if (
    !saltBytes.length ||
    ivBytes.length !== 12 ||
    tagBytes.length !== 16 ||
    n !== SCRYPT_N ||
    r !== SCRYPT_R ||
    p !== SCRYPT_P
  ) {
    throw new Error('invalid identity bundle parameters')
  }
  let privateKeyPem: string
  try {
    const key = scryptSync(secret, saltBytes, 32, { N: n, r, p })
    const decipher = createDecipheriv('aes-256-gcm', key, ivBytes)
    decipher.setAuthTag(tagBytes)
    privateKeyPem = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch (error) {
    throw new Error('identity passphrase is incorrect or bundle is corrupt', { cause: error })
  }
  if (!publicKeyFromPrivate(privateKeyPem).equals(decodePublicKey(envelope.public_key))) {
    throw new Error('identity public key does not match private key')
  }
  const nodeId = deriveNodeIdFromPublicKey(envelope.public_key)
  if (nodeId !== envelope.node_id) throw new Error('identity node id does not match public key')
  return { node_id: nodeId, private_key_pem: privateKeyPem, public_key: envelope.public_key }
}

export function localKeyCredentialProvider(identity: CredentialIdentity) {
  return {
    kind: 'local_key' as const,
    getIdentityId: async () => identity.node_id,
    signChallenge: async (challenge: Uint8Array) =>
      sign(null, Buffer.from(challenge), createPrivateKey(identity.private_key_pem)).toString(
        'base64url',
      ),
  }
}
