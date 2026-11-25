import { afterEach, describe, expect, it } from 'vitest'
import {
  ChromaHttpMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  SqliteMemoryStore,
  type Embedder,
} from '../src/index.js'

class DeterministicEmbedder implements Embedder {
  readonly name = 'deterministic'
  readonly dimension = 4

  async embed(text: string): Promise<number[]> {
    const lower = text.toLowerCase()
    return [
      lower.includes('coffee') ? 1 : 0,
      lower.includes('typescript') ? 1 : 0,
      lower.includes('chroma') ? 1 : 0,
      0.1,
    ]
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)))
  }
}

describe('@coworker/memory', () => {
  const storesToClose: SqliteMemoryStore[] = []

  afterEach(async () => {
    while (storesToClose.length > 0) {
      await storesToClose.pop()?.close()
    }
  })

  it('Desktop profile: SQLite + NoopEmbedder falls back cleanly to lexical search & dedups', async () => {
    const store = new SqliteMemoryStore(':memory:')
    storesToClose.push(store)
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await engine.init()

    const first = await engine.write('User prefers pour-over coffee in the morning', {
      category: 'preference',
      tags: ['coffee'],
    })
    expect(first.status).toBe('stored')
    expect(first.ids).toHaveLength(1)

    const dup = await engine.write('User prefers pour-over coffee in the morning')
    expect(dup.status).toBe('duplicate')
    expect(dup.ids).toEqual(first.ids)

    const hits = await engine.search({ query: 'coffee', threshold: 0.1 })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.content).toContain('coffee')
  })

  it('Desktop profile: SQLite + Embedder performs hybrid vector+lexical search and Brain-backed extraction', async () => {
    const store = new SqliteMemoryStore(':memory:')
    storesToClose.push(store)
    const engine = new MemoryEngine({
      store,
      embedder: new DeterministicEmbedder(),
      extractor: {
        async extractFacts() {
          return {
            facts: [
              { content: 'User builds TypeScript runtimes', category: 'work' },
              { content: 'User drinks black coffee', category: 'preference' },
            ],
            usage: { input_tokens: 42, output_tokens: 18 },
          }
        },
      },
    })
    await engine.init()

    const res = await engine.write('conversation text', { infer: true })
    expect(res.status).toBe('stored')
    expect(res.ids).toHaveLength(2)
    expect(res.usage).toEqual({ input_tokens: 42, output_tokens: 18 })

    const hits = await engine.search({ query: 'typescript', top_k: 2, threshold: 0.5 })
    expect(hits[0]?.content).toContain('TypeScript')
  })

  it('Server profile: ChromaHttpMemoryStore talks to Chroma v2 HTTP API cleanly', async () => {
    const calls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ 'nanosecond heartbeat': 1 }), { status: 200 })
      }
      if (url.endsWith('/collections')) {
        return new Response(JSON.stringify({ id: 'col-1', name: 'memories' }), { status: 200 })
      }
      if (url.endsWith('/query')) {
        return new Response(
          JSON.stringify({
            ids: [['m-1']],
            documents: [['Server memory']],
            metadatas: [[{ data: 'Server memory', user_id: 'coworker', category: 'general', tags: '[]' }]],
            distances: [[0.25]],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }

    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.local:8001',
      fetchImpl: fakeFetch,
    })
    await store.init()
    const hits = await store.search({
      query: 'server',
      user_id: 'coworker',
      top_k: 5,
      threshold: 0.5,
      queryVector: [1, 0, 0, 0],
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.content).toBe('Server memory')
    expect(hits[0]?.score).toBeCloseTo(0.8, 3)
    expect(calls.some((u) => u.endsWith('/heartbeat'))).toBe(true)
  })
})
