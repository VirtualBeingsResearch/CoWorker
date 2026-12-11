import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS as POSTGRES_MIGRATIONS } from '@coworker/platform-storage-pg'
import { MIGRATIONS, openSqliteStore } from '@coworker/platform-storage-sqlite'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import { describePlatformStore } from '../../platform-core/test/storageConformance.js'

let dir = ''
const fileOf = (name: string) => path.join(dir, `${name}.db`)
const blobsOf = (name: string) => path.join(dir, `${name}-blobs`)

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'platform-sqlite-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describePlatformStore({
  dialect: 'sqlite',
  open: async (name, options) => {
    if (!options?.reuse)
      await Promise.all(
        ['', '-wal', '-shm'].map((suffix) => rm(`${fileOf(name)}${suffix}`, { force: true })),
      )
    return openSqliteStore({ path: fileOf(name), blobDir: blobsOf(name) })
  },
  columns: async (store, table) =>
    (await store.db.all(`PRAGMA table_info("${table}")`)).map((row) => String(row.name)),
  counterpart: POSTGRES_MIGRATIONS,
})

describe('the SQLite store on its own', () => {
  it('keeps the database in WAL mode, so a reader never waits for a writer', async () => {
    const store = await openSqliteStore({ path: fileOf('wal'), blobDir: blobsOf('wal') })
    try {
      expect(await store.db.get('PRAGMA journal_mode')).toMatchObject({ journal_mode: 'wal' })
    } finally {
      await store.close()
    }
  })

  it('reads what im-proto’s own SqliteStorage wrote, and is read by it the same', async () => {
    // A desktop host may have opened its database through im-proto alone
    // before the platform ever came to it.
    const file = fileOf('interop')
    const imProto = new SqliteStorage(file)
    await imProto.set('rooms:v1:host:team', { room_id: 'team', kind: 'space', n: 1 })
    const store = await openSqliteStore({ path: file, blobDir: blobsOf('interop') })
    try {
      expect(await store.kv.get('rooms:v1:host:team')).toEqual({
        room_id: 'team',
        kind: 'space',
        n: 1,
      })
      await store.kv.set('rooms:v1:host:other', { room_id: 'other', kind: 'dm' })
      expect(await imProto.get('rooms:v1:host:other')).toEqual({ room_id: 'other', kind: 'dm' })
      expect((await imProto.entries('rooms:v1:host:')).map(({ key }) => key)).toEqual([
        'rooms:v1:host:other',
        'rooms:v1:host:team',
      ])
    } finally {
      imProto.close()
      await store.close()
    }
  })

  it('refuses a row that names an account that does not exist', async () => {
    const store = await openSqliteStore({
      path: fileOf('foreign-keys'),
      blobDir: blobsOf('foreign-keys'),
    })
    try {
      await expect(
        store.repos.accounts.putIdentity({
          identity_id: 'idn_01HZX0ORPHAN00000000000',
          account_id: 'acc_01HZX0NOWHERE00000000000',
          issuer: 'https://idp.example.test',
          subject: 's',
          credential_hash: null,
          verified_email: null,
          email_verified: false,
          created_at: '2026-12-12T09:00:00.000Z',
        }),
      ).rejects.toThrow()
    } finally {
      await store.close()
    }
  })

  it('runs in memory when a host wants nothing on disk', async () => {
    const store = await openSqliteStore({ path: ':memory:', blobDir: blobsOf('memory') })
    try {
      await store.kv.set('k', { v: [1, 2, 3] })
      expect(await store.kv.get('k')).toEqual({ v: [1, 2, 3] })
    } finally {
      await store.close()
    }
    await expect(openSqliteStore({ path: ':memory:' })).rejects.toThrow()
    expect(MIGRATIONS.map(({ id }) => id)).toContain('0001_identity')
  })

  it('does not queue work for a connection that has been closed', async () => {
    const store = await openSqliteStore({ path: fileOf('closed'), blobDir: blobsOf('closed') })
    await store.close()
    await expect(store.db.get('SELECT 1 AS one')).rejects.toThrow()
  })
})
