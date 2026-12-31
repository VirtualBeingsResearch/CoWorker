import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  ManagedChromaProcess,
  MemoryEngine,
  NoopEmbedder,
  InMemoryMemoryStore,
  lexicalFallbackVector,
  normalizeVector,
  resolveChromaCommand,
  type ChromaStoreWarning,
  type Embedder,
  type MemoryIndexRepairOptions,
  type MemoryIndexRepairReport,
} from '../src/index.js'

const NOW = '2026-01-02T03:04:05.000Z'
const DIM = 4
const QUERY_VECTOR = [0.25, 0.25, 0.25, 0.25]

function record(id: string, content: string): MemoryRecord {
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
  }
}

interface Stored {
  document: string | null
  metadata: Record<string, unknown>
  embedding: number[]
}

interface Failure {
  /** Request the failure answers: `query`, `upsert`, ... */
  action: string
  status: number
  body: string
  /** Matching requests it answers; defaults to one. */
  times?: number
  /** Narrows the requests it answers to those whose body passes. */
  match?: (body: Record<string, unknown>) => boolean
}

/**
 * Chroma as a repair sees it: the records the metadata store holds, and the
 * ids its vector index resolves. A filtered query fails as a whole as soon as
 * it names a record the index lacks, which is what breaks real searches.
 */
