import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import { MIGRATIONS as SQLITE_MIGRATIONS } from '@coworker/platform-storage-sqlite'
import type { PlatformStore } from '@coworker/platform-core'
import {
  numbered,
  openPostgresStore,
  type PostgresStoreOptions,
  type S3BlobOptions,
} from '@coworker/platform-storage-pg'
import {
  describePlatformStore,
  type ConformanceTarget,
} from '../../platform-core/test/storageConformance.js'

/**
 * The database the suite runs against. `docker-compose.storage-test.yaml` at
 * the root of the repository starts one with these credentials, and an
 * S3-compatible store beside it for the blobs:
 *
 *     docker compose -f docker-compose.storage-test.yaml up -d
 */
const DATABASE =
  process.env['PLATFORM_TEST_DATABASE_URL'] ??
  'postgres://platform:platform_test_only@127.0.0.1:55432/coworker_platform'

/**
 * An S3-compatible store for the blobs, named by `PLATFORM_TEST_S3_ENDPOINT`.
 * A run gets a bucket of its own, so that what an earlier run left in the
 * store cannot answer for it.
 */
const S3 = process.env['PLATFORM_TEST_S3_ENDPOINT']
  ? ({
      kind: 's3',
      endpoint: process.env['PLATFORM_TEST_S3_ENDPOINT'],
      bucket: `${process.env['PLATFORM_TEST_S3_BUCKET'] ?? 'coworker-platform-test'}-${process.pid.toString(36)}`,
      accessKeyId: process.env['PLATFORM_TEST_S3_ACCESS_KEY'] ?? 'platform_test_only',
      secretAccessKey: process.env['PLATFORM_TEST_S3_SECRET_KEY'] ?? 'platform_test_only',
    } as const)
  : undefined

const clientOf = (store: S3BlobOptions) =>
  new S3Client({
    endpoint: store.endpoint,
    region: store.region ?? 'us-east-1',
    forcePathStyle: store.forcePathStyle ?? true,
    credentials: {
      accessKeyId: store.accessKeyId,
      secretAccessKey: store.secretAccessKey,
    },
  })

const reason = (thrown: unknown): string =>
  thrown instanceof Error ? `${thrown.name}: ${thrown.message.split('\n')[0]}` : String(thrown)

/** Asks the database for its version, and answers why it could not be reached. */
const reachDatabase = async (): Promise<string | undefined> => {
  const probe = new Pool({ connectionString: DATABASE, connectionTimeoutMillis: 3_000 })
  try {
    await probe.query('SELECT version()')
    return undefined
  } catch (thrown) {
    return reason(thrown)
  } finally {
    await probe.end().catch(() => undefined)
  }
}

/** Asks the store for its buckets, and answers why it could not be reached. */
const reachStore = async (): Promise<string | undefined> => {
  const probe = clientOf(S3!)
  try {
    await probe.send(new ListObjectsV2Command({ Bucket: 'any', MaxKeys: 1 }))
    return undefined
  } catch (thrown) {
    // A bucket that is not there is an answer too: the store was reached.
    return reason(thrown).includes('NoSuchBucket') ? undefined : reason(thrown)
  } finally {
    probe.destroy()
  }
}

const databaseUnreachable = await reachDatabase()
const storeUnreachable = S3 ? await reachStore() : undefined
const HOW_TO_START =
  'Start them with "docker compose -f docker-compose.storage-test.yaml up -d", or set PLATFORM_TEST_DATABASE_URL.'
const NO_STORE =
  'no S3 store is configured: set PLATFORM_TEST_S3_ENDPOINT to run the blobs against an S3-compatible store'

// Continuous integration sets this: a suite that was skipped has verified nothing.
if (process.env['PLATFORM_TEST_REQUIRED'] === '1') {
  if (databaseUnreachable)
    throw new Error(
      `The PostgreSQL suite is required, and the database could not be reached: ${databaseUnreachable}. ${HOW_TO_START}`,
    )
  if (storeUnreachable)
    throw new Error(
      `The S3 suite is required, and the store could not be reached: ${storeUnreachable}. ${HOW_TO_START}`,
    )
}

const schemaOf = (name: string, prefix: string) =>
  `${prefix}_${name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`

