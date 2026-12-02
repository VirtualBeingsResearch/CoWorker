import { describe, expect, it } from 'vitest'
import {
  ChromaHttpMemoryStore,
  InMemoryMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  OpenAICompatEmbedder,
} from '../src/index.js'

describe('@coworker/memory torture & edge cases', () => {
  it('handles injection-like payloads, CJK, emoji, multi-user isolation, and delete semantics', async () => {
    const store = new InMemoryMemoryStore()
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await engine.init()

    const evil = `'; DROP TABLE memories; -- 用户喜欢"手冲咖啡" ☕ <script>alert(1)</script>`
    const w1 = await engine.write(evil, { userId: 'alice', category: 'pref' })
    expect(w1.status).toBe('stored')

    // Same text for a DIFFERENT user must NOT collide with alice's hash
    const w2 = await engine.write(evil, { userId: 'bob', category: 'pref' })
    expect(w2.status).toBe('stored')
    expect(w2.ids[0]).not.toBe(w1.ids[0])

    // Empty & whitespace writes must return empty
    expect((await engine.write('   \n\t  ')).status).toBe('empty')

    const aliceHits = await engine.search({ query: '手冲咖啡', user_id: 'alice', threshold: 0.1 })
    expect(aliceHits).toHaveLength(1)
    expect(aliceHits[0]?.user_id).toBe('alice')

    const wrongCat = await engine.search({
      query: '手冲咖啡',
      user_id: 'alice',
      category: 'other',
      threshold: 0.1,
    })
    expect(wrongCat).toHaveLength(0)

    // Delete is a soft archive by default; a hard delete is explicit.
    expect(await engine.delete(w1.ids[0]!)).toBe(true)
    expect((await engine.get(w1.ids[0]!))?.status).toBe('archived')
    expect(await engine.delete(w1.ids[0]!, { hard: true })).toBe(true)
    expect(await engine.delete(w1.ids[0]!, { hard: true })).toBe(false)
    await engine.close()
  })

  it('handles zero-norm vectors and dimension mismatches gracefully without NaN', async () => {
    const store = new InMemoryMemoryStore()
    await store.init()
    const now = new Date().toISOString()

    await store.upsert(
      {
        id: 'v-zero',
        user_id: 'u1',
        content: 'zero vector item',
        category: 'general',
        tags: [],
        hash: 'h1',
        created_at: now,
        updated_at: now,
        metadata: {},
      },
      [0, 0, 0],
    )
    await store.upsert(
      {
        id: 'v-mismatch',
        user_id: 'u1',
        content: 'mismatch dim item',
        category: 'general',
        tags: [],
        hash: 'h2',
        created_at: now,
        updated_at: now,
        metadata: {},
      },
      [1, 0], // dim 2 vs query dim 3
    )

    const hits = await store.search({
      query: 'item',
      user_id: 'u1',
      top_k: 5,
      threshold: 0,
      queryVector: [1, 0, 0],
    })
    expect(hits).toHaveLength(2)
    for (const h of hits) {
      expect(Number.isNaN(h.score)).toBe(false)
    }
    await store.close()
  })

  it('OpenAICompatEmbedder sorts out-of-order indices, handles empty batch, and throws on HTTP error', async () => {
    const embedder = new OpenAICompatEmbedder({
      baseUrl: 'https://embed.local/v1',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1] },
              { index: 0, embedding: [1, 0] },
            ],
          }),
          { status: 200 },
        ),
    })

    expect(await embedder.embedBatch([])).toEqual([])
    const vecs = await embedder.embedBatch(['first', 'second'])
    expect(vecs).toEqual([
      [1, 0],
      [0, 1],
    ])

    const failing = new OpenAICompatEmbedder({
      baseUrl: 'https://embed.local/v1',
      model: 'm',
      fetchImpl: async () => new Response('upstream boom', { status: 502 }),
    })
    await expect(failing.embed('hi')).rejects.toThrow(/502/)
  })

  it('ChromaHttpMemoryStore uses lexical fallback vector without embedder and handles malformed tags JSON', async () => {
    let seenDims = 0
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.local:8001',
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/heartbeat')) return new Response('{}', { status: 200 })
        if (url.endsWith('/collections')) return new Response('{"id":"c1"}', { status: 200 })
        if (url.endsWith('/upsert')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { embeddings?: number[][] }
          seenDims = body.embeddings?.[0]?.length ?? 0
          return new Response('{}', { status: 200 })
        }
        if (url.endsWith('/get')) {
          return new Response(
            JSON.stringify({
              ids: ['id-1'],
              documents: ['fallback doc'],
              metadatas: [{ user_id: 'u1', tags: 'not-valid-json{{' }],
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 200 })
      },
    })
    await store.init()
    await store.upsert(
      {
        id: '1',
        user_id: 'u1',
        content: 'x',
        category: 'g',
        tags: [],
        hash: 'h',
        created_at: '',
        updated_at: '',
        metadata: {},
      },
      null,
    )
    expect(seenDims).toBe(128)

    const rec = await store.get('id-1')
    expect(rec?.content).toBe('fallback doc')
    expect(rec?.tags).toEqual([])
  })
})
