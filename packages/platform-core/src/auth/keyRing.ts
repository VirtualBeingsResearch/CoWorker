/**
 * The EdDSA signing keys of a host and the sealing of their private halves.
 *
 * A host has one `active` key that signs new tokens and any number of
 * `verify_only` keys that only verify tokens issued before a rotation. Only the
 * sealed private half is ever stored.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  type webcrypto,
} from 'node:crypto'
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
  SignJWT,
  type JSONWebKeySet,
  type JWK,
  type JWTPayload,
} from 'jose'
import { ulid } from '../ids.js'

export type SigningKeyStatus = 'active' | 'verify_only' | 'retired'

/** One row of `oauth_signing_keys`. */
export interface SigningKeyRecord {
  kid: string
  alg: 'EdDSA'
  public_jwk: JWK
  /** The private JWK, sealed with `sealSecret`. */
  private_jwk_enc: string
  status: SigningKeyStatus
  created_at: string
  rotated_at: string | null
  expires_at: string | null
}

export interface SigningKeyStore {
  list(): Promise<SigningKeyRecord[]>
  /** Inserts or replaces a key by `kid`. */
  put(key: SigningKeyRecord): Promise<void>
}

export class InMemorySigningKeyStore implements SigningKeyStore {
  private readonly rows = new Map<string, SigningKeyRecord>()

  async list(): Promise<SigningKeyRecord[]> {
    return [...this.rows.values()].map((row) => structuredClone(row))
  }
  async put(key: SigningKeyRecord): Promise<void> {
    this.rows.set(key.kid, structuredClone(key))
  }
}

/** The one key length AES-256-GCM takes. */
export const SEALING_KEY_BYTES = 32

/** Derives the 32-byte sealing key from a configured secret of at least 32 characters. */
export function deriveSealingKey(secret: string | Uint8Array): Uint8Array {
  const bytes = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret
  if (bytes.byteLength < 32)
    throw new Error('The platform sealing secret must be at least 32 bytes long')
  return new Uint8Array(createHash('sha256').update(bytes).digest())
}

/** Seals a short secret as `v1.<iv>.<ciphertext>.<tag>`, all base64url. */
export function sealSecret(plaintext: string, key: Uint8Array): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [
    'v1',
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.')
}

/** Opens what `sealSecret` closed. Throws when the key or the sealed text is wrong. */
export function openSecret(sealed: string, key: Uint8Array): string {
  const [version, iv, ciphertext, tag] = sealed.split('.')
  if (version !== 'v1' || !iv || !ciphertext || !tag) throw new Error('Malformed sealed secret')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new Error('The sealed secret could not be opened with this key')
  }
}

const seal = (jwk: JWK, key: Uint8Array) => sealSecret(JSON.stringify(jwk), key)
const unseal = (sealed: string, key: Uint8Array) => JSON.parse(openSecret(sealed, key)) as JWK

/** A public JWK as it is published: key id, algorithm and use are always stated. */
export function publicJwkOf(jwk: JWK, kid: string): JWK {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid, alg: 'EdDSA', use: 'sig' }
}

export class SigningKeyRing {
  private constructor(
    private readonly signing: webcrypto.CryptoKey,
    private readonly keySet: ReturnType<typeof createLocalJWKSet>,
    /** The keys a caller may still verify against: active or in a rotation's grace period. */
    private readonly published: readonly SigningKeyRecord[],
    /** The private halves of the active key, for a provider that signs with them in this process. */
    private readonly privateJwks: JSONWebKeySet,
    /** The kid of the key that signs new tokens. */
    readonly active_kid: string,
  ) {}

  private static live(records: readonly SigningKeyRecord[], now: number): SigningKeyRecord[] {
    return records.filter(
      (record) =>
        record.status !== 'retired' &&
        (record.expires_at === null || Date.parse(record.expires_at) > now),
    )
  }

  /**
   * Opens the ring and makes sure it has an active key, generating and storing
   * one the first time a host runs.
   */
  static async open(options: {
    store: SigningKeyStore
    sealingKey: Uint8Array
    now?: () => Date
  }): Promise<SigningKeyRing> {
    const { store, sealingKey } = options
    const clock = options.now ?? ((): Date => new Date())
    const stored = await store.list()
    let active = stored.find((record) => record.status === 'active')
    if (!active) {
      const generated = await generateKeyPair('EdDSA', { extractable: true })
      active = {
        kid: `pkey_${ulid(clock().getTime())}`,
        alg: 'EdDSA',
        public_jwk: await exportJWK(generated.publicKey),
        private_jwk_enc: seal(await exportJWK(generated.privateKey), sealingKey),
        status: 'active',
        created_at: clock().toISOString(),
        rotated_at: null,
        expires_at: null,
      }
      await store.put(active)
    }
    // The active key is listed once, whether it was read from the store or just made.
    const published = SigningKeyRing.live(
      [...stored.filter((record) => record.kid !== active.kid), active],
      clock().getTime(),
    )
    const privateJwk = unseal(active.private_jwk_enc, sealingKey)
    const imported = await importJWK(privateJwk, 'EdDSA')
    // Only an asymmetric key can sign; `importJWK` also accepts symmetric ones.
    if (imported instanceof Uint8Array)
      throw new Error('The active signing key is not an asymmetric key')
    const keySet = createLocalJWKSet({
      keys: published.map((record) => publicJwkOf(record.public_jwk, record.kid)),
    })
    return new SigningKeyRing(
      imported,
      keySet,
      published,
      { keys: [{ ...privateJwk, kid: active.kid, alg: 'EdDSA', use: 'sig' }] },
      active.kid,
    )
  }

  /** The public keys, for `/.well-known/jwks.json`. */
  jwks(): JSONWebKeySet {
    return { keys: this.published.map((record) => publicJwkOf(record.public_jwk, record.kid)) }
  }

  /** The active private key, for an OIDC provider signing in this process. Never serve or store this. */
  signingJwks(): JSONWebKeySet {
    return structuredClone(this.privateJwks)
  }

  /** Signs with the active key and names it in the header. */
  async sign(payload: JWTPayload): Promise<string> {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', kid: this.active_kid })
      .sign(this.signing)
  }

  /** Verifies a token this host signed with any key that is still published. */
  async verify(
    token: string,
    options: { issuer: string | string[]; audience: string | string[] },
  ): Promise<JWTPayload> {
    const { payload } = await jwtVerify(token, this.keySet, {
      algorithms: ['EdDSA'],
      issuer: options.issuer,
      audience: options.audience,
    })
    return payload
  }
}
