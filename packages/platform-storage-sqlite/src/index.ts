/**
 * `@coworker/platform-storage-sqlite`
 *
 * The platform on one SQLite file, for a host that runs on a user's own
 * machine: a CoWorker node or a desktop client. Nothing here compiles: the
 * tables, `im-proto`'s Spaces and the full-text index are `node:sqlite`, and
 * blobs are files beside the database. The same engine runs on PostgreSQL
 * (`@coworker/platform-storage-pg`) and the two are held to one behaviour by
 * the conformance suite.
 */
import path from 'node:path'
import {
  LocalBlobBytes,
  applyMigrations,
  appliedMigrations,
  repositoriesOf,
  type AppliedMigration,
  type PlatformStore,
} from '@coworker/platform-core'
import { SqliteDatabase } from './database.js'
import { SqliteKvStore } from './kv.js'
import { MIGRATIONS } from './migrations/index.js'

export interface SqliteStoreOptions {
  /** The database file, created with its directory when it does not exist. `:memory:` keeps it in memory. */
  path: string
  /** Where blobs are kept. Defaults to a `blobs` directory beside the database file. */
  blobDir?: string
  now?: () => Date
}

/**
 * Opens the database, applies the migrations it has not recorded, and
 * resolves the store.
 */
export async function openSqliteStore(options: SqliteStoreOptions): Promise<PlatformStore> {
  const now = options.now ?? (() => new Date())
  const memory = options.path === ':memory:'
  if (memory && !options.blobDir)
    throw new TypeError('An in-memory database needs a blobDir for its blobs')
  const db = new SqliteDatabase(options.path)
  try {
    await applyMigrations(db, MIGRATIONS, now)
  } catch (thrown) {
    await db.close().catch(() => undefined)
    throw thrown
  }
  const bytes = new LocalBlobBytes(
    options.blobDir ?? path.join(path.dirname(options.path), 'blobs'),
  )
  return {
    dialect: 'sqlite',
    db,
    kv: new SqliteKvStore(db, () => now().getTime()),
    migrations: MIGRATIONS,
    repos: repositoriesOf(db, bytes, now),
    appliedMigrations: (): Promise<AppliedMigration[]> => appliedMigrations(db),
    close: () => db.close(),
  }
}

export { SqliteDatabase } from './database.js'
export { SqliteKvStore } from './kv.js'
export { MIGRATIONS } from './migrations/index.js'
