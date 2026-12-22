import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SqliteStorage } from '../src/storage/sqlite.js'
import type { JsonKeyValueStore } from '../src/storage/types.js'

async function exerciseStore(store: JsonKeyValueStore, now: () => number): Promise<void> {
  await store.set('rooms:one', { room_id: 'one', members: ['a', 'b'] })
  await store.set('rooms:temporary', { room_id: 'temporary' }, now() + 5)
  await store.set('outbox:one', { priority: 'chat' })
  expect(await store.get('rooms:one')).toEqual({ room_id: 'one', members: ['a', 'b'] })
  expect((await store.entries('rooms:')).map(({ key }) => key)).toEqual([
    'rooms:one',
    'rooms:temporary',
  ])
  expect(await store.delete('outbox:one')).toBe(true)
  expect(await store.delete('outbox:one')).toBe(false)
  await store.clear('rooms:')
  expect(await store.entries()).toEqual([])
}

describe('SQLite JSON storage', () => {
  it('persists JSON values across adapter instances and honors expiry/prefix operations', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'im-proto-sqlite-'))
    const filePath = path.join(directory, 'storage.db')
    let now = 100
    try {
      const first = new SqliteStorage(filePath, { now: () => now })
      await first.set('persistent', { nested: { value: 42 } })
      await first.set('expires', { value: 'short-lived' }, now + 5)
      first.close()

      now += 10
      const second = new SqliteStorage(filePath, { now: () => now })
      expect(await second.get('persistent')).toEqual({ nested: { value: 42 } })
      expect(await second.get('expires')).toBeUndefined()
      expect(await second.entries()).toEqual([
        { key: 'persistent', value: { nested: { value: 42 } } },
      ])
      await second.clear()
      expect(await second.entries()).toEqual([])
      second.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('matches the memory adapter contract for JSON CRUD, prefixes, and expiry', async () => {
    let now = 500
    const storage = new SqliteStorage(':memory:', { now: () => now })
    try {
      await exerciseStore(storage, () => now)
      await storage.set('expires:one', { value: true }, now + 2)
      now += 2
      expect(await storage.entries('expires:')).toEqual([])
    } finally {
      storage.close()
    }
  })

  it('rejects operations after close and rejects non-JSON values', async () => {
    const storage = new SqliteStorage(':memory:')
    await expect(storage.set('bad', () => undefined)).rejects.toThrow('JSON serializable')
    storage.close()
    storage.close()
    await expect(storage.get('key')).rejects.toThrow('Storage is closed')
  })
})
