import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  SHARED_MEMORY_OWNER,
  spriteMemoryOwner,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-archive-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function openEngine(store: InMemoryMemoryStore | FileMemoryStore): Promise<MemoryEngine> {
  const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  await engine.init()
  cleanups.push(() => engine.close())
  return engine
}

describe('InMemoryMemoryStore soft archive', () => {
  it('hides archived records by default and restores them', async () => {
    const store = new InMemoryMemoryStore()
    const engine = await openEngine(store)
    const first = await engine.write('User prefers green tea', { tags: ['drink'] })
    const second = await engine.write('User works in Guangzhou', { tags: ['city'] })
    const id = first.ids[0]!

    expect(await engine.delete(id)).toBe(true)
    expect(await engine.get(id)).toMatchObject({ status: 'archived' })
    expect((await engine.list()).map((record) => record.id)).toEqual(second.ids)
    expect(
      (await engine.list(undefined, 10, { includeArchived: true })).map((record) => record.id),
    ).toEqual(expect.arrayContaining([id, second.ids[0]!]))
    expect(
      (await engine.search({ query: 'green tea', user_id: 'coworker', threshold: 0 })).map(
        (record) => record.id,
      ),
    ).not.toContain(id)
    expect(
      (
        await engine.search({
          query: 'green tea',
          user_id: 'coworker',
          threshold: 0,
          include_archived: true,
        })
      ).map((record) => record.id),
    ).toContain(id)

    const restored = await engine.restore(id)
    expect(restored).toMatchObject({ id, status: 'active' })
    expect(restored?.superseded_by).toBeUndefined()
    expect((await engine.list()).map((record) => record.id)).toContain(id)
  })

  it('marks older records superseded on write and checks the owner boundary', async () => {
    const store = new InMemoryMemoryStore()
    const engine = await openEngine(store)
    const old = await engine.write('User drinks latte daily')
    const replaced = await engine.write('User drinks espresso daily', {
      supersedes: old.ids,
    })
    const newId = replaced.ids[0]!
    expect(replaced.supersededIds).toEqual(old.ids)
    expect(await engine.get(old.ids[0]!)).toMatchObject({
      status: 'superseded',
      superseded_by: newId,
    })
    expect((await engine.list()).map((record) => record.id)).toEqual([newId])

    // A sprite view may not supersede the main line's records.
    const main = await engine.write('Main line fact', { userId: 'agent' })
    const view = engine.createScopedView({ owner: spriteMemoryOwner('scout') })
    const sprite = await view.write('Sprite fact', { supersedes: main.ids })
    expect(sprite.supersededIds).toBeUndefined()
    expect((await engine.get(main.ids[0]!))?.status).toBeUndefined()
  })
})

describe('ScopedMemoryView archive and restore', () => {
  it('restores only records the view may write', async () => {
    const engine = await openEngine(new InMemoryMemoryStore())
    const main = await engine.write('Main line secret', { userId: 'agent' })
    const view = engine.createScopedView({ owner: spriteMemoryOwner('scout') })
    const own = await view.write('Sprite note')
    const shared = await view.write('Shared glossary', { shared: true })

    expect(await view.restore(main.ids[0]!)).toBeNull()
    expect(await view.delete(main.ids[0]!)).toBe(false)

    expect(await view.delete(own.ids[0]!)).toBe(true)
    expect(await view.restore(own.ids[0]!)).toMatchObject({ status: 'active' })

    expect(await view.delete(shared.ids[0]!)).toBe(true)
    expect(await view.restore(shared.ids[0]!)).toMatchObject({ status: 'active' })
    expect((await engine.get(shared.ids[0]!))?.user_id).toBe(SHARED_MEMORY_OWNER)
  })
})

describe('FileMemoryStore soft archive', () => {
  it('moves the file into owner/archive, restores it, and can purge it', async () => {
    const dir = tempDir()
    const store = new FileMemoryStore(dir)
    const engine = await openEngine(store)
    const written = await engine.write('Obsidian archive note', {
      category: 'knowledge',
      tags: ['archive'],
    })
    const id = written.ids[0]!
    const [fileName] = readdirSync(path.join(dir, 'main'))
    const livePath = path.join(dir, 'main', fileName!)
    expect(existsSync(livePath)).toBe(true)
    const original = readFileSync(livePath, 'utf8')
    expect(original).toContain('status: "active"')

    expect(await engine.delete(id)).toBe(true)
    const archivePath = path.join(dir, 'main', 'archive', fileName!)
    expect(existsSync(livePath)).toBe(false)
    expect(existsSync(archivePath)).toBe(true)
    expect(readFileSync(archivePath, 'utf8')).toContain('status: "archived"')
    expect(await engine.get(id)).toMatchObject({
      status: 'archived',
      content: 'Obsidian archive note',
    })
    expect(await engine.list()).toEqual([])
    expect(await engine.list(undefined, 10, { includeArchived: true })).toHaveLength(1)
    // Archived rows are invisible to hash deduplication, so the fact can be written again.
    expect(await engine.write('Obsidian archive note')).toMatchObject({ status: 'stored' })

    const restored = await engine.restore(id)
    expect(restored).toMatchObject({ status: 'active' })
    expect(existsSync(livePath)).toBe(true)
    expect(existsSync(archivePath)).toBe(false)
    expect((await engine.list()).map((record) => record.id)).toContain(id)

    expect(await engine.delete(id, { hard: true })).toBe(true)
    expect(existsSync(livePath)).toBe(false)
    expect(await engine.get(id)).toBeNull()
  })

  it('survives a reload with archived records still hidden by default', async () => {
    const dir = tempDir()
    const first = new FileMemoryStore(dir)
    const engine = await openEngine(first)
    const written = await engine.write('Reloadable archived note')
    const id = written.ids[0]!
    const hash = (await engine.get(id))!.hash
    await engine.delete(id, { status: 'superseded', supersededBy: 'replacement-id' })

    const reopened = new FileMemoryStore(dir)
    await reopened.init()
    cleanups.push(() => reopened.close())
    expect(await reopened.get(id)).toMatchObject({
      status: 'superseded',
      superseded_by: 'replacement-id',
    })
    expect(await reopened.list('agent')).toEqual([])
    expect(await reopened.list('agent', 10, { includeArchived: true })).toHaveLength(1)
    expect(await reopened.findByHash('agent', hash)).toBeNull()
  })
})
