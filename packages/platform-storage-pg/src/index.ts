/**
 * `@coworker/platform-storage-pg`
 *
 * The platform on PostgreSQL 17, for a standalone deployment: the tables,
 * `im-proto`'s Spaces and the full-text index in one database, and blobs on
 * a volume or in an S3 bucket. The same engine runs on SQLite
 * (`@coworker/platform-storage-sqlite`) and the two are held to one
 * behaviour by the conformance suite.
 */
import { Pool } from 'pg'
import {
  LocalBlobBytes,
  applyMigrations,
  appliedMigrations,
  repositoriesOf,
  type AppliedMigration,
  type BlobBytes,
  type PlatformStore,
} from '@coworker/platform-core'
import { PostgresDatabase } from './database.js'
import { PostgresKvStore } from './kv.js'
import { MIGRATIONS } from './migrations/index.js'
import { S3BlobBytes, type S3BlobOptions } from './s3.js'

export interface PostgresStoreOptions {
  /** `postgresql://user:password@host:5432/database`. Omitted when the host brings its own pool. */
  connectionString?: string
  /** A pool the host already runs. It is ended when the store is closed. */
  pool?: Pool
  /**
   * The schema the platform's tables live in, created when it does not
   * exist. It needs a connection string: the store sets the search path of
   * its own connections, and leaves a host's pool as the host set it up.
   */
  schema?: string
  /** Where blobs are kept. Defaults to a `blobs` directory of the working directory. */
  blobs?: { kind: 'local'; dir: string } | ({ kind: 's3' } & S3BlobOptions)
  now?: () => Date
}

const SCHEMA = /^[a-z_][a-z0-9_]*$/
const DEFAULT_BLOB_DIR = 'blobs'

/** Opens the database, applies the migrations it has not recorded, and resolves the store. */
export async function openPostgresStore(options: PostgresStoreOptions): Promise<PlatformStore> {
  const now = options.now ?? (() => new Date())
  const schema = options.schema
  if (!options.pool && !options.connectionString)
    throw new TypeError('A store needs a connection string or a pool')
  if (schema !== undefined && (!SCHEMA.test(schema) || !options.connectionString))
    throw new TypeError(
      'A schema is letters, digits and underscores, and needs a connection string',
    )
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...(schema ? { options: `-c search_path=${schema}` } : {}),
    })
  const db = new PostgresDatabase(pool)
  try {
    if (schema) await db.script(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
    await applyMigrations(db, MIGRATIONS, now)
  } catch (thrown) {
    await db.close().catch(() => undefined)
    throw thrown
  }
  return {
    dialect: 'postgres',
    db,
    kv: new PostgresKvStore(db, () => now().getTime()),
    migrations: MIGRATIONS,
    repos: repositoriesOf(db, blobBytesOf(options.blobs), now),
    appliedMigrations: (): Promise<AppliedMigration[]> => appliedMigrations(db),
    close: () => db.close(),
  }
}

const blobBytesOf = (blobs: PostgresStoreOptions['blobs']): BlobBytes =>
  !blobs || blobs.kind === 'local'
    ? new LocalBlobBytes(blobs?.dir ?? DEFAULT_BLOB_DIR)
    : new S3BlobBytes(blobs)

export { PostgresDatabase, numbered } from './database.js'
export { PostgresKvStore } from './kv.js'
export { MIGRATIONS } from './migrations/index.js'
export { S3BlobBytes, ensureS3Bucket, type S3BlobOptions } from './s3.js'
