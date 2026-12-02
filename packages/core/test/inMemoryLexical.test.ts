import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import type { Embedder } from '@coworker/memory'
import { FileMemoryStore, MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-memory-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function lexicalEngine(): Promise<MemoryEngine> {
  const engine = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await engine.init()
  cleanups.push(() => engine.close())
  return engine
}

async function storeWith(
  entries: Array<{ id: string; content: string; tags?: string[]; vector?: number[] }>,
): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore()
  await store.init()
  cleanups.push(() => store.close())
  const now = new Date().toISOString()
  for (const entry of entries) {
    const record: MemoryRecord = {
      id: entry.id,
      user_id: 'coworker',
      content: entry.content,
      category: 'general',
      tags: entry.tags ?? [],
      hash: `hash-${entry.id}`,
      created_at: now,
      updated_at: now,
      metadata: {},
    }
    await store.upsert(record, entry.vector ?? null)
  }
  return store
}

describe('In-memory store lexical search', () => {
  it('finds a Chinese memory with a shorter or rephrased Chinese query', async () => {
    const engine = await lexicalEngine()
    await engine.write('我上周去了北京出差，顺便见了老同学', { category: 'work' })
    await engine.write('今天午饭吃了一碗牛肉面', { category: 'life' })

    // Neither query is a literal substring of its memory. The old scoring
    // treated each Chinese sentence as one token and found nothing.
    const trip = await engine.search({ query: '北京出差了吗', threshold: 0.1 })
    expect(trip.map((m) => m.category)).toEqual(['work'])
    expect(trip[0]!.score).toBeGreaterThan(0.1)

    const lunch = await engine.search({ query: '午饭吃了什么', threshold: 0.1 })
    expect(lunch.map((m) => m.category)).toEqual(['life'])

    // An unrelated Chinese query still finds nothing.
    expect(await engine.search({ query: '股票行情怎么样', threshold: 0.1 })).toEqual([])
  })

  it('ranks the memory that shares the most Chinese terms first', async () => {
    const engine = await lexicalEngine()
    await engine.write('用户养了一只猫，名字叫团子')
    await engine.write('用户每天早上都喝一杯手冲咖啡')
    await engine.write('用户对咖啡因比较敏感，下午尽量不喝咖啡')
    await engine.write('用户喜欢手冲咖啡，也喜欢研究咖啡豆的烘焙')

    const hits = await engine.search({ query: '手冲咖啡', threshold: 0.1 })

    expect(hits.length).toBeGreaterThanOrEqual(3)
    // Both bigrams of the query appear in the first two memories.
    expect(hits[0]!.content).toContain('手冲咖啡')
    expect(hits[1]!.content).toContain('咖啡')
    // The memory about the cat is not about coffee at all.
    expect(hits.some((m) => m.content.includes('团子'))).toBe(false)
    expect(hits[0]!.score ?? 0).toBeGreaterThanOrEqual(hits[1]!.score ?? 0)
    if (hits[2]) expect(hits[1]!.score ?? 0).toBeGreaterThanOrEqual(hits[2]!.score ?? 0)
  })

  it('matches a query that mixes Latin words and Chinese', async () => {
    const engine = await lexicalEngine()
    await engine.write('用 TypeScript 重写了旧的编译器前端')
    await engine.write('周末去山上徒步了十二公里')

    const hits = await engine.search({ query: 'TypeScript 编译器', threshold: 0.1 })

    expect(hits).toHaveLength(1)
    expect(hits[0]!.content).toContain('TypeScript')
  })

  it('ranks searchable stores lexically while the file store exposes no search', async () => {
    const entries = [
      { id: 'coffee', content: 'Prefers dark roast coffee every morning', tags: ['drink'] },
      { id: 'tea', content: '用户每天早上都喝一杯手冲咖啡', tags: ['drink'] },
      { id: 'trip', content: '我上周去了北京出差，顺便见了老同学', tags: ['work'] },
      { id: 'cat', content: '用户养了一只猫，名字叫团子', tags: [] },
    ]
    const memoryStore = await storeWith(entries)
    const expected: Array<[query: string, topId: string | null]> = [
      ['手冲咖啡', 'tea'],
      ['北京出差了吗', 'trip'],
      ['roasting prefer', 'coffee'],
      ['TypeScript 编译器', null],
    ]
    for (const [query, topId] of expected) {
      const hits = await memoryStore.search({
        query,
        user_id: 'coworker',
        top_k: 10,
        threshold: 0,
      })
      // Threshold 0 keeps every candidate; only documents with a shared term
      // are real matches, as `MemoryEngine.search` reports for lexical stores.
      const matched = hits.filter((memory) => (memory.score ?? 0) > 0)
      if (topId === null) {
        expect(matched, query).toEqual([])
      } else {
        expect(matched[0]?.id, query).toBe(topId)
      }
    }

    // The file backend keeps the same records but has no lexical search engine.
    const file = new FileMemoryStore(makeTempDir('file-store'))
    await file.init()
    cleanups.push(() => file.close())
    const now = new Date().toISOString()
    for (const entry of entries) {
      const record: MemoryRecord = {
        id: entry.id,
        user_id: 'coworker',
        content: entry.content,
        category: 'general',
        tags: entry.tags,
        hash: `hash-${entry.id}`,
        created_at: now,
        updated_at: now,
        metadata: {},
      }
      await file.upsert(record, null)
    }
    expect(file.supportsSearch).toBe(false)
    expect(await file.search({ query: '手冲咖啡', user_id: 'coworker', top_k: 10 })).toEqual([])
    expect((await file.list('coworker')).map((memory) => memory.id).sort()).toEqual([
      'cat',
      'coffee',
      'tea',
      'trip',
    ])

    // Latin word forms meet through their stems ("roasting" / "roast").
    const engine = await lexicalEngine()
    await engine.write('Prefers dark roast coffee every morning')
    expect(await engine.search({ query: 'roasting prefer', threshold: 0.05 })).toHaveLength(1)
  })

  it('counts tags as searchable text', async () => {
    const store = await storeWith([
      { id: 'tagged', content: '用户对花生过敏，不要推荐含花生的食品', tags: ['饮食', '过敏'] },
      { id: 'plain', content: '用户对花生过敏，不要推荐含花生的食品', tags: ['饮食'] },
      { id: 'other', content: '今天的会议改到下午三点', tags: ['日程'] },
    ])

    const hits = await store.search({
      query: '过敏',
      user_id: 'coworker',
      top_k: 5,
      threshold: 0.1,
    })

    // Both memories mention the allergy in their text; the tag adds nothing
    // once the term is already there, and the unrelated memory stays out.
    expect(hits.map((m) => m.id).sort()).toEqual(['plain', 'tagged'])
    expect(hits.every((m) => (m.score ?? 0) > 0)).toBe(true)
  })

  it('breaks a tie by the newest update', async () => {
    const store = new InMemoryMemoryStore()
    await store.init()
    cleanups.push(() => store.close())
    const base = { user_id: 'coworker', category: 'general', tags: [], hash: 'h', metadata: {} }
    await store.upsert(
      {
        ...base,
        id: 'older',
        content: 'user likes tea',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      null,
    )
    await store.upsert(
      {
        ...base,
        id: 'newer',
        content: 'user likes tea',
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
      null,
    )

    const hits = await store.search({ query: 'tea', user_id: 'coworker', top_k: 5, threshold: 0.1 })

    expect(hits.map((m) => m.id)).toEqual(['newer', 'older'])
  })
})

class KeywordEmbedder implements Embedder {
  readonly name = 'keyword'
  readonly dimension = 3

  async embed(text: string): Promise<number[]> {
    const lower = text.toLowerCase()
    return [
      /coffee|咖啡/.test(lower) ? 1 : 0,
      /tea|茶/.test(lower) ? 1 : 0,
      /walk|徒步/.test(lower) ? 1 : 0,
    ]
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)))
  }
}