function fakeChroma(
  initial: Record<string, Record<string, Stored>>,
  lost: Record<string, string[]> = {},
) {
  const collectionIds: Record<string, string> = {
    memories: 'col-primary',
    memories_lexical: 'col-fallback',
    graph_edges: 'col-graph',
    graph_edges_lexical: 'col-graph-fallback',
  }
  const rawItems: Record<string, Record<string, Stored>> = structuredClone(initial)
  const cachedKeys: Record<string, string[] | null> = {}
  const invalidateKeys = (collection: string): void => {
    cachedKeys[collection] = null
  }
  const collectionKeys = (collection: string): string[] =>
    (cachedKeys[collection] ??= Object.keys(rawItems[collection] ?? {}))
  const proxiedCollections = new Map<string, Record<string, Stored>>()
  // Track external test mutations (`chroma.items[col][id] = ...`) so cached
  // key lists stay exact without rescanning 150k records on every backfill page.
  const items = new Proxy(rawItems, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(target, prop, receiver)
      const col = target[prop]
      if (!col) return col
      let proxy = proxiedCollections.get(prop)
      if (!proxy) {
        proxy = new Proxy(col, {
          set(colTarget, key, value, colReceiver) {
            if (typeof key === 'string' && !(key in colTarget)) invalidateKeys(prop)
            return Reflect.set(colTarget, key, value, colReceiver)
          },
          deleteProperty(colTarget, key) {
            if (typeof key === 'string' && key in colTarget) invalidateKeys(prop)
            return Reflect.deleteProperty(colTarget, key)
          },
        })
        proxiedCollections.set(prop, proxy)
      }
      return proxy
    },
    set(target, prop, value, receiver) {
      if (typeof prop === 'string') {
        proxiedCollections.delete(prop)
        invalidateKeys(prop)
      }
      return Reflect.set(target, prop, value, receiver)
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string') {
        proxiedCollections.delete(prop)
        invalidateKeys(prop)
      }
      return Reflect.deleteProperty(target, prop)
    },
  })
  const indexed: Record<string, Set<string>> = {}
  for (const [name, records] of Object.entries(rawItems)) {
    indexed[name] = new Set(Object.keys(records).filter((id) => !(lost[name] ?? []).includes(id)))
  }
  const calls: Array<{ action: string; collection: string; body: Record<string, unknown> }> = []
  const failures: Failure[] = []
  const state = {
    count: null as number | null,
    /** Overrides the vector size a collection reports; `undefined` reads it from the records. */
    dimension: undefined as number | null | undefined,
    /** Writes are stored but never reach the vector index: a server with nothing left to rebuild it from. */
    ignoreWrites: false,
    /**
     * Writes reach the vector index only after this many checks have passed;
     * `null` settles them at once.
     */
    settleAfterChecks: null as number | null,
  }
  /** Written records the vector index has not taken yet while `settleAfterChecks` counts down. */
  const settling: string[] = []
  /** Runs before a request is answered, to change what the server holds underneath a repair. */
  const hooks: {
    beforeRequest:
      ((call: { action: string; collection: string; body: Record<string, unknown> }) => void) | null
  } = {
    beforeRequest: null,
  }
  const forget = (collection: string, id: string): void => {
    const col = rawItems[collection]
    if (col && id in col) {
      delete col[id]
      invalidateKeys(collection)
    }
    indexed[collection]?.delete(id)
  }

  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), { status })

  const matches = (stored: Stored, where: unknown): boolean => {
    const clauses = (where as Record<string, unknown> | undefined)?.['$and'] as
      Array<Record<string, unknown>> | undefined
    const filters = clauses ?? (where ? [where as Record<string, unknown>] : [])
    return filters.every((filter) => {
      const [key] = Object.keys(filter)
      if (!key) return true
      const expected = filter[key]
      const actual = stored.metadata[key]
      if (expected && typeof expected === 'object' && '$in' in expected) {
        return (expected['$in'] as unknown[]).includes(actual)
      }
      return actual === expected
    })
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (url.endsWith('/heartbeat')) return json({})
    if (url.endsWith('/collections')) {
      const name = String(body['name'])
      const firstKey = collectionKeys(name)[0]
      const first = firstKey ? rawItems[name]?.[firstKey] : undefined
      return json({
        id: collectionIds[name],
        name,
        dimension:
          state.dimension !== undefined ? state.dimension : first ? first.embedding.length : null,
      })
    }
    const count = url.match(/\/collections\/([^/]+)\/count$/)
    const match = url.match(/\/collections\/([^/]+)\/(get|query|upsert|update|delete)$/)
    const entry = Object.entries(collectionIds).find(
      ([, id]) => id === count?.[1] || id === match?.[1],
    )
    if (!entry) return json({}, 404)
    const [collection] = entry
    const records = (): Record<string, Stored> => (rawItems[collection] ??= {})
    const resolved = (): Set<string> => (indexed[collection] ??= new Set())
    if (count) return json(state.count ?? collectionKeys(collection).length)

    const action = match![2]!
    calls.push({ action, collection, body })
    hooks.beforeRequest?.(calls.at(-1)!)
    const failure = failures.find(
      (candidate) => candidate.action === action && (!candidate.match || candidate.match(body)),
    )
    if (failure) {
      failure.times = (failure.times ?? 1) - 1
      if (failure.times <= 0) failures.splice(failures.indexOf(failure), 1)
      return new Response(failure.body, { status: failure.status })
    }

    if (action === 'upsert') {
      const ids = body['ids'] as string[]
      const embeddings = body['embeddings'] as number[][]
      const documents = body['documents'] as Array<string | null>
      const metadatas = body['metadatas'] as Array<Record<string, unknown>>
      const col = records()
      ids.forEach((id, idx) => {
        if (!(id in col)) invalidateKeys(collection)
        col[id] = {
          document: documents[idx] ?? null,
          metadata: metadatas[idx]!,
          embedding: embeddings[idx]!,
        }
        if (state.ignoreWrites) return
        if (state.settleAfterChecks === null) resolved().add(id)
        else settling.push(id)
      })
      return json({})
    }
    if (action === 'update') {
      const ids = body['ids'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>> | undefined
      const embeddings = body['embeddings'] as number[][] | undefined
      const col = records()
      ids.forEach((id, idx) => {
        const target = col[id]
        if (!target) return
        if (metadatas?.[idx]) target.metadata = metadatas[idx]!
        if (embeddings?.[idx]) target.embedding = embeddings[idx]!
      })
      return json({})
    }
    if (action === 'delete') {
      const col = records()
      for (const id of body['ids'] as string[]) {
        if (id in col) {
          delete col[id]
          invalidateKeys(collection)
        }
        resolved().delete(id)
      }
      return json({ deleted: 1 })
    }

    const requested = body['ids'] as string[] | undefined
    const bare = (body['include'] as string[] | undefined)?.length === 0
    const col = records()
    const ids = requested
      ? requested.filter((id) => id in col)
      : body['where']
        ? Object.entries(col)
            .filter(([, stored]) => matches(stored, body['where']))
            .map(([id]) => id)
        : collectionKeys(collection)
    if (action === 'query') {
      // As Chroma does: an id the filter names that is not stored, or that the
      // vector index cannot resolve, fails the whole request.
      if ((requested ?? ids).some((id) => !(id in records()) || !resolved().has(id))) {
        return json(
          {
            error: 'InternalError',
            message: 'Error executing plan: Internal error: Error finding id',
          },
          500,
        )
      }
      const hits = ids
        .filter((id) => resolved().has(id))
        .slice(0, Number(body['n_results'] ?? ids.length))
      const of = (pick: (stored: Stored) => unknown): unknown =>
        bare ? null : [hits.map((id) => pick(records()[id]!))]
      return json({
        ids: [hits],
        documents: of((stored) => stored.document),
        metadatas: of((stored) => stored.metadata),
        distances: bare ? null : [hits.map(() => 0.2)],
      })
    }
    const offset = Number(body['offset'] ?? 0)
    const page = ids.slice(offset, offset + Number(body['limit'] ?? ids.length))
    if ((body['include'] as string[] | undefined)?.includes('embeddings')) {
      // A server may take a moment to index what it was given: writes settle once enough checks have passed.
      if (settling.length > 0) {
        if ((state.settleAfterChecks ?? 0) > 0) state.settleAfterChecks! -= 1
        else {
          for (const id of settling) resolved().add(id)
          settling.length = 0
        }
      }
      // Asked for their vectors, a record the vector index lacks fails the request,
      // while one that is not stored any more is left out of the answer.
      if (page.some((id) => !resolved().has(id))) {
        return json(
          {
            error: 'InternalError',
            message: 'Error executing plan: Internal error: Error finding id',
          },
          500,
        )
      }
      return json({
        ids: page,
        embeddings: page.map((id) => records()[id]!.embedding),
        ...(bare
          ? {}
          : {
              documents: page.map((id) => records()[id]!.document),
              metadatas: page.map((id) => records()[id]!.metadata),
            }),
      })
    }
    return json({
      ids: page,
      documents: bare ? null : page.map((id) => records()[id]!.document),
      metadatas: bare ? null : page.map((id) => records()[id]!.metadata),
    })
  }

  return {
    fetchImpl,
    calls,
    failures,
    state,
    hooks,
    forget,
    items,
    upserts: (collection: string) =>
      calls.filter((c) => c.action === 'upsert' && c.collection === collection),
    count: (action: string) => calls.filter((c) => c.action === action).length,
    /** Requests of one kind of check: through a filtered search, or through the stored vectors. */
    checks: (kind: 'search' | 'vectors'): Array<Record<string, unknown>> =>
      calls
        .filter(
          (c) =>
            c.collection === 'memories' &&
            (kind === 'search'
              ? c.action === 'query'
              : c.action === 'get' &&
                Array.isArray(c.body['ids']) &&
                (c.body['include'] as string[] | undefined)?.includes('embeddings')),
        )
        .map((c) => c.body),
  }
}

