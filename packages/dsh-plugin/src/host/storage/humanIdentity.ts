import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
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
import {
  deriveNodeIdFromPublicKey,
  exportEncryptedIdentity,
  importEncryptedIdentity,
  localKeyCredentialProvider,
} from './humanIdentityCrypto.js'
import { serviceOf } from '../dsh/service.js'
import type { DshContext, DshCredentials } from '../dsh/types.js'

interface NodeIdentity {
  node_id: string
  public_key: string
  private_key_pem: string
  created_at: string
  directory: string
}

interface CredentialProvider {
  readonly kind: 'local_key'
  getIdentityId(): Promise<string>
  signChallenge(challenge: Uint8Array): Promise<string>
}

/** DSH Credentials key that owns the human's encrypted-at-rest Ed25519 key. */
export const HUMAN_IDENTITY_CREDENTIAL_KEY = 'coworker/human-identity'
/** File fallback used when a DSH profile has no `credentials` service. */
const HUMAN_KEY_FILE = 'human.key'
/** Always-written public metadata file used for inspection and continuity. */
const HUMAN_PUBLIC_FILE = 'public.json'

const PRIVATE_KEY_PREFIX = 'BEGIN PRIVATE KEY'

export type HumanIdentityStorageBackend = 'dsh_credentials' | 'file'

/**
 * Public view of the human's identity.
 *
 * The private key is deliberately absent: this object is what crosses the RPC
 * boundary and what the Client renders.
 */
export interface HumanIdentityPublicInfo {
  readonly identityId: string
  readonly publicKey: string
  readonly createdAt: string
  readonly credentialKind: 'local_key'
  readonly storageBackend: HumanIdentityStorageBackend
}

export interface HumanIdentityExport {
  readonly bundle: string
  readonly identityId: string
  readonly publicKey: string
}

export interface HumanIdentityOptions {
  readonly ctx: DshContext
  readonly dshHome: string
  readonly now?: () => Date
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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
      // A successful rename already consumed the temporary file.
    }
  }
}

/** Raw 32-byte Ed25519 public key (base64url) derived from a PKCS#8 PEM key. */
function publicKeyFromPrivate(privateKeyPem: string): string {
  const privateKey = createPrivateKey(privateKeyPem)
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  if (der.length < 32) throw new Error('the private key does not contain an Ed25519 public key')
  return der.subarray(der.length - 32).toString('base64url')
}

function validPrivateKey(privateKeyPem: unknown): string | null {
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes(PRIVATE_KEY_PREFIX)) return null
  try {
    createPrivateKey(privateKeyPem)
    return privateKeyPem
  } catch {
    return null
  }
}

/**
 * The human user's own Ed25519 identity, independent of every local CoWorker.
 *
 * Physical isolation: the key never lives under
 * `<dshHome>/coworker/local/<id>/identity/`. It is stored in DSH Credentials (or
 * the dedicated `coworker/identity` file fallback), so rotating or removing a
 * local CoWorker cannot rotate the human identity that peers trust.
 *
 * Cryptographic isolation: the key is only ever used to sign on behalf of the
 * human. Local nodes keep their own `node.key` for peer envelopes.
 */
export class HumanIdentityStore {
  private readonly ctx: DshContext
  private readonly directory: string
  private readonly privateKeyPath: string
  private readonly publicMetadataPath: string
  private readonly now: () => Date
  private identity: NodeIdentity | null = null
  private backend: HumanIdentityStorageBackend = 'file'
  private initialized = false

  constructor(options: HumanIdentityOptions) {
    this.ctx = options.ctx
    this.now = options.now ?? (() => new Date())
    // Deliberately `coworker/identity`, NOT `coworker/local/<id>/identity`.
    this.directory = path.join(path.resolve(options.dshHome), 'coworker', 'identity')
    this.privateKeyPath = path.join(this.directory, HUMAN_KEY_FILE)
    this.publicMetadataPath = path.join(this.directory, HUMAN_PUBLIC_FILE)
  }

  /** Absolute identity directory; exposed for diagnosis and tests. */
  get identityDirectory(): string {
    return this.directory
  }

  /** Absolute fallback private-key path; never written when Credentials is available. */
  get fallbackPrivateKeyPath(): string {
    return this.privateKeyPath
  }

  private credentials(): DshCredentials | undefined {
    return serviceOf<DshCredentials>(this.ctx, 'credentials')
  }

  private async readCredential(): Promise<{
    privateKeyPem: string
    createdAt: string | null
  } | null> {
    const credentials = this.credentials()
    if (!credentials) return null
    try {
      const record = await credentials.readRecord(HUMAN_IDENTITY_CREDENTIAL_KEY)
      const payload = isRecord(record?.payload) ? record?.payload : {}
      const privateKeyPem = validPrivateKey(payload?.['privateKeyPem'])
      if (!privateKeyPem) return null
      const createdAt =
        typeof payload?.['createdAt'] === 'string' && payload['createdAt'].trim()
          ? payload['createdAt'].trim()
          : null
      return { privateKeyPem, createdAt }
    } catch (error) {
      // A Credentials backend failure is not equivalent to a missing identity:
      // generating a replacement could sever the user's established identity.
      throw new Error('Unable to read the stored human identity from DSH Credentials', {
        cause: error,
      })
    }
  }

  private readFallbackFile(): { privateKeyPem: string; createdAt: string | null } | null {
    if (!existsSync(this.privateKeyPath)) return null
    try {
      const privateKeyPem = validPrivateKey(readFileSync(this.privateKeyPath, 'utf8'))
      if (!privateKeyPem) return null
      return { privateKeyPem, createdAt: this.readPublicCreatedAt() }
    } catch {
      return null
    }
  }

