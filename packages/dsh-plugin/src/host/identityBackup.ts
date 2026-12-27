import { stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import {
  exportEncryptedIdentity,
  importEncryptedIdentity,
  validatePrivateIdentity,
} from '@virtualbeings/im-proto/wire'
import type { HumanCredentials } from './im/identity.js'

type Credential = Awaited<ReturnType<HumanCredentials['modifyRecord']>>

interface IdentityBackupOptions<Key extends string> {
  credentials: HumanCredentials<Key> & {
    readRecord(key: Key): Promise<Credential>
  }
  credentialKey: Key
  databasePath: string
}

type IdentityBackupErrorCode =
  | 'identity_passphrase_invalid'
  | 'identity_backup_invalid'
  | 'identity_backup_busy'
  | 'human_identity_missing'
  | 'human_identity_invalid'
  | 'human_identity_exists'
  | 'human_identity_mismatch'
  | 'unavailable'

export class IdentityBackupError extends Error {
  constructor(readonly code: IdentityBackupErrorCode) {
    super(code)
    this.name = 'IdentityBackupError'
  }
}

const MAX_PASSPHRASE_BYTES = 1024
const MAX_BUNDLE_BYTES = 16 * 1024

function requirePassphrase(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value, 'utf8') > MAX_PASSPHRASE_BYTES
  ) {
    throw new IdentityBackupError('identity_passphrase_invalid')
  }
  return value
}

async function readBoundNode(filename: string): Promise<string | undefined> {
  try {
    await stat(filename)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name NOT GLOB 'sqlite_*'`,
      )
      .all()
    if (tables.some(({ name }) => name === 'human_identity')) {
      const bound = db.prepare('SELECT node_id FROM human_identity WHERE slot = 1').get()
      if (bound) {
        if (typeof bound.node_id !== 'string')
          throw new IdentityBackupError('human_identity_invalid')
        return bound.node_id
      }
    }
    for (const { name } of tables) {
      const table = String(name).replaceAll('"', '""')
      // An unbound database must be empty, including a database with tables
      // created by an interrupted first startup.
      if (db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) {
        throw new IdentityBackupError('human_identity_mismatch')
      }
    }
    return undefined
  } finally {
    db.close()
  }
}

export class IdentityBackup<Key extends string = string> {
  private busy = false

  constructor(private readonly options: IdentityBackupOptions<Key>) {}

  export(passphrase: unknown): Promise<{ bundle: string }> {
    return this.run(async () => {
      const secret = requirePassphrase(passphrase)
      const { credentials, credentialKey, databasePath } = this.options
      const credential = await credentials.readRecord(credentialKey)
      if (!credential) throw new IdentityBackupError('human_identity_missing')
      if (credential.kind !== 'grant') throw new IdentityBackupError('human_identity_invalid')
      const identity = await validatePrivateIdentity(credential.payload).catch(() => {
        throw new IdentityBackupError('human_identity_invalid')
      })
      const bound = await readBoundNode(databasePath)
      if (bound !== undefined && bound !== identity.node_id) {
        throw new IdentityBackupError('human_identity_mismatch')
      }
      const bundle = await exportEncryptedIdentity(identity, secret)
      if (Buffer.byteLength(bundle, 'utf8') > MAX_BUNDLE_BYTES) {
        throw new IdentityBackupError('identity_backup_invalid')
      }
      return { bundle }
    })
  }

  restore(bundle: unknown, passphrase: unknown): Promise<{ nodeId: string }> {
    return this.run(async () => {
      const secret = requirePassphrase(passphrase)
      if (
        typeof bundle !== 'string' ||
        !bundle.startsWith('im-id:v1:') ||
        Buffer.byteLength(bundle, 'utf8') > MAX_BUNDLE_BYTES
      ) {
        throw new IdentityBackupError('identity_backup_invalid')
      }
      const { credentials, credentialKey, databasePath } = this.options
      if ((await credentials.readRecord(credentialKey)) !== undefined) {
        throw new IdentityBackupError('human_identity_exists')
      }
      const identity = await importEncryptedIdentity(bundle, secret).catch(() => {
        throw new IdentityBackupError('identity_backup_invalid')
      })
      await credentials.modifyRecord(credentialKey, async (current) => {
        // Repeat the presence check under the provider's write lock, in case
        // another restore or runtime startup provisioned the record meanwhile.
        if (current !== undefined) throw new IdentityBackupError('human_identity_exists')
        const bound = await readBoundNode(databasePath)
        if (bound !== undefined && bound !== identity.node_id) {
          throw new IdentityBackupError('human_identity_mismatch')
        }
        return { kind: 'grant', payload: identity }
      })
      return { nodeId: identity.node_id }
    })
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw new IdentityBackupError('identity_backup_busy')
    this.busy = true
    try {
      return await operation()
    } catch (error) {
      if (error instanceof IdentityBackupError) throw error
      // Neither provider diagnostics nor crypto parser errors belong in RPC output.
      throw new IdentityBackupError('unavailable')
    } finally {
      this.busy = false
    }
  }
}
