import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  InMemoryMemoryStore,
  type Embedder,
  type MemoryLogger,
} from '../src/index.js'

/** Keeps what the package hands to its `logger` option, in order. */
class RecordingLogger implements MemoryLogger {
  readonly lines: Array<{ level: string; message: string; context?: Record<string, unknown> }> = []

  private record(level: string, message: string, context?: Record<string, unknown>): void {
    this.lines.push(context === undefined ? { level, message } : { level, message, context })
  }

  debug(message: string, _error?: unknown, context?: Record<string, unknown>): void {
    this.record('debug', message, context)
  }
  info(message: string, _error?: unknown, context?: Record<string, unknown>): void {
    this.record('info', message, context)
  }
  warn(message: string, _error?: unknown, context?: Record<string, unknown>): void {
    this.record('warn', message, context)
  }
  error(message: string, _error?: unknown, context?: Record<string, unknown>): void {
    this.record('error', message, context)
  }
}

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
  const storesToClose: InMemoryMemoryStore[] = []
  const dirsToRemove: string[] = []

  afterEach(async () => {
    while (storesToClose.length > 0) {
      await storesToClose.pop()?.close()
    }
    while (dirsToRemove.length > 0) {
      rmSync(dirsToRemove.pop()!, { recursive: true, force: true })
    }
  })

  it('reports each memory written, updated, tagged and deleted at debug', async () => {
    const store = new InMemoryMemoryStore()
    storesToClose.push(store)
    const logger = new RecordingLogger()
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder(), logger })
    await engine.init()
    // Longer than the 60-character preview the Python mem0 backend logged.
    const content =
      'User prefers pour-over coffee in the morning and always grinds the beans right before brewing'

    const written = await engine.write(content, { category: 'preference', tags: ['coffee'] })
    const id = written.ids[0]!
    await engine.write(content, { category: 'preference' })
    await engine.update(id, 'User prefers tea')
    await engine.associateTags(id, ['tea'])
    await engine.associateTags(id, ['tea'])
    await engine.delete(id)

    const preview = `${content.slice(0, 60)}...`
    expect(logger.lines.map(({ level, message }) => [level, message])).toEqual([
      ['debug', `Memory written [preference]: ${preview}`],
      ['debug', `Memory already exists [preference]: ${preview}`],
      ['debug', `Memory updated [${id}]: User prefers tea...`],
      ['debug', `Memory tags associated [${id}]: +1 → 2`],
      ['debug', `Memory archived [${id}]`],
    ])
    expect(logger.lines[0]?.context).toEqual({ memory_id: id })
    expect(logger.lines[3]?.context).toEqual({ added: ['tea'], tags: ['coffee', 'tea'] })
  })

  it('reports an unreadable memory file at warn and loads the rest', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-file-'))
    dirsToRemove.push(dir)
    writeFileSync(path.join(dir, 'broken.json'), '{not json', 'utf8')
    writeFileSync(
      path.join(dir, 'good.json'),
      JSON.stringify({ id: 'good', content: 'Readable memory' }),
      'utf8',
    )
    const logger = new RecordingLogger()
    const store = new FileMemoryStore(dir, { logger })

    await store.init()

    expect(logger.lines).toEqual([
      {
        level: 'warn',
        message: `Skipping unreadable memory file: ${path.join(dir, 'broken.json')}`,
      },
    ])
    expect(await store.get('good')).toMatchObject({ content: 'Readable memory' })
  })

  it('Desktop profile: in-memory store + NoopEmbedder falls back cleanly to lexical search & dedups', async () => {
    const store = new InMemoryMemoryStore()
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

  it('Desktop profile: in-memory store + Embedder performs hybrid vector+lexical search and Brain-backed extraction', async () => {
    const store = new InMemoryMemoryStore()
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
            metadatas: [
              [{ data: 'Server memory', user_id: 'coworker', category: 'general', tags: '[]' }],
            ],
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
    // Squared L2 on unit vectors: cos = 1 - d/2 = 0.875.
    expect(hits[0]?.score).toBeCloseTo(0.875, 3)
    expect(calls.some((u) => u.endsWith('/heartbeat'))).toBe(true)
  })

  it('uses deterministic lexical fallback vectors in ChromaHttpMemoryStore when embedder is NoopEmbedder', async () => {
    const postedEmbeddings: number[][] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ 'nanosecond heartbeat': 1 }), { status: 200 })
      }
      if (url.endsWith('/collections')) {
        return new Response(JSON.stringify({ id: 'col-fallback', name: 'memories' }), {
          status: 200,
        })
      }
      if (url.endsWith('/get')) {
        return new Response(JSON.stringify({ ids: [], documents: [], metadatas: [] }), {
          status: 200,
        })
      }
      if (url.endsWith('/upsert')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { embeddings?: number[][] }
        if (body.embeddings?.[0]) postedEmbeddings.push(body.embeddings[0])
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/query')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query_embeddings?: number[][] }
        if (body.query_embeddings?.[0]) postedEmbeddings.push(body.query_embeddings[0])
        return new Response(
          JSON.stringify({
            ids: [['m-fb']],
            documents: [['Offline chroma memory']],
            metadatas: [
              [
                {
                  data: 'Offline chroma memory',
                  user_id: 'coworker',
                  category: 'general',
                  tags: '[]',
                },
              ],
            ],
            distances: [[0.1]],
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
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await engine.init()
    const writeRes = await engine.write('Offline chroma memory', { infer: false })
    expect(writeRes.status).toBe('stored')
    const hits = await engine.search({ query: 'Offline chroma', top_k: 3, threshold: 0.5 })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.content).toBe('Offline chroma memory')
    // One upsert and at least one query; a legacy-safe broad retry may add another.
    expect(postedEmbeddings.length).toBeGreaterThanOrEqual(2)
    expect(postedEmbeddings.every((embedding) => embedding.length === 128)).toBe(true)
  })
})