const completeMetadata = (text: string, extra: Record<string, unknown> = {}) => ({
  data: text,
  user_id: 'agent',
  category: 'general',
  tags: '[]',
  created_at: NOW,
  updated_at: NOW,
  created_at_ms: Date.parse(NOW),
  updated_at_ms: Date.parse(NOW),
  status: 'active',
  ...extra,
})

const stored = (text: string, extra: Record<string, unknown> = {}): Stored => ({
  document: text,
  metadata: completeMetadata(text, extra),
  // Unit length, so a repair has no reason to rewrite it.
  embedding: [0.5, 0.5, 0.5, 0.5],
})

const fresh = (text: string): number[] => [1, text.length / 100, 0, 0]

function openStore(
  chroma: ReturnType<typeof fakeChroma>,
  hooks: Partial<
    Pick<ConstructorParameters<typeof ChromaHttpMemoryStore>[0], 'onWarning' | 'onIndexRepair'>
  > = {},
) {
  const store = new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
    ...hooks,
  })
  return store
}

const repairOptions = (
  embed: MemoryIndexRepairOptions['embed'],
  dimension: number | null = DIM,
) => ({
  dimension,
  embed,
})

describe('ChromaHttpMemoryStore.repairIndex', () => {
  it('writes again what the vector index lost, as it was stored, and unblocks filtered search', async () => {
    const chroma = fakeChroma(
      {
        memories: {
          'kept-1': stored('Kept memory'),
          // Keys of earlier writers survive a repair, as do typed values.
          'lost-1': stored('Lost memory', { agent_id: 'a1', rank: 3, pinned: true, score: 0.5 }),
        },
      },
      { memories: ['lost-1'] },
    )
    const warnings: ChromaStoreWarning[] = []
    const reports: MemoryIndexRepairReport[] = []
    const store = openStore(chroma, {
      onWarning: (warning) => warnings.push(warning),
      onIndexRepair: (report) => reports.push(report),
    })
    await store.init()
    const embedded: string[][] = []

    // Before the repair the filtered query fails; the search falls back to lexical ranking.
    expect(
      (await store.search({ query: 'memory', user_id: 'agent', queryVector: QUERY_VECTOR })).length,
    ).toBe(2)
    expect(warnings.map((warning) => warning.code)).toEqual(['vector_index_incomplete'])

    const outcome = await store.repairIndex(
      repairOptions(async (texts) => {
        embedded.push(texts)
        return texts.map(fresh)
      }),
    )
    expect(outcome).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 1, repaired: 1 },
    ])
    // Every checked collection is reported; what to make of it is the caller's choice.
    expect(reports).toEqual(outcome)

    expect(embedded).toEqual([['Lost memory']])
    const [written] = chroma.upserts('memories')
    expect(written!.body).toEqual({
      ids: ['lost-1'],
      embeddings: [normalizeVector(fresh('Lost memory'))],
      documents: ['Lost memory'],
      metadatas: [
        {
          data: 'Lost memory',
          user_id: 'agent',
          category: 'general',
          tags: '[]',
          created_at: NOW,
          updated_at: NOW,
          created_at_ms: Date.parse(NOW),
          updated_at_ms: Date.parse(NOW),
          status: 'active',
          agent_id: 'a1',
          rank: 3,
          pinned: true,
          score: 0.5,
        },
      ],
    })
    expect(chroma.items['memories']!['kept-1']).toEqual(stored('Kept memory'))

    // The vector index resolves the record again, so the filtered query goes through.
    const hits = await store.search({
      query: 'memory',
      user_id: 'agent',
      queryVector: QUERY_VECTOR,
    })
    expect(hits.map((hit) => hit.id).sort()).toEqual(['kept-1', 'lost-1'])
    // Squared L2 on unit vectors: cos = 1 - d/2.
    expect(hits[0]!.score).toBeCloseTo(0.9)
    expect(warnings).toHaveLength(1)
    // The check asked for the stored vectors, which is what showed the record as lost.
    expect(chroma.checks('vectors').length).toBeGreaterThan(0)

    // A second pass finds nothing left to write.
    chroma.calls.length = 0
    expect(await store.repairIndex(repairOptions(async () => []))).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 0, repaired: 0 },
    ])
    expect(chroma.upserts('memories')).toEqual([])
    expect(embedded).toHaveLength(1)
    await store.close()
  })

  it('finds every lost record among many by splitting only the blocks that fail', async () => {
    const many: Record<string, Stored> = {}
    const lostIds = ['m0', 'm17', 'm299', 'm1500', 'm2999']
    for (let i = 0; i < 3000; i += 1) many[`m${i}`] = stored(`memory ${i}`)
    const chroma = fakeChroma({ memories: many }, { memories: lostIds })
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 5, repaired: 5 })
    const writtenIds = chroma.upserts('memories').flatMap((call) => call.body['ids'] as string[])
    expect(new Set(writtenIds)).toEqual(new Set(lostIds))
    // One request covers the 3000 ids. Only the failing halves are asked again:
    // through a search while they are large, through their stored vectors once small.
    const searches = chroma.checks('search')
    const vectors = chroma.checks('vectors')
    expect(searches.length).toBeGreaterThan(1)
    expect(searches.length).toBeLessThan(40)
    // A search is never asked about a small block: that is its expensive question.
    expect(searches.every((body) => (body['ids'] as string[]).length > 500)).toBe(true)
    expect(vectors.length).toBeGreaterThan(searches.length)
    expect(vectors.every((body) => (body['ids'] as string[]).length <= 500)).toBe(true)
    expect(searches.every((body) => body['where'] === undefined)).toBe(true)
    await store.close()
  })

  it('asks a riddled block for its pieces instead of searching deeper and deeper', async () => {
    const many: Record<string, Stored> = {}
    // The first half of the collection is lost whole, as after a vector index rebuilt empty.
    const lostIds: string[] = []
    for (let i = 0; i < 3000; i += 1) {
      many[`m${i}`] = stored(`memory ${i}`)
      if (i < 1500) lostIds.push(`m${i}`)
    }
    const chroma = fakeChroma({ memories: many }, { memories: lostIds })
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 1500, repaired: 1500 })
    // The whole block, then both of its halves: once those fail alike, no search is
    // spent on it. One more search closes the repair by checking what was written.
    expect(chroma.checks('search')).toHaveLength(6)
    // About two cheap requests per lost record, where a search per record would take far
    // longer; one more per batch of 32 written, to make sure the index took them.
    expect(chroma.checks('vectors').length).toBeLessThan(1500 * 2 + 60)
    await store.close()
  })

  it('repairs the lexical collection from the text alone, without an embedder', async () => {
    const chroma = fakeChroma(
      {
        memories_lexical: {
          'lex-kept': {
            document: 'Kept',
            metadata: completeMetadata('Kept'),
            embedding: lexicalFallbackVector('Kept'),
          },
          'lex-lost': {
            document: 'Lexical memory',
            metadata: completeMetadata('Lexical memory'),
            embedding: lexicalFallbackVector('Lexical memory'),
          },
        },
      },
      { memories_lexical: ['lex-lost'] },
    )
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(
      repairOptions(async () => {
        throw new Error('the lexical collection needs no embedding')
      }, null),
    )
    expect(outcome[0]).toEqual({ collection: 'memories_lexical', orphans: 1, repaired: 1 })
    const [written] = chroma.upserts('memories_lexical')
    expect(written!.body['ids']).toEqual(['lex-lost'])
    expect(written!.body['embeddings']).toEqual([lexicalFallbackVector('Lexical memory')])
    await store.close()
  })

  it('reports an embedder that yields no vector and leaves the records as they are', async () => {
    const chroma = fakeChroma(
      { memories: { 'lost-1': stored('One'), 'lost-2': stored('Two') } },
      { memories: ['lost-1', 'lost-2'] },
    )
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(
      repairOptions(async (texts) => texts.map(() => null), null),
    )
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 2,
      repaired: 0,
      problem: 'embed_unavailable',
    })
    expect(chroma.upserts('memories')).toEqual([])
    await store.close()
  })

  it('spares the embedding when the vectors cannot fit the collection', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    const store = openStore(chroma)
    await store.init()

    // Known up front from the embedder...
    const known = repairOptions(async () => {
      throw new Error('must not embed')
    }, DIM + 1)
    expect(await store.repairIndex(known)).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 1, repaired: 0, problem: 'dimension_mismatch' },
    ])
    // ...and otherwise from the first vectors it returns.
    const outcome = await store.repairIndex(
      repairOptions(async (texts) => texts.map((text) => fresh(text).slice(0, 2)), null),
    )
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 1,
      repaired: 0,
      problem: 'dimension_mismatch',
    })
    expect(chroma.upserts('memories')).toEqual([])
    await store.close()
  })

  it('tries a failed embedding or write again before reporting it', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    const store = openStore(chroma)
    await store.init()

    let attempts = 0
    const outcome = await store.repairIndex(
      repairOptions(async (texts) => {
        attempts += 1
        if (attempts === 1) throw new Error('Embedding request failed (503)')
        return texts.map(fresh)
      }),
    )
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 1, repaired: 1 })
    expect(attempts).toBe(2)

    attempts = 0
    chroma.failures.push({ action: 'upsert', status: 503, body: 'busy', times: 1 })
    chroma.items['memories']!['lost-2'] = stored('Two')
    expect(await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 1, repaired: 1 },
    ])
    // One write for the first repair, then the failed one and its retry.
    expect(chroma.upserts('memories')).toHaveLength(3)
    await store.close()
  })

  it('gives up on a write that keeps failing and says what Chroma answered', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    chroma.failures.push({ action: 'upsert', status: 503, body: 'busy', times: 10 })
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 1,
      repaired: 0,
      problem: 'failed',
      detail: expect.stringContaining('Chroma HTTP 503'),
    })
    // The write, then once per retry delay.
    expect(chroma.upserts('memories')).toHaveLength(3)
    await store.close()
  })

  it('stops after the first batch the vector index does not take, instead of embedding the rest', async () => {
    const lost: Record<string, Stored> = {}
    const lostIds: string[] = []
    for (let i = 0; i < 70; i += 1) {
      lost[`lost-${i}`] = stored(`memory ${i}`)
      lostIds.push(`lost-${i}`)
    }
    const chroma = fakeChroma({ memories: lost }, { memories: lostIds })
    chroma.state.ignoreWrites = true
    const reports: MemoryIndexRepairReport[] = []
    const store = openStore(chroma, { onIndexRepair: (report) => reports.push(report) })
    await store.init()
    const embedded: string[][] = []

    const outcome = await store.repairIndex(
      repairOptions(async (texts) => {
        embedded.push(texts)
        return texts.map(fresh)
      }),
    )
    // Written, accepted, and still not indexed: said as such, with Chroma's own answer attached.
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 70,
      repaired: 0,
      problem: 'write_ignored',
      detail: 'Error finding id',
    })
    expect(reports[1]).toEqual(outcome[1])
    // One batch of 32 is all that was paid for.
    expect(chroma.upserts('memories')).toHaveLength(1)
    expect(embedded).toHaveLength(1)
    expect(embedded[0]).toHaveLength(32)
    await store.close()
  })

  it('asks once more before concluding that the vector index ignored a write', async () => {
    const lostIds = ['lost-1', 'lost-2', 'lost-3']
    const chroma = fakeChroma(
      { memories: Object.fromEntries(lostIds.map((id) => [id, stored(id)])) },
      { memories: lostIds },
    )
    // What was written shows up in the index only at the second time of asking.
    chroma.state.settleAfterChecks = 1
    const store = openStore(chroma)
    await store.init()
    let checksWhenWritten = -1
    chroma.hooks.beforeRequest = (call) => {
      if (call.action === 'upsert' && checksWhenWritten < 0) {
        checksWhenWritten = chroma.checks('vectors').length
      }
    }

    const outcome = await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 3, repaired: 3 })
    // Asked, found unresolved, asked again and found; then the closing check of what was written.
    expect(chroma.checks('vectors').length - checksWhenWritten).toBe(3)
    await store.close()
  })

  it('never writes a record that was deleted while it was being embedded', async () => {
    const chroma = fakeChroma(
      { memories: { 'lost-a': stored('A memory'), 'lost-b': stored('B memory') } },
      { memories: ['lost-a', 'lost-b'] },
    )
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(
      repairOptions(async (texts) => {
        // Deleted while the embedding is in flight, the way a tool call would.
        expect(await store.delete('lost-b', { hard: true })).toBe(true)
        return texts.map(fresh)
      }),
    )
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 1, repaired: 1 })
    expect(chroma.upserts('memories').map((call) => call.body['ids'])).toEqual([['lost-a']])
    expect(await store.get('lost-b')).toBeNull()
    await store.close()
  })

  it("treats only Chroma's unresolved-id answer as a lost record", async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    chroma.failures.push({
      // The page listing goes through; the check itself is what Chroma refuses.
      action: 'get',
      match: (body) => Array.isArray(body['ids']),
      status: 400,
      body: JSON.stringify({
        error: 'InvalidArgumentError',
        message: 'Collection expecting embedding with dimension of 4, got 3',
      }),
    })
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(
      repairOptions(async () => {
        throw new Error('must not embed')
      }),
    )
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 0,
      repaired: 0,
      problem: 'scan_failed',
      detail: expect.stringContaining('Chroma HTTP 400'),
    })
    expect(chroma.calls.map((call) => call.action)).toEqual(['get', 'get'])
    expect(chroma.upserts('memories')).toEqual([])
    await store.close()
  })

  it('checks nothing in an empty collection', async () => {
    const chroma = fakeChroma({ memories: {} })
    const store = openStore(chroma)
    await store.init()

    expect(await store.repairIndex(repairOptions(async () => []))).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 0, repaired: 0 },
    ])
    expect(chroma.calls).toEqual([])
    await store.close()
  })

  it(
    'lists a collection of any size in pages and checks each page in blocks',
    async () => {
      const many: Record<string, Stored> = {}
      for (let i = 0; i < 150_000; i += 1) many[`m${i}`] = stored(`memory ${i}`)
      const lostIds = ['m10', 'm149999']
      const chroma = fakeChroma({ memories: many }, { memories: lostIds })
      const store = openStore(chroma)
      await store.init()

      const outcome = await store.repairIndex(repairOptions(async (texts) => texts.map(fresh)))
      expect(outcome[1]).toEqual({ collection: 'memories', orphans: 2, repaired: 2 })
      const listings = chroma.calls.filter(
        (call) =>
          call.action === 'get' && call.body['ids'] === undefined && call.body['limit'] === 250_000,
      )
      expect(listings.map((call) => [call.body['offset'] ?? 0, call.body['limit']])).toEqual([
        [0, 250_000],
      ])
      // Whatever a block holds, healthy or not, it is first asked about as a whole.
      expect(
        chroma.checks('search').filter((body) => (body['ids'] as string[]).length === 50_000),
      ).toHaveLength(3)
      await store.close()
    },
    // The metadata backfill reads 150k records 200 at a time after the lost-id check.
    120_000,
  )

  it('does not take a record deleted by someone else during the check for a lost one', async () => {
    const chroma = fakeChroma({
      memories: { 'kept-1': stored('Kept'), 'gone-1': stored('Gone') },
    })
    const store = openStore(chroma)
    await store.init()
    // Gone from the server while its page is being checked, without this store knowing.
    chroma.hooks.beforeRequest = (call) => {
      if (call.action !== 'query') return
      chroma.hooks.beforeRequest = null
      chroma.forget('memories', 'gone-1')
    }

    const outcome = await store.repairIndex(
      repairOptions(async () => {
        throw new Error('nothing is there to write')
      }),
    )
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 0, repaired: 0 })
    expect(chroma.upserts('memories')).toEqual([])
    await store.close()
  })

  it('asks for a newer server instead of checking one that names no vector size', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    chroma.state.dimension = null
    const store = openStore(chroma)
    await store.init()

    const outcome = await store.repairIndex(
      repairOptions(async () => {
        throw new Error('must not embed')
      }),
    )
    expect(outcome[1]).toEqual({
      collection: 'memories',
      orphans: 0,
      repaired: 0,
      problem: 'unsupported_server',
    })
    // Not a page is listed before the server's answer is known.
    expect(chroma.calls).toEqual([])
    await store.close()
  })

  it('stops when asked, reports nothing, and does not pick the work back up', async () => {
    const many: Record<string, Stored> = {}
    for (let i = 0; i < 40; i += 1) many[`lost-${i}`] = stored(`memory ${i}`)
    const chroma = fakeChroma({ memories: many }, { memories: Object.keys(many) })
    const reports: MemoryIndexRepairReport[] = []
    const store = openStore(chroma, { onIndexRepair: (report) => reports.push(report) })
    await store.init()
    const controller = new AbortController()
    let embeddings = 0

    const outcome = await store.repairIndex({
      dimension: DIM,
      signal: controller.signal,
      // The signal arrives during the first batch of 32; the second is never reached.
      embed: async (texts) => {
        embeddings += 1
        controller.abort()
        return texts.map(fresh)
      },
    })
    expect(outcome[1]).toEqual({ collection: 'memories', orphans: 40, repaired: 0 })
    // The lexical collection had been checked before the stop; the other report is withheld.
    expect(reports).toEqual([{ collection: 'memories_lexical', orphans: 0, repaired: 0 }])
    expect(embeddings).toBe(1)
    expect(chroma.upserts('memories')).toEqual([])
    await store.close()
  })

  it('shares one run between callers that start together', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    const store = openStore(chroma)
    await store.init()

    const options = repairOptions(async (texts) => texts.map(fresh))
    const [first, second] = await Promise.all([
      store.repairIndex(options),
      store.repairIndex(options),
    ])
    expect(second).toEqual(first)
    expect(chroma.upserts('memories')).toHaveLength(1)
    await store.close()
  })
})

