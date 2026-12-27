import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { JsonKeyValueStore, StorageEntry } from './types.js'

const TABLE_NAME = 'im_proto_kv'

function cloneJson<T>(value: T): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new TypeError('Storage values must be JSON serializable')
  return serialized
}

/**
 * Compute the exclusive UTF-8 BINARY-collation upper bound for keys starting
 * with `prefix`, or `undefined` when no tighter upper bound exists.
 */
function prefixUpperBound(prefix: string): string | undefined {
  if (!prefix) return undefined
  const codePoints: number[] = []
  for (const ch of prefix) {
    const cp = ch.codePointAt(0)!
    // Lone surrogates do not round-trip cleanly into SQLite UTF-8; fall back to >= + startsWith.
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined
    codePoints.push(cp)
  }
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const cp = codePoints[i]!
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1
      return String.fromCodePoint(...codePoints.slice(0, i), next)
    }
  }
  return undefined
}

/** Node 24+ SQLite-backed implementation of the asynchronous JSON store contract. */
export class SqliteStorage implements JsonKeyValueStore {
  private readonly database: DatabaseSync
  private readonly now: () => number
  private readonly stmtGet: StatementSync
  private readonly stmtSet: StatementSync
  private readonly stmtDelete: StatementSync
  private readonly stmtHasExpired: StatementSync
  private readonly stmtPurgeExpired: StatementSync
  private readonly stmtEntriesAll: StatementSync
  private readonly stmtEntriesRange: StatementSync
  private readonly stmtEntriesFrom: StatementSync
  private readonly stmtClearAll: StatementSync
  private readonly stmtClearRange: StatementSync
  private readonly stmtKeysFrom: StatementSync
  private closed = false

  constructor(filePath = ':memory:', options: { now?: () => number } = {}) {
    this.database = new DatabaseSync(filePath)
    this.now = options.now ?? Date.now
    this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL,
        expires_at INTEGER
      ) WITHOUT ROWID`,
    )
    this.database.exec(
      `CREATE INDEX IF NOT EXISTS ${TABLE_NAME}_expires_at ON ${TABLE_NAME}(expires_at)`,
    )
    this.stmtGet = this.database.prepare(
      `SELECT value, expires_at FROM ${TABLE_NAME} WHERE key = ?`,
    )
    this.stmtSet = this.database.prepare(
      `INSERT INTO ${TABLE_NAME}(key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
    )
    this.stmtDelete = this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`)
    this.stmtHasExpired = this.database.prepare(
      `SELECT 1 FROM ${TABLE_NAME} WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 1`,
    )
    this.stmtPurgeExpired = this.database.prepare(
      `DELETE FROM ${TABLE_NAME} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
    )
    this.stmtEntriesAll = this.database.prepare(
      `SELECT key, value, expires_at FROM ${TABLE_NAME}
       WHERE expires_at IS NULL OR expires_at > ?
       ORDER BY key`,
    )
    this.stmtEntriesRange = this.database.prepare(
      `SELECT key, value, expires_at FROM ${TABLE_NAME}
       WHERE key >= ? AND key < ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY key`,
    )
    this.stmtEntriesFrom = this.database.prepare(
      `SELECT key, value, expires_at FROM ${TABLE_NAME}
       WHERE key >= ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY key`,
    )
    this.stmtClearAll = this.database.prepare(`DELETE FROM ${TABLE_NAME}`)
    this.stmtClearRange = this.database.prepare(
      `DELETE FROM ${TABLE_NAME} WHERE key >= ? AND key < ?`,
    )
    this.stmtKeysFrom = this.database.prepare(
      `SELECT key FROM ${TABLE_NAME} WHERE key >= ? ORDER BY key`,
    )
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    this.assertOpen()
    const row = this.stmtGet.get(key) as { value: string; expires_at: number | null } | undefined
    if (!row) return undefined
    if (row.expires_at !== null && row.expires_at <= this.now()) {
      this.stmtDelete.run(key)
      return undefined
    }
    return JSON.parse(row.value) as T
  }

  async set<T>(key: string, value: T, expiresAt?: number): Promise<void> {
    this.assertOpen()
    if (!key) throw new TypeError('Storage keys must not be empty')
    if (expiresAt !== undefined && !Number.isFinite(expiresAt)) {
      throw new TypeError('Storage expiry must be a finite timestamp')
    }
    if (expiresAt !== undefined && expiresAt <= this.now()) {
      this.stmtDelete.run(key)
      return
    }
    const json = cloneJson(value)
    this.stmtSet.run(key, json, expiresAt ?? null)
  }

  async delete(key: string): Promise<boolean> {
    this.assertOpen()
    const result = this.stmtDelete.run(key)
    return result.changes > 0
  }

  async entries<T = unknown>(prefix = ''): Promise<StorageEntry<T>[]> {
    this.assertOpen()
    const now = this.now()
    this.purgeExpired(now)
    const upper = prefixUpperBound(prefix)
    const rows = (
      !prefix
        ? this.stmtEntriesAll.all(now)
        : upper !== undefined
          ? this.stmtEntriesRange.all(prefix, upper, now)
          : this.stmtEntriesFrom.all(prefix, now)
    ) as {
      key: string
      value: string
      expires_at: number | null
    }[]
    const result: StorageEntry<T>[] = []
    for (const row of rows) {
      if (prefix && !row.key.startsWith(prefix)) continue
      result.push({
        key: row.key,
        value: JSON.parse(row.value) as T,
        ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
      })
    }
    return result
  }

  async clear(prefix = ''): Promise<void> {
    this.assertOpen()
    if (!prefix) {
      this.stmtClearAll.run()
      return
    }
    const upper = prefixUpperBound(prefix)
    if (upper !== undefined) {
      this.stmtClearRange.run(prefix, upper)
      return
    }
    const rows = this.stmtKeysFrom.all(prefix) as { key: string }[]
    for (const { key } of rows) {
      if (key.startsWith(prefix)) this.stmtDelete.run(key)
    }
  }

  close(): void {
    if (this.closed) return
    this.database.close()
    this.closed = true
  }

  private purgeExpired(now: number): void {
    if (this.stmtHasExpired.get(now) !== undefined) {
      this.stmtPurgeExpired.run(now)
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Storage is closed')
  }
}

export { SqliteStorage as SQLiteStorage }
export type { JsonKeyValueStore, StorageEntry } from './types.js'
