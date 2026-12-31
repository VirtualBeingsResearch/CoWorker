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

  it('scopes entries and clear to exact UTF-8 prefix bounds and purges expired keys across prefixes', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'im-proto-sqlite-prefix-'))
    const filePath = path.join(directory, 'storage.db')
    let now = 1_000
    try {
      const storage = new SqliteStorage(filePath, { now: () => now })
      await storage.set('node:outbox:a', { id: 'a' })
      await storage.set('node:outbox:z', { id: 'z' })
      // ';' is ':' + 1 in ASCII and must never be included in 'node:outbox:'.
      await storage.set('node:outbox;sibling', { id: 'sibling' })
      await storage.set('node:dedup:1', { id: 'd1' })
      await storage.set('im:room-relay:old', { id: 'old' }, now + 5)
      await storage.set('\uD7FFa', { id: 'bmp-before-surrogate' })
      await storage.set('\uE000a', { id: 'bmp-after-surrogate' })
      await storage.set('\u{10FFFF}a', { id: 'max-cp' })

      expect((await storage.entries('node:outbox:')).map(({ key }) => key)).toEqual([
        'node:outbox:a',
        'node:outbox:z',
      ])
      expect((await storage.entries('\uD7FF')).map(({ key }) => key)).toEqual(['\uD7FFa'])
      expect((await storage.entries('\u{10FFFF}')).map(({ key }) => key)).toEqual(['\u{10FFFF}a'])

      // Advancing past im:room-relay:old expiry purges it even when querying another prefix.
      now = 1_010
      expect((await storage.entries('node:outbox:')).map(({ key }) => key)).toEqual([
        'node:outbox:a',
        'node:outbox:z',
      ])
      expect(await storage.entries('im:room-relay:')).toEqual([])

      await storage.clear('node:outbox:')
      expect(await storage.entries('node:outbox:')).toEqual([])
      expect((await storage.entries('node:outbox;')).map(({ key }) => key)).toEqual([
        'node:outbox;sibling',
      ])
      expect((await storage.entries('node:dedup:')).map(({ key }) => key)).toEqual(['node:dedup:1'])
      storage.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