describe('MemoryEngine.repairIndex', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('has nothing to do for stores that keep no vector index', async () => {
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    expect(await memory.repairIndex()).toBeNull()
    await memory.close()

    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-repair-'))
    dirs.push(dir)
    const file = new MemoryEngine({ store: new FileMemoryStore(dir), embedder: new NoopEmbedder() })
    await file.init()
    expect(await file.repairIndex()).toBeNull()
    await file.close()
  })

  it('hands the store the embedder in batches, with the dimension it knows', async () => {
    const chroma = fakeChroma({ memories: { 'lost-1': stored('One') } }, { memories: ['lost-1'] })
    const batches: string[][] = []
    const embedder: Embedder = {
      name: 'fake',
      dimension: DIM,
      embed: async () => {
        throw new Error('the repair embeds in batches')
      },
      embedBatch: async (texts) => {
        batches.push(texts)
        return texts.map(fresh)
      },
    }
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
    })
    const engine = new MemoryEngine({ store, embedder })
    await engine.init()

    expect(await engine.repairIndex()).toEqual([
      { collection: 'memories_lexical', orphans: 0, repaired: 0 },
      { collection: 'memories', orphans: 1, repaired: 1 },
    ])
    expect(batches).toEqual([['One']])
    expect(chroma.upserts('memories')[0]!.body['embeddings']).toEqual([
      normalizeVector(fresh('One')),
    ])
    await engine.close()
  })
})

