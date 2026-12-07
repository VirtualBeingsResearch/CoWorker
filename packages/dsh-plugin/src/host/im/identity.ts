import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  createImNodeIdentity,
  exportEncryptedIdentity,
  importEncryptedIdentity,
  publicImIdentity,
  validatePrivateIdentity,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
} from '@virtualbeings/im-proto/wire'
import { serviceOf } from '../dsh/service.js'
import type { DshContext, DshCredentials } from '../dsh/types.js'

export const HUMAN_IM_IDENTITY_CREDENTIAL_KEY = 'coworker/human-im-identity'
type Backend = 'dsh_credentials' | 'file'
export interface HumanImIdentityInfo extends ImNodeIdentityPublic {
  created_at: string
  storage_backend: Backend
}
interface IdentityRecord {
  identity: ImNodeIdentity
  created_at: string
}
export interface HumanImIdentityOptions {
  ctx: DshContext
  dshHome: string
  now?: () => Date
}

function atomicWrite(filename: string, value: unknown): void {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(temporary, filename)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** A malformed or temporarily inaccessible credential must never trigger key rotation. */
async function parseRecord(value: unknown): Promise<IdentityRecord> {
  if (
    !value ||
    typeof value !== 'object' ||
    !('identity' in value) ||
    !('created_at' in value) ||
    typeof value.created_at !== 'string'
  ) {
    throw new Error('im_identity_record_invalid')
  }
  return { identity: await validatePrivateIdentity(value.identity), created_at: value.created_at }
}

export class HumanImIdentityStore {
  private readonly directory: string
  private current?: IdentityRecord
  private backend: Backend = 'file'
  private loading?: Promise<HumanImIdentityInfo>
  constructor(private readonly options: HumanImIdentityOptions) {
    this.directory = path.join(path.resolve(options.dshHome), 'coworker', 'human-im')
  }
  private credentials(): DshCredentials | undefined {
    return serviceOf<DshCredentials>(this.options.ctx, 'credentials')
  }
  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString()
  }
  private get file(): string {
    return path.join(this.directory, 'identity.json')
  }
  private async persist(record: IdentityRecord): Promise<void> {
    const credentials = this.credentials()
    if (credentials) {
      try {
        await credentials.modifyRecord(HUMAN_IM_IDENTITY_CREDENTIAL_KEY, async () => ({
          kind: 'grant',
          payload: { ...record },
        }))
        // Once the credential store has accepted the key, remove any old private file.
        rmSync(this.file, { force: true })
        this.backend = 'dsh_credentials'
      } catch {
        atomicWrite(this.file, record)
        this.backend = 'file'
      }
    } else {
      atomicWrite(this.file, record)
      this.backend = 'file'
    }
    this.current = record
    atomicWrite(path.join(this.directory, 'public.json'), this.getPublicInfo())
  }
  initialize(): Promise<HumanImIdentityInfo> {
    if (this.current) return Promise.resolve(this.getPublicInfo())
    return (this.loading ??= this.load().finally(() => {
      this.loading = undefined
    }))
  }
  private async load(): Promise<HumanImIdentityInfo> {
    const credentials = this.credentials()
    let saved: Awaited<ReturnType<DshCredentials['readRecord']>> = undefined
    let credentialReadFailed = false
    try {
      saved = await credentials?.readRecord(HUMAN_IM_IDENTITY_CREDENTIAL_KEY)
    } catch {
      credentialReadFailed = true
    }
    if (saved) {
      this.current = await parseRecord(saved.payload)
      this.backend = 'dsh_credentials'
    } else {
      let record: IdentityRecord
      try {
        record = await parseRecord(JSON.parse(readFileSync(this.file, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (credentialReadFailed)
          throw new Error('im_identity_credential_unavailable', { cause: error })
        // If a public record survives, do not silently replace a missing credential.
        if (existsSync(path.join(this.directory, 'public.json')))
          throw new Error('im_identity_credential_unavailable', { cause: error })
        record = {
          identity: await createImNodeIdentity({ actors: ['default'] }),
          created_at: this.now(),
        }
      }
      await this.persist(record)
    }
    return this.getPublicInfo()
  }
  getIdentity(): ImNodeIdentity {
    if (!this.current) throw new Error('im_identity_unavailable')
    return structuredClone(this.current.identity)
  }
  getPublicInfo(): HumanImIdentityInfo {
    if (!this.current) throw new Error('im_identity_unavailable')
    return {
      ...publicImIdentity(this.current.identity),
      created_at: this.current.created_at,
      storage_backend: this.backend,
    }
  }
  async exportEncrypted(passphrase: string): Promise<{ bundle: string; node_id: string }> {
    const identity = this.getIdentity()
    return {
      bundle: await exportEncryptedIdentity(identity, passphrase),
      node_id: identity.node_id,
    }
  }
  async importEncrypted(bundle: string, passphrase: string): Promise<HumanImIdentityInfo> {
    const identity = await importEncryptedIdentity(bundle, passphrase)
    await this.persist({ identity, created_at: this.now() })
    return this.getPublicInfo()
  }

  /**
   * Drop the stored identity (credential record plus file fallback) so the
   * next `initialize()` mints a fresh node. Call only after an export; the
   * node id changes and old rooms/peers stop trusting this node.
   */
  async reset(): Promise<void> {
    this.current = undefined
    this.loading = undefined
    const credentials = this.credentials()
    if (credentials) {
      try {
        await credentials.deleteRecord(HUMAN_IM_IDENTITY_CREDENTIAL_KEY)
      } catch {
        // A missing record is fine; file cleanup below still runs.
      }
    }
    rmSync(this.file, { force: true })
    rmSync(path.join(this.directory, 'public.json'), { force: true })
  }
  async updateCapabilities(
    capabilities: ImNodeIdentity['capabilities'],
  ): Promise<HumanImIdentityInfo> {
    const current = await this.initialize()
    void current
    const identity = await validatePrivateIdentity({ ...this.getIdentity(), capabilities })
    await this.persist({ ...this.current!, identity })
    return this.getPublicInfo()
  }
}
