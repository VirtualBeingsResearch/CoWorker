/**
 * `im-proto`'s JSON store on PostgreSQL: the table `im_proto_kv`, in the
 * same database as the platform's own tables.
 *
 * This is what lets a Space and everything the platform keeps beside it live
 * in one database with one transaction. A value is a JSON document: it comes
 * back equal to what was written, object for object, though PostgreSQL keeps
 * its keys in its own order.
 */
import type { JsonKeyValueStore, StorageEntry } from '@virtualbeings/im-proto/storage'
import type { PostgresDatabase } from './database.js'

const TABLE = 'im_proto_kv'

export class PostgresKvStore implements JsonKeyValueStore {
  constructor(
    private readonly db: PostgresDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = await this.db.get(`SELECT value, expires_at FROM ${TABLE} WHERE key = ?`, [key])
    if (!row) return undefined
    if (row.expires_at !== null && Number(row.expires_at) <= this.now()) {
      await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])
      return undefined
    }
    return row.value as T
  }

  async set<T>(key: string, value: T, expiresAt?: number): Promise<void> {
    if (!key) throw new TypeError('Storage keys must not be empty')
    if (expiresAt !== undefined && !Number.isFinite(expiresAt))
      throw new TypeError('Storage expiry must be a finite timestamp')
    if (expiresAt !== undefined && expiresAt <= this.now()) {
      await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])
      return
    }
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('Storage values must be JSON serializable')
    await this.db.run(
      `INSERT INTO ${TABLE}(key, value, expires_at) VALUES (?, ?::jsonb, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [key, json, expiresAt ?? null],
    )
  }

  async delete(key: string): Promise<boolean> {
    return (await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])) > 0
  }

  async entries<T = unknown>(prefix = ''): Promise<StorageEntry<T>[]> {
    const rows = await this.db.all(
      `SELECT key, value, expires_at FROM ${TABLE} WHERE starts_with(key, ?) ORDER BY key`,
      [prefix],
    )
    const now = this.now()
    const live: StorageEntry<T>[] = []
    for (const row of rows) {
      if (row.expires_at !== null && Number(row.expires_at) <= now) {
        await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [String(row.key)])
        continue
      }
      live.push({
        key: String(row.key),
        value: row.value as T,
        ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
      })
    }
    return live
  }

  async clear(prefix = ''): Promise<void> {
    if (prefix.length === 0) {
      await this.db.run(`DELETE FROM ${TABLE}`)
      return
    }
    await this.db.run(`DELETE FROM ${TABLE} WHERE starts_with(key, ?)`, [prefix])
  }
}