// The real server, for whoever has the Chroma CLI the project pins. It is the
// only way to see the failure the repair exists for, since the fake above is
// written from the same reading of Chroma as the repair itself.
const chromaCommand = resolveChromaCommand({})

describe.skipIf('error' in chromaCommand)(
  'ChromaHttpMemoryStore.repairIndex against a real Chroma',
  () => {
    it('writes again what a second server on the same directory left behind', async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-chroma-repair-'))
      const command = (chromaCommand as { command: string }).command
      // One directory, two servers: the second learns of the first's records, not the other way round.
      const owner = new ManagedChromaProcess({ dataPath: dir, command })
      const other = new ManagedChromaProcess({ dataPath: dir, command })
      const warnings: ChromaStoreWarning[] = []
      let store: ChromaHttpMemoryStore | null = null
      try {
        store = new ChromaHttpMemoryStore({
          baseUrl: await owner.start(),
          onWarning: (warning) => warnings.push(warning),
        })
        await store.init()
        await store.upsert(record('kept-1', 'Kept by the server that stays'), QUERY_VECTOR)
        const search = { query: 'server', user_id: 'agent', queryVector: QUERY_VECTOR }
        // The first read of a collection is when a server settles what its
        // directory holds; everything written after that stays unknown to it.
        expect((await store.search(search)).map((hit) => hit.id)).toEqual(['kept-1'])

        const outsider = new ChromaHttpMemoryStore({ baseUrl: await other.start() })
        await outsider.init()
        await outsider.upsert(
          record('lost-1', 'Written by a server that goes away'),
          [0.4, 0.3, 0.2, 0.1],
        )
        await outsider.close()
        await other.stop()

        // The owner's vector index never saw the record, so the filtered query fails.
        expect((await store.search(search)).map((hit) => hit.id).sort()).toEqual([
          'kept-1',
          'lost-1',
        ])
        expect(warnings.map((warning) => warning.code)).toEqual(['vector_index_incomplete'])

        const outcome = await store.repairIndex({
          dimension: DIM,
          embed: async (texts) => texts.map((text) => [text.length / 100, 0.5, 0.5, 0.5]),
        })
        expect(outcome).toEqual([
          { collection: 'memories_lexical', orphans: 0, repaired: 0 },
          { collection: 'memories', orphans: 1, repaired: 1 },
        ])
        expect((await store.search(search)).map((hit) => hit.id).sort()).toEqual([
          'kept-1',
          'lost-1',
        ])
        expect(warnings).toHaveLength(1)
      } finally {
        await store?.close()
        await owner.stop()
        rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)
  },
)