  private readPublicCreatedAt(): string | null {
    try {
      const parsed = JSON.parse(readFileSync(this.publicMetadataPath, 'utf8')) as unknown
      if (isRecord(parsed) && typeof parsed['created_at'] === 'string') {
        return parsed['created_at'].trim() || null
      }
    } catch {
      // A missing or malformed public record is rewritten during initialization.
    }
    return null
  }

  /** Persist the private key to Credentials first, then to the 0600 file fallback. */
  private async persistPrivateKey(identity: NodeIdentity): Promise<HumanIdentityStorageBackend> {
    const credentials = this.credentials()
    if (credentials) {
      try {
        await credentials.modifyRecord(HUMAN_IDENTITY_CREDENTIAL_KEY, async () => ({
          kind: 'grant',
          payload: {
            privateKeyPem: identity.private_key_pem,
            publicKey: identity.public_key,
            identityId: identity.node_id,
            createdAt: identity.created_at,
          },
        }))
        return 'dsh_credentials'
      } catch {
        // Fall through to the isolated file so identity initialization never
        // fails on a temporarily unavailable Credentials backend.
      }
    }
    writeFileAtomically(this.privateKeyPath, identity.private_key_pem, 0o600)
    return 'file'
  }

  private writePublicMetadata(identity: NodeIdentity): void {
    writeFileAtomically(
      this.publicMetadataPath,
      `${JSON.stringify(
        {
          kind: 'human',
          identity_id: identity.node_id,
          public_key: identity.public_key,
          created_at: identity.created_at,
        },
        null,
        2,
      )}\n`,
    )
  }

  /** Load the human identity or generate it once. Safe to call repeatedly. */
  async initialize(): Promise<HumanIdentityPublicInfo> {
    if (this.initialized && this.identity) return this.getPublicInfo()
    mkdirSync(this.directory, { recursive: true })
    const credential = await this.readCredential()
    const fallback = credential ? null : this.readFallbackFile()
    const source = credential ?? fallback
    let privateKeyPem: string
    let createdAt: string
    if (source) {
      privateKeyPem = source.privateKeyPem
      createdAt = source.createdAt ?? this.now().toISOString()
    } else {
      const pair = generateKeyPairSync('ed25519')
      privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      createdAt = this.now().toISOString()
    }
    const publicKey = publicKeyFromPrivate(privateKeyPem)
    const identityId = deriveNodeIdFromPublicKey(publicKey)
    const identity: NodeIdentity = {
      node_id: identityId,
      public_key: publicKey,
      private_key_pem: privateKeyPem,
      created_at: createdAt,
      directory: this.directory,
    }
    this.identity = identity
    this.backend = await this.persistPrivateKey(identity)
    this.writePublicMetadata(identity)
    this.initialized = true
    return this.getPublicInfo()
  }

  /** Public metadata only; never includes the private key. */
  getPublicInfo(): HumanIdentityPublicInfo {
    if (!this.identity) throw new Error('the human identity is not initialized')
    return {
      identityId: this.identity.node_id,
      publicKey: this.identity.public_key,
      createdAt: this.identity.created_at,
      credentialKind: 'local_key',
      storageBackend: this.backend,
    }
  }

  /** Export a password-encrypted `coworker-id:v1:` bundle for another device. */
  exportEncrypted(passphrase: string): HumanIdentityExport {
    if (!this.identity) throw new Error('the human identity is not initialized')
    const bundle = exportEncryptedIdentity(
      this.identity.private_key_pem,
      this.identity.public_key,
      passphrase,
    )
    return {
      bundle,
      identityId: this.identity.node_id,
      publicKey: this.identity.public_key,
    }
  }

  /** Import a bundle, persist it, and return the updated public view. */
  async importEncrypted(bundle: string, passphrase: string): Promise<HumanIdentityPublicInfo> {
    const imported = importEncryptedIdentity(bundle, passphrase)
    const publicKey = imported.public_key
    const identityId = deriveNodeIdFromPublicKey(publicKey)
    let createdAt = this.now().toISOString()
    if (this.identity?.node_id === identityId) {
      createdAt = this.identity.created_at
    } else {
      try {
        const publicRecord = JSON.parse(readFileSync(this.publicMetadataPath, 'utf8')) as unknown
        if (
          isRecord(publicRecord) &&
          publicRecord['identity_id'] === identityId &&
          typeof publicRecord['created_at'] === 'string' &&
          publicRecord['created_at'].trim()
        ) {
          createdAt = publicRecord['created_at'].trim()
        }
      } catch {
        // The identity is new to this profile; keep the import timestamp.
      }
    }
    const identity: NodeIdentity = {
      node_id: identityId,
      public_key: publicKey,
      private_key_pem: imported.private_key_pem,
      created_at: createdAt,
      directory: this.directory,
    }
    this.identity = identity
    this.backend = await this.persistPrivateKey(identity)
    this.writePublicMetadata(identity)
    this.initialized = true
    return this.getPublicInfo()
  }

  /**
   * Reserved seam for a future OAuth2/OIDC human credential binding.
   *
   * Callers only depend on `CredentialProvider`, so adding a hosted provider
   * later does not change peer code.
   */
  credentialProvider(): CredentialProvider {
    if (!this.identity) throw new Error('the human identity is not initialized')
    return localKeyCredentialProvider(this.identity)
  }
}