const columns = async (store: PlatformStore, table: string) =>
  (
    await store.db.all(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`,
      [table],
    )
  ).map((row) => String(row.column_name))

let dir = ''
const blobsOf = (name: string) => path.join(dir, `${name}-blobs`)

/** One connection pool for the statements around a case, such as dropping its schema. */
const control = databaseUnreachable ? undefined : new Pool({ connectionString: DATABASE })
/** One client for the statements around a run: the bucket of this run, made and then removed. */
const store = S3 && !storeUnreachable ? clientOf(S3) : undefined

/** A store on its own schema per case; a case that does not continue one starts from nothing. */
const target = (
  prefix: string,
  blobs: (name: string) => PostgresStoreOptions['blobs'],
  unavailable?: string,
): ConformanceTarget => ({
  dialect: 'postgres',
  ownColumns: {
    documents: ['search_vector'],
    work_items: ['search_vector'],
    drive_nodes: ['search_vector'],
  },
  ...(unavailable ? { unavailable } : {}),
  open: async (name, options) => {
    const schema = schemaOf(name, prefix)
    if (!options?.reuse) await control!.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    return openPostgresStore({ connectionString: DATABASE, schema, blobs: blobs(name) })
  },
  columns,
  counterpart: SQLITE_MIGRATIONS,
})

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'platform-postgres-'))
  if (S3 && store) {
    await store.send(new CreateBucketCommand({ Bucket: S3.bucket })).catch((thrown: unknown) => {
      const name = thrown instanceof Error ? thrown.name : ''
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw thrown
    })
  }
})
afterAll(async () => {
  await control?.end().catch(() => undefined)
  if (S3 && store) {
    const listed = await store
      .send(new ListObjectsV2Command({ Bucket: S3.bucket }))
      .catch(() => undefined)
    const objects = listed?.Contents?.flatMap(({ Key }) => (Key ? [{ Key }] : []))
    if (objects?.length)
      await store.send(
        new DeleteObjectsCommand({ Bucket: S3.bucket, Delete: { Objects: objects } }),
      )
    await store.send(new DeleteBucketCommand({ Bucket: S3.bucket })).catch(() => undefined)
    store.destroy()
  }
  await rm(dir, { recursive: true, force: true })
})

describePlatformStore(
  target(
    'cw_test',
    (name) => ({ kind: 'local', dir: blobsOf(name) }),
    databaseUnreachable && `${databaseUnreachable}. ${HOW_TO_START}`,
  ),
)

describePlatformStore(
  target(
    'cw_s3_test',
    () => S3 ?? { kind: 'local', dir: blobsOf('unused') },
    !S3 ? NO_STORE : storeUnreachable ? `${storeUnreachable}. ${HOW_TO_START}` : undefined,
  ),
)

describe('the PostgreSQL store on its own', () => {
  it('numbers the parameters of a statement written with `?`, in order', () => {
    const written = `SELECT ? WHERE "a?b" = ? AND b = 'x?y' AND c = 'it''s ?' -- why ?\n LIMIT ?`
    expect(numbered(written)).toBe(
      `SELECT $1 WHERE "a?b" = $2 AND b = 'x?y' AND c = 'it''s ?' -- why ?\n LIMIT $3`,
    )
    // A `?` inside a string, a quoted name or a comment is part of that text, not a parameter.
    expect(numbered('SELECT 1')).toBe('SELECT 1')
    // A string that never ends is copied as it is, and does not turn the numbering around.
    expect(numbered(`SELECT 'open ? AND ?`)).toBe(`SELECT 'open ? AND ?`)
  })

  it.skipIf(Boolean(databaseUnreachable))(
    'keeps the platform’s tables in the schema it is given',
    async () => {
      const schema = schemaOf('own_schema', 'cw_test')
      await control!.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      const opened = await openPostgresStore({
        connectionString: DATABASE,
        schema,
        blobs: { kind: 'local', dir: blobsOf('own-schema') },
      })
      try {
        expect(
          await opened.db.all(
            `SELECT table_schema FROM information_schema.tables WHERE table_schema = ? AND table_name = ?`,
            [schema, 'accounts'],
          ),
        ).toEqual([{ table_schema: schema }])
      } finally {
        await opened.close()
        await control!.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      }
    },
  )

  it('refuses what it cannot open, before it connects', async () => {
    await expect(openPostgresStore({})).rejects.toThrow('connection string or a pool')
    await expect(
      openPostgresStore({ connectionString: DATABASE, schema: 'cw; drop' }),
    ).rejects.toThrow('schema')
    // A host's own pool is left alone: its search path is the host's to set.
    const own = new Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
    try {
      await expect(openPostgresStore({ pool: own, schema: 'cw_needs_a_string' })).rejects.toThrow(
        'connection string',
      )
    } finally {
      await own.end().catch(() => undefined)
    }
  })
})