describe('In-memory store hybrid search', () => {
  it('keeps the 0.8 vector + 0.2 lexical weighting', async () => {
    const embedder = new KeywordEmbedder()
    const queryVector = await embedder.embed('咖啡')
    const store = await storeWith([
      // Same direction as the query and a lexical hit: full marks.
      { id: 'both', content: '用户喜欢咖啡', vector: [1, 0, 0] },
      // Same direction, nothing in common in words: 0.8 * 1 + 0.2 * 0.
      { id: 'vector-only', content: '周末的计划', vector: [1, 0, 0] },
      // Lexical hit but an orthogonal vector: 0.8 * 0.5 + 0.2 * 1.
      { id: 'lexical-only', content: '咖啡豆快用完了', vector: [0, 1, 0] },
      // No vector stored: the lexical score stands on its own.
      { id: 'no-vector', content: '咖啡因让人睡不着', vector: undefined },
    ])

    const hits = await store.search({
      query: '咖啡',
      user_id: 'coworker',
      top_k: 10,
      threshold: 0,
      queryVector,
    })

    const byId = new Map(hits.map((m) => [m.id, m.score ?? 0]))
    expect(byId.get('both')).toBeCloseTo(1, 4)
    expect(byId.get('vector-only')).toBeCloseTo(0.8, 4)
    // The cosine is mapped to [0, 1], so an orthogonal vector is 0.5.
    expect(byId.get('lexical-only')).toBeCloseTo(0.8 * 0.5 + 0.2, 4)
    expect(byId.get('no-vector')).toBeCloseTo(1, 4)
    expect(hits[0]!.id).toBe('both')
  })
})
