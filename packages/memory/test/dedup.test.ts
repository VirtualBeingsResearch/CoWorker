import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FileMemoryStore,
  findDuplicateClusters,
  InMemoryMemoryStore,
  MemoryEngine,
  NoopEmbedder,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function engineFor(store: InMemoryMemoryStore | FileMemoryStore): Promise<MemoryEngine> {
  const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  await engine.init()
  cleanups.push(() => engine.close())
  return engine
}

const COFFEE = 'User prefers pour-over coffee in the morning'
const COFFEE_VARIANT = 'User prefers pour-over coffee in the morning with oat milk'
const PROJECT = 'Project Alpha stores invoices in PostgreSQL'

describe('findDuplicateClusters', () => {
  it('pre-screens searchable backends through their own search ranking', async () => {
    const engine = await engineFor(new InMemoryMemoryStore())
    const first = await engine.write(COFFEE, { tags: ['coffee'] })
    const second = await engine.write(COFFEE_VARIANT, { tags: ['coffee'] })
    await engine.write(PROJECT, { tags: ['project'] })

    const clusters = await findDuplicateClusters(engine, {
      threshold: 0.8,
      maxIncremental: 10,
      maxClusters: 5,
    })
    expect(clusters).toHaveLength(1)
    const ids = clusters[0]!.memories.map((memory) => memory.id).sort()
    expect(ids).toEqual([first.ids[0]!, second.ids[0]!].sort())
    expect(clusters[0]!.score).toBeGreaterThanOrEqual(0.8)
    expect(clusters[0]!.sharedTags).toEqual(['coffee'])
  })

  it('pre-screens a file backend with token Jaccard similarity', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-dedup-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const engine = await engineFor(new FileMemoryStore(dir))
    expect(engine.supportsSearch).toBe(false)
    const first = await engine.write(COFFEE, { tags: ['coffee'] })
    const second = await engine.write(COFFEE_VARIANT, { tags: ['coffee'] })
    await engine.write(PROJECT, { tags: ['project'] })

    const clusters = await findDuplicateClusters(engine, { threshold: 0.8, maxIncremental: 10 })
    expect(clusters).toHaveLength(1)
    expect(clusters[0]!.memories.map((memory) => memory.id).sort()).toEqual(
      [first.ids[0]!, second.ids[0]!].sort(),
    )
    expect(clusters[0]!.score).toBeGreaterThan(0.55)
  })

  it('honors since, maxIncremental, maxClusters, and abort signals', async () => {
    const engine = await engineFor(new InMemoryMemoryStore())
    await engine.write(COFFEE)
    await engine.write(COFFEE_VARIANT)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await engine.write('Completely unrelated newest note about reef tides')
    expect(await findDuplicateClusters(engine, { since: '2999-01-01T00:00:00.000Z' })).toEqual([])
    // Only the newest record seeds the screen, and it has no neighbour.
    expect(await findDuplicateClusters(engine, { maxIncremental: 1, threshold: 0.5 })).toEqual([])

    const controller = new AbortController()
    controller.abort()
    expect(await findDuplicateClusters(engine, { signal: controller.signal })).toEqual([])
  })

  it('caps the number of returned clusters', async () => {
    const engine = await engineFor(new InMemoryMemoryStore())
    await engine.write(COFFEE)
    await engine.write(COFFEE_VARIANT)
    await engine.write('User likes green tea in the afternoon')
    await engine.write('User likes green tea in the afternoon with honey')
    await engine.write(PROJECT)
    await engine.write('Project Alpha stores invoices in PostgreSQL and Redis')

    const clusters = await findDuplicateClusters(engine, {
      threshold: 0.7,
      maxClusters: 1,
    })
    expect(clusters).toHaveLength(1)
  })
})
