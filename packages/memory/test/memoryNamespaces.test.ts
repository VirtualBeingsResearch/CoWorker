import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_USER_ID } from '@coworker/contracts'
import {
  FileMemoryStore,
  MAIN_MEMORY_OWNER,
  MemoryEngine,
  NoopEmbedder,
  SHARED_MEMORY_OWNER,
  InMemoryMemoryStore,
  isSpriteMemoryOwner,
  spriteMemoryOwner,
  type MemoryAccess,
  type MemoryStore,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-ns-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createEngine(backend: 'file' | 'memory'): MemoryEngine {
  const store =
    backend === 'file'
      ? new FileMemoryStore(path.join(tempDir(), 'memories'))
      : new InMemoryMemoryStore()
  const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  cleanups.push(async () => engine.close())
  return engine
}

/**
 * Recalls like `query_memory` does on each backend: a search when the store has
 * one, otherwise the records it lists. The file backend deliberately has no
 * search engine.
 */
async function recall(
  access: MemoryAccess,
  query: string,
  filter: { tags?: string[] } = {},
): Promise<Array<{ id: string }>> {
  if (access.supportsSearch) {
    return access.search({ query, top_k: 10, ...(filter.tags ? { tags: filter.tags } : {}) })
  }
  const records = await access.list(undefined, 100, filter)
  const needle = query.toLowerCase()
  return records.filter((record) => record.content.toLowerCase().includes(needle))
}

describe('memory namespaces', () => {
  it('keeps the main owner compatible and builds safe sprite namespaces', () => {
    expect(MAIN_MEMORY_OWNER).toBe(AGENT_USER_ID)
    expect(SHARED_MEMORY_OWNER).toBe('shared')
    expect(spriteMemoryOwner('scout')).toBe('sprite:scout')
    expect(isSpriteMemoryOwner('sprite:scout')).toBe(true)
    expect(isSpriteMemoryOwner('shared')).toBe(false)
    expect(isSpriteMemoryOwner(MAIN_MEMORY_OWNER)).toBe(false)
    expect(() => spriteMemoryOwner('../escape')).toThrow()
  })

  for (const backend of ['file', 'memory'] as const) {
    describe(`${backend} backend`, () => {
      it('isolates owner writes and makes a scoped view recall own and shared only', async () => {
        const engine = createEngine(backend)
        await engine.init()
        const spriteOwner = spriteMemoryOwner('scout')
        const mainId = (await engine.write('main secret handoff', { category: 'knowledge' }))
          .ids[0]!
        const ownId = (await engine.write('sprite scout field notes', { userId: spriteOwner }))
          .ids[0]!
        const sharedId = (
          await engine.write('shared team vocabulary', { userId: SHARED_MEMORY_OWNER })
        ).ids[0]!

        const mainHits = await recall(engine, 'secret')
        expect(mainHits.map((hit) => hit.id)).toContain(mainId)
        expect(mainHits.map((hit) => hit.id)).not.toContain(ownId)

        const view = engine.createScopedView({ owner: spriteOwner })
        const viewHits = await recall(view, 'sprite')
        expect(viewHits.map((hit) => hit.id)).toContain(ownId)
        expect(viewHits.map((hit) => hit.id)).not.toContain(mainId)

        const sharedHits = await recall(view, 'vocabulary')
        expect(sharedHits.map((hit) => hit.id)).toEqual([sharedId])

        // A default write lands in the sprite namespace, not the main one.
        const written = await view.write('scout remembers the tide tables')
        expect(written.ids).toHaveLength(1)
        expect(await engine.list(spriteOwner)).toHaveLength(2)
        expect(await engine.list(MAIN_MEMORY_OWNER)).toHaveLength(1)

        const sharedWrite = await view.write('shared tide glossary', { shared: true })
        const sharedRecord = await engine.get(sharedWrite.ids[0]!)
        expect(sharedRecord?.user_id).toBe(SHARED_MEMORY_OWNER)
      })

      it('limits shared recall to the claimed palace tags without filtering own memory', async () => {
        const engine = createEngine(backend)
        await engine.init()
        const spriteOwner = spriteMemoryOwner('scout')
        const ownId = (await engine.write('own untagged field note', { userId: spriteOwner }))
          .ids[0]!
        const palaceA = (
          await engine.write('palace a shared recipe', {
            userId: SHARED_MEMORY_OWNER,
            tags: ['palace-a'],
          })
        ).ids[0]!
        const palaceB = (
          await engine.write('palace b shared recipe', {
            userId: SHARED_MEMORY_OWNER,
            tags: ['palace-b'],
          })
        ).ids[0]!

        const view = engine.createScopedView({
          owner: spriteOwner,
          sharedTags: ['palace-a'],
        })
        const hits = await recall(view, 'recipe')
        expect(hits.map((hit) => hit.id)).not.toContain(palaceB)
        // Palace tags narrow the shared namespace only.
        expect(hits.map((hit) => hit.id)).toContain(palaceA)
        const ownHits = await recall(view, 'untagged')
        expect(ownHits.map((hit) => hit.id)).toContain(ownId)
      })

      it('does not let a scoped view read or mutate the main owner by id', async () => {
        const engine = createEngine(backend)
        await engine.init()
        const spriteOwner = spriteMemoryOwner('scout')
        const main = await engine.write('main private fact', { category: 'knowledge' })
        const mainId = main.ids[0]!
        const view = engine.createScopedView({ owner: spriteOwner })

        expect(await view.get(mainId)).toBeNull()
        expect(await view.update(mainId, 'hijacked')).toBeNull()
        expect(await view.delete(mainId)).toBe(false)
        expect((await engine.get(mainId))?.content).toBe('main private fact')

        const own = await view.write('own private fact')
        const ownId = own.ids[0]!
        expect((await view.get(ownId))?.content).toBe('own private fact')
        expect((await view.update(ownId, 'own updated fact'))?.content).toBe('own updated fact')
        expect(await view.delete(ownId)).toBe(true)
      })
    })
  }
})

describe('searchAcrossOwners', () => {
  it('merges, deduplicates, ranks, and truncates hits from every namespace', async () => {
    const engine = new MemoryEngine({ store: new OverlappingStore(), embedder: new NoopEmbedder() })
    const hits = await engine.searchAcrossOwners(['agent', 'sprite:scout'], {
      query: 'shared topic',
      top_k: 5,
      threshold: 0.1,
    })
    expect(hits.map((hit) => hit.id)).toEqual(['m1', 'm2'])
    expect(hits[0]?.score).toBe(0.9)

    const truncated = await engine.searchAcrossOwners(['agent', 'sprite:scout'], {
      query: 'shared topic',
      top_k: 1,
      threshold: 0.1,
    })
    expect(truncated.map((hit) => hit.id)).toEqual(['m1'])
    expect(
      await engine.searchAcrossOwners([], {
        query: 'shared topic',
        top_k: 5,
        threshold: 0.1,
      }),
    ).toEqual([])
    await engine.close()
  })
})

/** Returns overlapping rows for every owner query, so dedupe is observable. */
class OverlappingStore implements MemoryStore {
  readonly name = 'overlap'
  readonly usesVectors = false
  readonly supportsSearch = true

  async init(): Promise<void> {}

  async upsert(): Promise<void> {}

  async findByHash(): Promise<null> {
    return null
  }

  async search(): Promise<
    Array<{
      id: string
      user_id: string
      content: string
      category: string
      tags: string[]
      hash: string
      score: number
      created_at: string
      updated_at: string
      metadata: Record<string, unknown>
    }>
  > {
    return [
      {
        id: 'm1',
        user_id: 'agent',
        content: 'shared topic one',
        category: 'knowledge',
        tags: [],
        hash: 'h1',
        score: 0.9,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        metadata: {},
      },
      {
        id: 'm2',
        user_id: 'sprite:scout',
        content: 'shared topic two',
        category: 'knowledge',
        tags: [],
        hash: 'h2',
        score: 0.2,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
        metadata: {},
      },
    ]
  }

  async get(): Promise<null> {
    return null
  }

  async list(): Promise<[]> {
    return []
  }

  async delete(): Promise<boolean> {
    return false
  }

  async restore(): Promise<null> {
    return null
  }

  async close(): Promise<void> {}
}
