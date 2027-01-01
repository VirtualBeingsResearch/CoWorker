import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_USER_ID, type MemoryRecord } from '@coworker/contracts'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  LocalSentenceTransformerEmbedder,
  MemoryEngine,
  NoopEmbedder,
  InMemoryMemoryStore,
  lexicalFallbackVector,
  type ChromaStoreWarning,
} from '../src/index.js'

const NOW = '2026-01-02T03:04:05.000Z'
const NEWLINE = String.fromCharCode(10)

function record(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    user_id: 'agent',
    content,
    category: 'general',
    tags: [],
    hash: `hash-${id}`,
    created_at: NOW,
    updated_at: NOW,
    metadata: {},
    ...extra,
  }
}

describe('memory owner aliases', () => {
  const dirs: string[] = []
  const stores: Array<InMemoryMemoryStore | FileMemoryStore> = []

  afterEach(async () => {
    while (stores.length > 0) await stores.pop()?.close()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes new memories as the canonical owner Python used', async () => {
    const store = new InMemoryMemoryStore()
    stores.push(store)
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await engine.init()
    const written = await engine.write('The owner likes morning walks')
    const stored = written.ids[0] ? await store.get(written.ids[0]) : null
    expect(stored?.user_id).toBe(AGENT_USER_ID)
  })

  it('finds memories written by Python (agent) and early TypeScript (coworker) under either name', async () => {
    for (const Store of [InMemoryMemoryStore, FileMemoryStore]) {
      const store =
        Store === InMemoryMemoryStore
          ? new InMemoryMemoryStore()
          : (() => {
              const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-owners-'))
              dirs.push(dir)
              return new FileMemoryStore(dir)
            })()
      stores.push(store)
      await store.init()
      await store.upsert(record('py-1', 'Legacy memory written by Python'))
      await store.upsert(
        record('ts-1', 'Memory written by early TypeScript', { user_id: 'coworker' }),
      )
      await store.upsert(record('other', 'Someone else', { user_id: 'visitor' }))

      for (const owner of ['agent', 'coworker']) {
        const ids = (await store.list(owner)).map((m) => m.id).sort()
        expect(ids).toEqual(['py-1', 'ts-1'])
        expect(await store.findByHash(owner, 'hash-py-1')).toMatchObject({ id: 'py-1' })
        expect(await store.findByHash(owner, 'hash-ts-1')).toMatchObject({ id: 'ts-1' })
        if (store.supportsSearch) {
          const hits = await store.search({ query: 'written', user_id: owner, top_k: 10 })
          expect(hits.map((h) => h.id).sort()).toEqual(['py-1', 'ts-1'])
        } else {
          // The file backend has no lexical index; its records are inspected as files.
          expect(store.supportsSearch).toBe(false)
          expect(await store.search({ query: 'written', user_id: owner, top_k: 10 })).toEqual([])
        }
      }
      expect(await store.list('visitor')).toHaveLength(1)
      await store.close()
    }
  })
})

