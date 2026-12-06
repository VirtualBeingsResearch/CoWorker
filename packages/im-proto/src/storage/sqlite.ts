import { DatabaseSync } from 'node:sqlite'
import type { JsonKeyValueStore, StorageEntry } from './types.js'

const TABLE_NAME = 'im_proto_kv'

function cloneJson<T>(value: T): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new TypeError('Storage values must be JSON serializable')
  return serialized
}

/** Node 24+ SQLite-backed implementation of the asynchronous JSON store contract. */
export class SqliteStorage implements JsonKeyValueStore {
  private readonly database: DatabaseSync
  private readonly now: () => number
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
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    this.assertOpen()
    const row = this.database
      .prepare(`SELECT value, expires_at FROM ${TABLE_NAME} WHERE key = ?`)
      .get(key) as { value: string; expires_at: number | null } | undefined
    if (!row) return undefined
    if (row.expires_at !== null && row.expires_at <= this.now()) {
      this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`).run(key)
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
      this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`).run(key)
      return
    }
    const json = cloneJson(value)
    this.database
      .prepare(
        `INSERT INTO ${TABLE_NAME}(key, value, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      )
      .run(key, json, expiresAt ?? null)
  }

  async delete(key: string): Promise<boolean> {
    this.assertOpen()
    const result = this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`).run(key)
    return result.changes > 0
  }

  async entries<T = unknown>(prefix = ''): Promise<StorageEntry<T>[]> {
    this.assertOpen()
    const rows = this.database
      .prepare(`SELECT key, value, expires_at FROM ${TABLE_NAME} ORDER BY key`)
      .all() as {
      key: string
      value: string
      expires_at: number | null
    }[]
    const result: StorageEntry<T>[] = []
    const expired: string[] = []
    const now = this.now()
    for (const row of rows) {
      if (!row.key.startsWith(prefix)) continue
      if (row.expires_at !== null && row.expires_at <= now) {
        expired.push(row.key)
        continue
      }
      result.push({
        key: row.key,
        value: JSON.parse(row.value) as T,
        ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
      })
    }
    if (expired.length) {
      const remove = this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`)
      for (const key of expired) remove.run(key)
    }
    return result
  }

  async clear(prefix = ''): Promise<void> {
    this.assertOpen()
    if (!prefix) {
      this.database.prepare(`DELETE FROM ${TABLE_NAME}`).run()
      return
    }
    const keys = await this.entries(prefix)
    const remove = this.database.prepare(`DELETE FROM ${TABLE_NAME} WHERE key = ?`)
    for (const { key } of keys) remove.run(key)
  }

  close(): void {
    if (this.closed) return
    this.database.close()
    this.closed = true
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Storage is closed')
  }
}

export { SqliteStorage as SQLiteStorage }
export type { JsonKeyValueStore, StorageEntry } from './types.js'
