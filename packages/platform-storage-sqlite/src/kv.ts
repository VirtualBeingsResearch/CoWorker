/**
 * `im-proto`'s JSON store, on the connection the platform's own tables use.
 *
 * It keeps the table `im-proto`'s own `SqliteStorage` keeps (`im_proto_kv`),
 * with the same columns and the same reading of an expired entry, so a
 * database that either of them wrote is read the same by the other. What
 * this one adds is that a Space record and the platform rows that go with it
 * can be written in one transaction.
 */
import type { JsonKeyValueStore, StorageEntry } from '@virtualbeings/im-proto/storage'
import type { SqliteDatabase } from './database.js'

const TABLE = 'im_proto_kv'

export class SqliteKvStore implements JsonKeyValueStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = await this.db.get(`SELECT value, expires_at FROM ${TABLE} WHERE key = ?`, [key])
    if (!row) return undefined
    if (row.expires_at !== null && Number(row.expires_at) <= this.now()) {
      await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])
      return undefined
    }
    return JSON.parse(String(row.value)) as T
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
      `INSERT INTO ${TABLE}(key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [key, json, expiresAt ?? null],
    )
  }

  async delete(key: string): Promise<boolean> {
    return (await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])) > 0
  }

  async entries<T = unknown>(prefix = ''): Promise<StorageEntry<T>[]> {
    const rows = await this.db.all(`SELECT key, value, expires_at FROM ${TABLE} ORDER BY key`)
    const now = this.now()
    const live: StorageEntry<T>[] = []
    for (const row of rows) {
      if (!String(row.key).startsWith(prefix)) continue
      if (row.expires_at !== null && Number(row.expires_at) <= now) {
        await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [String(row.key)])
        continue
      }
      live.push({
        key: String(row.key),
        value: JSON.parse(String(row.value)) as T,
        ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
      })
    }
    return live
  }

  async clear(prefix = ''): Promise<void> {
    if (!prefix) {
      await this.db.run(`DELETE FROM ${TABLE}`)
      return
    }
    for (const { key } of await this.entries(prefix))
      await this.db.run(`DELETE FROM ${TABLE} WHERE key = ?`, [key])
  }
}