describe('ChromaHttpMemoryStore upgrade safety', () => {
  interface Stored {
    collection: string
    id: string
    embedding: number[]
    meta: Record<string, unknown>
    doc: string
  }

  function fakeChroma(initial: Stored[], options: { primaryDimension?: number } = {}) {
    const items: Stored[] = [...initial]
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    const collectionIds: Record<string, string> = {
      memories: 'col-primary',
      memories_lexical: 'col-fallback',
      graph_edges: 'col-graph',
      graph_edges_lexical: 'col-graph-fallback',
    }
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push({ path: url, body })
      if (url.endsWith('/heartbeat')) {
        return new Response(JSON.stringify({ ok: 1 }), { status: 200 })
      }
      if (url.endsWith('/collections')) {
        const name = String(body['name'])
        const id = collectionIds[name]
        if (!id) return new Response('{}', { status: 404 })
        return new Response(JSON.stringify({ id, name }), { status: 200 })
      }
      const colId = url.match(/\/collections\/([^/]+)\/(get|query|upsert|update|delete)$/)?.slice(1)
      const entry = Object.entries(collectionIds).find(([, id]) => id === colId?.[0])
      const collection = entry?.[0] ?? ''
      const action = colId?.[1]
      if (action === 'update') {
        const ids = body['ids'] as string[]
        const metadatas = body['metadatas'] as Array<Record<string, unknown>> | undefined
        const embeddings = body['embeddings'] as number[][] | undefined
        ids.forEach((id, idx) => {
          const item = items.find(
            (candidate) => candidate.collection === collection && candidate.id === id,
          )
          if (!item) return
          if (metadatas?.[idx]) item.meta = metadatas[idx]!
          if (embeddings?.[idx]) item.embedding = embeddings[idx]!
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (action === 'upsert') {
        const ids = body['ids'] as string[]
        const embeddings = body['embeddings'] as number[][]
        const documents = body['documents'] as string[]
        const metadatas = body['metadatas'] as Array<Record<string, unknown>>
        ids.forEach((id, idx) => {
          const existing = items.findIndex(
            (item) => item.collection === collection && item.id === id,
          )
          if (existing >= 0) items.splice(existing, 1)
          items.push({
            collection,
            id,
            embedding: embeddings[idx]!,
            doc: documents[idx]!,
            meta: metadatas[idx]!,
          })
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (action === 'delete') {
        const ids = body['ids'] as string[]
        const before = items.length
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]!.collection === collection && ids.includes(items[i]!.id)) items.splice(i, 1)
        }
        return new Response(JSON.stringify({ deleted: before - items.length }), { status: 200 })
      }
      const where = body['where'] as Record<string, unknown> | undefined
      const matches = (item: Stored): boolean => {
        const meta = item.meta
        const clauses = where?.['$and'] as Array<Record<string, unknown>> | undefined
        const filters = clauses ?? (where ? [where] : [])
        return filters.every((filter) => {
          const [key] = Object.keys(filter)
          if (!key) return true
          const expected = filter[key]
          const actual = meta[key]
          if (expected && typeof expected === 'object' && '$in' in expected) {
            return (expected['$in'] as unknown[]).includes(actual)
          }
          return actual === expected
        })
      }
      const requested = body['ids'] as string[] | undefined
      const selected = items.filter(
        (item) =>
          item.collection === collection &&
          matches(item) &&
          (!requested || requested.includes(item.id)),
      )
      if (action === 'get') {
        const limit = Number(body['limit'] ?? selected.length)
        const page = selected.slice(0, limit)
        return new Response(
          JSON.stringify({
            ids: page.map((x) => x.id),
            documents: page.map((x) => x.doc),
            metadatas: page.map((x) => x.meta),
          }),
          { status: 200 },
        )
      }
      if (action === 'query') {
        const [vector] = body['query_embeddings'] as number[][]
        if (options.primaryDimension && collection === 'memories') {
          if (vector!.length !== options.primaryDimension) {
            return new Response(
              JSON.stringify({
                detail: `Collection dimension is ${options.primaryDimension}, embedding has ${vector!.length}`,
              }),
              { status: 400 },
            )
          }
        }
        const page = selected.slice(0, Number(body['n_results'] ?? selected.length))
        return new Response(
          JSON.stringify({
            ids: [page.map((x) => x.id)],
            documents: [page.map((x) => x.doc)],
            metadatas: [page.map((x) => x.meta)],
            distances: [page.map(() => 0.2)],
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }
    return { fetchImpl, calls, items }
  }

  const legacyMemory: Stored = {
    collection: 'memories',
    id: 'legacy-1',
    embedding: Array.from({ length: 768 }, () => 0.01),
    doc: '用户习惯在周五下午整理周报',
    meta: {
      data: '用户习惯在周五下午整理周报',
      user_id: 'agent',
      category: 'work',
      tags: '["weekly"]',
      hash: 'legacy-hash',
      created_at: NOW,
      updated_at: NOW,
    },
  }

  it('never writes hash vectors into the legacy collection when no embedder is configured', async () => {
    const chroma = fakeChroma([legacyMemory], { primaryDimension: 768 })
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
    })
    await store.init()
    await store.upsert(record('new-1', 'New memory without an embedder'))
    const written = chroma.items.find((item) => item.id === 'new-1')!
    expect(written.collection).toBe('memories_lexical')
    expect(written.embedding).toHaveLength(128)
    expect(chroma.items.filter((item) => item.collection === 'memories')).toHaveLength(1)
  })

  it('keeps legacy Python memories searchable without an embedder', async () => {
    const chroma = fakeChroma([legacyMemory], { primaryDimension: 768 })
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
    })
    await store.init()
    const hits = await store.search({ query: '周五 周报', user_id: 'coworker', top_k: 5 })
    expect(hits.map((h) => h.id)).toEqual(['legacy-1'])
    expect(hits[0]).toMatchObject({ user_id: AGENT_USER_ID, category: 'work', tags: ['weekly'] })
    expect((await store.list('coworker')).map((m) => m.id)).toEqual(['legacy-1'])
    expect(await store.findByHash('agent', 'legacy-hash')).toMatchObject({ id: 'legacy-1' })
    expect(
      chroma.calls.some((c) => c.path.endsWith('/query') && c.body['where'] === undefined),
    ).toBe(false)
  })

  it('searches legacy memories by vector when the embedder matches, and lexically when it does not', async () => {
    const chroma = fakeChroma([legacyMemory], { primaryDimension: 768 })
    const warnings: ChromaStoreWarning[] = []
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
      onWarning: (warning) => warnings.push(warning),
    })
    await store.init()

    const matching = await store.search({
      query: '周报',
      user_id: 'agent',
      top_k: 5,
      queryVector: Array.from({ length: 768 }, () => 0.01),
    })
    expect(matching.map((h) => h.id)).toEqual(['legacy-1'])
    expect(warnings).toEqual([])

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const mismatching = await store.search({
        query: '周报',
        user_id: 'agent',
        top_k: 5,
        queryVector: [1, 0, 0],
      })
      expect(mismatching.map((h) => h.id)).toEqual(['legacy-1'])
    }
    expect(warnings.map((w) => w.code)).toEqual(['embedding_dimension_mismatch'])
  })

  it('applies tag and time filters and reports whether a delete removed anything', async () => {
    const chroma = fakeChroma([legacyMemory])
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
    })
    await store.init()
    expect((await store.search({ query: '周报', user_id: 'agent', tags: ['other'] })).length).toBe(
      0,
    )
    expect(
      (await store.search({ query: '周报', user_id: 'agent', end: '2020-01-01T00:00:00.000Z' }))
        .length,
    ).toBe(0)
    expect(
      (
        await store.search({
          query: '周报',
          user_id: 'agent',
          start: '2020-01-01T00:00:00.000Z',
        })
      ).map((h) => h.id),
    ).toEqual(['legacy-1'])
    expect(await store.delete('missing')).toBe(false)
    expect(await store.delete('legacy-1')).toBe(true)
    expect(await store.get('legacy-1')).toMatchObject({ status: 'archived' })
    expect(await store.list('agent')).toEqual([])
    expect(await store.list('agent', 10, { includeArchived: true })).toHaveLength(1)
    expect(await store.findByHash('agent', 'legacy-hash')).toBeNull()
    expect(await store.delete('legacy-1', { hard: true })).toBe(true)
    expect(await store.delete('legacy-1', { hard: true })).toBe(false)
  })

  it('falls back to lexical vectors for records it wrote itself', () => {
    expect(lexicalFallbackVector('hello world')).toHaveLength(128)
  })
})

describe('LocalSentenceTransformerEmbedder', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves vectors through a sidecar process and reports its dimension', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-embedder-'))
    dirs.push(dir)
    const script = path.join(dir, 'fake-sidecar.cjs')
    writeFileSync(
      script,
      `const readline = require('node:readline');
       const input = readline.createInterface({ input: process.stdin });
       process.stdout.write(JSON.stringify({ ready: true, dimension: 768 }) + String.fromCharCode(10));
       input.on('line', (line) => {
         const request = JSON.parse(line);
         process.stdout.write(JSON.stringify({
           id: request.id,
           vectors: request.texts.map((text) => Array.from({ length: 768 }, (_, i) => (text.length + i % 7) / 1000)),
         }) + String.fromCharCode(10));
       });
      `,
      'utf8',
    )
    const statuses: string[] = []
    const embedder = new LocalSentenceTransformerEmbedder({
      python: process.execPath,
      interpreterArgs: () => [script],
      onStatus: (status) => statuses.push(status.state),
    })
    const vectors = await embedder.embedBatch(['a', 'bb', 'ccc'])
    expect(vectors).toHaveLength(3)
    expect(vectors[0]).toHaveLength(768)
    expect(embedder.dimension).toBe(768)
    await expect(embedder.embedBatch([])).resolves.toEqual([])
    await embedder.close()
    expect(statuses).toEqual(['starting', 'ready'])
  })

  it('degrades to null vectors when the runtime is missing instead of throwing', async () => {
    const statuses: string[] = []
    const embedder = new LocalSentenceTransformerEmbedder({
      python: path.join(os.tmpdir(), 'definitely-missing-python', 'python'),
      onStatus: (status) => statuses.push(status.state),
    })
    expect(await embedder.embed('anything')).toBeNull()
    expect(await embedder.embed('anything')).toBeNull()
    expect(embedder.dimension).toBeNull()
    expect(statuses).toEqual(['starting', 'unavailable'])
  })

  it('shares the interpreter lookup, behind an override of its own', async () => {
    // The interpreter is reported before it is started, so a path that cannot
    // start still shows which one was chosen.
    const chosenWith = async (env: NodeJS.ProcessEnv): Promise<string | undefined> => {
      const commands: string[] = []
      const embedder = new LocalSentenceTransformerEmbedder({
        env,
        onStatus: (status) => {
          if (status.state === 'starting') commands.push(status.command)
        },
      })
      await embedder.embed('anything')
      return commands[0]
    }
    expect(await chosenWith({ COWORKER_PYTHON: '/shared/python' })).toBe('/shared/python')
    expect(
      await chosenWith({
        COWORKER_PYTHON: '/shared/python',
        COWORKER_EMBED_PYTHON: '/embed/python',
      }),
    ).toBe('/embed/python')
  })

  it('keeps a character whole that arrives split across two chunks', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-embedder-'))
    dirs.push(dir)
    const script = path.join(dir, 'chunked-sidecar.cjs')
    // One long line, so the reason arrives in several chunks with a character split between them.
    writeFileSync(
      script,
      "process.stdout.write(JSON.stringify({ ready: false, error: '\\u4e2d'.repeat(100000) }) + String.fromCharCode(10));",
      'utf8',
    )
    const embedder = new LocalSentenceTransformerEmbedder({
      python: process.execPath,
      interpreterArgs: () => [script],
    })
    await embedder.embed('anything')
    expect(embedder.lastUnavailableReason).toBe('中'.repeat(100_000))
  })

  it('never starts an embedder for stores that never use vectors', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-lexical-'))
    dirs.push(dir)
    let started = 0
    const embedder = new LocalSentenceTransformerEmbedder({
      python: path.join(os.tmpdir(), 'definitely-missing-python', 'python'),
      onStatus: (status) => {
        if (status.state === 'starting') started += 1
      },
    })
    const store = new FileMemoryStore(dir)
    const engine = new MemoryEngine({ store, embedder })
    await engine.init()
    expect(engine.supportsSearch).toBe(false)
    await engine.write('File stores ignore vectors')
    // The file backend exposes no search and never needs vectors to be written.
    expect(await engine.search({ query: 'vectors', threshold: 0.1 })).toEqual([])
    expect((await engine.list()).map((memory) => memory.content)).toContain(
      'File stores ignore vectors',
    )
    expect(started).toBe(0)
  })

  // Runs the real sidecar script against whatever Python interpreter is
  // available, with a stand-in sentence_transformers module.
  const interpreter = (() => {
    for (const candidate of [
      process.env['COWORKER_TEST_PYTHON'],
      path.join(
        process.cwd(),
        '.venv',
        process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
      ),
      process.platform === 'win32' ? 'python' : 'python3',
    ]) {
      if (!candidate) continue
      const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout: 10_000 })
      if (probe.status === 0) return candidate
    }
    return null
  })()

  it.skipIf(interpreter === null)('speaks the real sidecar script over Python', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-embedder-real-'))
    dirs.push(dir)
    mkdirSync(path.join(dir, 'site'))
    writeFileSync(
      path.join(dir, 'site', 'sentence_transformers.py'),
      [
        'class SentenceTransformer:',
        '    def __init__(self, model_id):',
        '        self.model_id = model_id',
        '    def get_sentence_embedding_dimension(self):',
        '        return 16',
        '    def encode(self, texts, normalize_embeddings=False):',
        '        rows = [[float(len(t)) / 16.0] * 16 for t in texts]',
        '        return type("Vectors", (), {"tolist": lambda self: rows})()',
        '',
      ].join(NEWLINE),
      'utf8',
    )
    const realScriptArgs = (() => {
      // Capture the default interpreter arguments by starting the embedder once.
      const captured: string[][] = []
      const probe = new LocalSentenceTransformerEmbedder({
        model: 'demo/model',
        interpreterArgs: (script, model) => {
          captured.push(['-c', script, model])
          return ['-c', 'import sys; sys.exit(0)']
        },
        startupTimeoutMs: 20_000,
      })
      return { probe, captured }
    })()
    await realScriptArgs.probe.embed('x')
    const [scriptArg, modelArg] = [realScriptArgs.captured[0]![1], realScriptArgs.captured[0]![2]]

    const env = {
      ...process.env,
      PYTHONPATH: path.join(dir, 'site'),
    }
    const sidecar = spawnSync(interpreter!, ['-c', scriptArg!, modelArg!], {
      input: `${JSON.stringify({ id: 7, texts: ['abcd', 'ab'] })}${NEWLINE}`,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(sidecar.status, sidecar.stderr).toBe(0)
    const lines = sidecar.stdout.trim().split(NEWLINE)
    expect(JSON.parse(lines[0]!)).toEqual({ ready: true, dimension: 16 })
    const reply = JSON.parse(lines[1]!) as { id: number; vectors: number[][] }
    expect(reply.id).toBe(7)
    expect(reply.vectors.map((v) => v[0])).toEqual([0.25, 0.125])
    expect(sidecar.stderr).toBe('')
  })
})
