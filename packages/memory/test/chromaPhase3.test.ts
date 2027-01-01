import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import { ChromaHttpMemoryStore, tagKey, type DistanceSpace } from '../src/index.js'

const DIM = 4
const TARGET_START = '2026-05-01T00:00:00.000Z'
const TARGET_END = '2026-05-31T23:59:59.999Z'

interface Stored {
  collection: string
  id: string
  document: string
  metadata: Record<string, unknown>
  embedding: number[]
}

type Where = Record<string, unknown>

function matches(metadata: Record<string, unknown>, where: Where | undefined): boolean {
  if (!where) return true
  for (const [key, expected] of Object.entries(where)) {
    if (key === '$and') {
      if (!(expected as Where[]).every((clause) => matches(metadata, clause))) return false
      continue
    }
    if (key === '$or') {
      if (!(expected as Where[]).some((clause) => matches(metadata, clause))) return false
      continue
    }
    const actual = metadata[key]
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      const operator = expected as Record<string, unknown>
      if (
        '$gte' in operator &&
        !(typeof actual === 'number' && actual >= Number(operator['$gte']))
      ) {
        return false
      }
      if (
        '$lte' in operator &&
        !(typeof actual === 'number' && actual <= Number(operator['$lte']))
      ) {
        return false
      }
      if ('$in' in operator && !(operator['$in'] as unknown[]).includes(actual)) return false
      continue
    }
    if (actual !== expected) return false
  }
  return true
}

function dot(left: readonly number[], right: readonly number[]): number {
  let total = 0
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    total += (left[index] ?? 0) * (right[index] ?? 0)
  }
  return total
}

function norm(vector: readonly number[]): number {
  return Math.sqrt(dot(vector, vector))
}

function distanceFor(space: DistanceSpace, query: number[], embedding: number[]): number {
  if (space === 'cosine') {
    const denominator = norm(query) * norm(embedding)
    return denominator === 0 ? 1 : 1 - dot(query, embedding) / denominator
  }
  if (space === 'ip') return 1 - dot(query, embedding)
  let total = 0
  for (let index = 0; index < Math.max(query.length, embedding.length); index += 1) {
    total += ((query[index] ?? 0) - (embedding[index] ?? 0)) ** 2
  }
  return total
}

/**
 * A small but honest Chroma v2 fake: filters are evaluated, distances follow
 * the collection's configured space, and metadata updates never touch
 * embeddings. It records every call so pushdown payloads can be asserted.
 */
function fakeChroma(primarySpace: DistanceSpace = 'l2') {
  const collectionIds: Record<string, string> = {
    memories: 'col-primary',
    memories_lexical: 'col-fallback',
    graph_edges: 'col-graph',
    graph_edges_lexical: 'col-graph-fallback',
  }
  const spaces: Record<string, DistanceSpace> = {
    memories: primarySpace,
    memories_lexical: 'l2',
    graph_edges: 'cosine',
    graph_edges_lexical: 'cosine',
  }
  const items: Stored[] = []
  const calls: Array<{
    action: string
    collection: string
    body: Record<string, unknown>
  }> = []

  const collectionName = (id: string): string | null =>
    Object.entries(collectionIds).find(([, value]) => value === id)?.[0] ?? null

  const selected = (collection: string, where: Where | undefined): Stored[] =>
    items.filter((item) => item.collection === collection && matches(item.metadata, where))

  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), { status })

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (url.endsWith('/heartbeat')) return json({})
    if (url.endsWith('/collections')) {
      const name = String(body['name'])
      const id = collectionIds[name]
      if (!id) return json({}, 404)
      const first = items.find((item) => item.collection === name)
      return json({
        id,
        name,
        dimension: first ? first.embedding.length : name.endsWith('_lexical') ? 128 : DIM,
        configuration_json: { hnsw_configuration: { space: spaces[name] } },
      })
    }
    const countMatch = url.match(/\/collections\/([^/]+)\/count$/)
    if (countMatch) {
      const name = collectionName(countMatch[1]!)
      if (!name) return json({}, 404)
      return json(items.filter((item) => item.collection === name).length)
    }
    const match = url.match(/\/collections\/([^/]+)\/(get|query|upsert|update|delete)$/)
    const name = match ? collectionName(match[1]!) : null
    if (!match || !name) return json({}, 404)
    const action = match[2]!
    calls.push({ action, collection: name, body })
    const include = body['include'] as string[] | undefined
    const includeEverything = include === undefined
    const withDocuments = includeEverything || include.includes('documents')
    const withMetadatas = includeEverything || include.includes('metadatas')
    const withEmbeddings = include?.includes('embeddings') ?? false

    if (action === 'upsert') {
      const ids = body['ids'] as string[]
      const embeddings = body['embeddings'] as number[][]
      const documents = body['documents'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>>
      ids.forEach((id, index) => {
        const existing = items.findIndex((item) => item.collection === name && item.id === id)
        if (existing >= 0) items.splice(existing, 1)
        items.push({
          collection: name,
          id,
          document: documents[index] ?? '',
          metadata: metadatas[index] ?? {},
          embedding: embeddings[index] ?? [],
        })
      })
      return json({})
    }
    if (action === 'update') {
      const ids = body['ids'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>> | undefined
      const embeddings = body['embeddings'] as number[][] | undefined
      ids.forEach((id, index) => {
        const target = items.find((item) => item.collection === name && item.id === id)
        if (!target) return
        if (metadatas?.[index]) target.metadata = metadatas[index]!
        if (embeddings?.[index]) target.embedding = embeddings[index]!
      })
      return json({})
    }
    if (action === 'delete') {
      const ids = body['ids'] as string[]
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index]!
        if (item.collection === name && ids.includes(item.id)) items.splice(index, 1)
      }
      return json({ deleted: ids.length })
    }
    const requested = body['ids'] as string[] | undefined
    const matching = selected(name, body['where'] as Where | undefined).filter(
      (item) => !requested || requested.includes(item.id),
    )
    if (action === 'query') {
      const query = (body['query_embeddings'] as number[][])[0] ?? []
      const ranked = matching
        .map((item) => ({ item, distance: distanceFor(spaces[name]!, query, item.embedding) }))
        .sort(
          (left, right) =>
            left.distance - right.distance || left.item.id.localeCompare(right.item.id),
        )
        .slice(0, Number(body['n_results'] ?? matching.length))
      return json({
        ids: [ranked.map((entry) => entry.item.id)],
        documents: withDocuments ? [ranked.map((entry) => entry.item.document)] : null,
        metadatas: withMetadatas ? [ranked.map((entry) => entry.item.metadata)] : null,
        distances: [ranked.map((entry) => entry.distance)],
      })
    }
    // `get` pages by offset/limit, as Chroma does.
    const offset = Number(body['offset'] ?? 0)
    const limit = Number(body['limit'] ?? matching.length)
    const page = matching.slice(offset, offset + limit)
    return json({
      ids: page.map((item) => item.id),
      documents: withDocuments ? page.map((item) => item.document) : null,
      metadatas: withMetadatas ? page.map((item) => item.metadata) : null,
      ...(withEmbeddings ? { embeddings: page.map((item) => item.embedding) } : {}),
    })
  }

  return {
    fetchImpl,
    items,
    calls,
    queries: (collection = 'memories') =>
      calls.filter((call) => call.action === 'query' && call.collection === collection),
    updates: (collection = 'memories') =>
      calls.filter((call) => call.action === 'update' && call.collection === collection),
    seed(item: Stored): void {
      items.push(item)
    },
  }
}

function record(
  id: string,
  content: string,
  options: {
    tags?: string[]
    created_at?: string
    updated_at?: string
    hash?: string
    user_id?: string
  } = {},
): MemoryRecord {
  const createdAt = options.created_at ?? '2026-01-01T00:00:00.000Z'
  return {
    id,
    user_id: options.user_id ?? 'agent',
    content,
    category: 'general',
    tags: options.tags ?? [],
    hash: options.hash ?? `hash-${id}`,
    created_at: createdAt,
    updated_at: options.updated_at ?? createdAt,
    metadata: {},
  }
}

function openStore(chroma: ReturnType<typeof fakeChroma>): ChromaHttpMemoryStore {
  return new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
  })
}

const stores: ChromaHttpMemoryStore[] = []
afterEach(async () => {
  while (stores.length > 0) await stores.pop()?.close()
})

describe('Chroma metadata filter pushdown', () => {
  it('recalls every target among 200+ distractors through pushed-down where clauses', async () => {
    const chroma = fakeChroma('cosine')
    const store = openStore(chroma)
    stores.push(store)
    await store.init()

    for (let index = 0; index < 220; index += 1) {
      const angle = (index / 220) * Math.PI
      await store.upsert(
        record(`noise-${index}`, `noise memory ${index}`, {
          tags: ['noise'],
          created_at: '2025-01-01T00:00:00.000Z',
        }),
        [0, Math.cos(angle), Math.sin(angle), 0],
      )
    }
    const targets = [0, 1, 2].map((index) =>
      record(`target-${index}`, `needle memory ${index}`, {
        tags: ['needle'],
        created_at: '2026-05-10T00:00:00.000Z',
      }),
    )
    for (const target of targets) {
      await store.upsert(target, [1, 0, 0, 0])
    }

    chroma.calls.length = 0
    const hits = await store.search({
      query: 'needle',
      user_id: 'agent',
      tags: ['needle'],
      start: TARGET_START,
      end: TARGET_END,
      top_k: 3,
      threshold: 0.1,
      queryVector: [1, 0, 0, 0],
    })

    expect(hits.map((hit) => hit.id).sort()).toEqual(targets.map((target) => target.id).sort())
    expect(hits.every((hit) => hit.score === 1)).toBe(true)
    const [firstQuery] = chroma.queries()
    const where = firstQuery!.body['where'] as Where
    const clauses = (where['$and'] as Where[]) ?? [where]
    expect(clauses).toContainEqual({ status: 'active' })
    expect(clauses).toContainEqual({ [tagKey('needle')]: true })
    expect(clauses).toContainEqual({ created_at_ms: { $gte: Date.parse(TARGET_START) } })
    expect(clauses).toContainEqual({ created_at_ms: { $lte: Date.parse(TARGET_END) } })
  })

  it('falls back to a broad query for legacy rows until metadata is repaired', async () => {
    const chroma = fakeChroma('cosine')
    chroma.seed({
      collection: 'memories',
      id: 'legacy-1',
      document: 'legacy needle memory',
      metadata: {
        data: 'legacy needle memory',
        user_id: 'agent',
        category: 'general',
        tags: JSON.stringify(['needle']),
        hash: 'legacy-hash',
        created_at: '2026-05-10T00:00:00.000Z',
      },
      embedding: [1, 0, 0, 0],
    })
    const store = openStore(chroma)
    stores.push(store)
    await store.init()

    const hits = await store.search({
      query: 'needle',
      user_id: 'agent',
      tags: ['needle'],
      start: TARGET_START,
      end: TARGET_END,
      top_k: 3,
      threshold: 0.1,
      queryVector: [1, 0, 0, 0],
    })
    expect(hits.map((hit) => hit.id)).toEqual(['legacy-1'])
    const queries = chroma.queries()
    expect(queries.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(queries[0]!.body['where'])).toContain('status')
    expect(JSON.stringify(queries[1]!.body['where'])).not.toContain('status')
  })
})

describe('Chroma exact cosine scoring', () => {
  for (const space of ['l2', 'cosine'] as const) {
    it(`recovers cosine similarity from ${space} distance`, async () => {
      const chroma = fakeChroma(space)
      const store = openStore(chroma)
      stores.push(store)
      await store.init()

      const half = [0.5, Math.sqrt(0.75), 0, 0]
      await store.upsert(record('same', 'same direction'), [1, 0, 0, 0])
      await store.upsert(record('half', 'half direction'), half)
      await store.upsert(record('orthogonal', 'orthogonal direction'), [0, 1, 0, 0])

      const hits = await store.search({
        query: 'direction',
        user_id: 'agent',
        top_k: 5,
        threshold: 0.1,
        queryVector: [1, 0, 0, 0],
      })
      expect(hits.map((hit) => hit.id)).toEqual(['same', 'half'])
      expect(hits[0]!.score).toBeCloseTo(1, 6)
      expect(hits[1]!.score).toBeCloseTo(0.5, 6)
      // Orthogonal vectors score 0 and are filtered by the threshold.
      expect(hits.some((hit) => hit.id === 'orthogonal')).toBe(false)
    })
  }
})

describe('Chroma soft archive and restore', () => {
  it('archives, lists on request, restores, supersedes, and hard-deletes', async () => {
    const chroma = fakeChroma()
    const store = openStore(chroma)
    stores.push(store)
    await store.init()
    const original = record('m1', 'original memory', { tags: ['one'] })
    const replacement = record('m2', 'replacement memory', { tags: ['two'] })
    await store.upsert(original, [1, 0, 0, 0])
    await store.upsert(replacement, [0, 1, 0, 0])

    expect(await store.delete('m1')).toBe(true)
    const archived = await store.get('m1')
    expect(archived).toMatchObject({ status: 'archived' })
    // A soft delete never touches the stored embedding.
    const metadataUpdate = chroma.updates().at(-1)!
    expect(metadataUpdate.body['embeddings']).toBeUndefined()
    expect((metadataUpdate.body['metadatas'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      status: 'archived',
      data: 'original memory',
      [tagKey('one')]: true,
    })
    expect(await store.findByHash('agent', 'hash-m1')).toBeNull()
    expect((await store.list('agent')).map((memory) => memory.id)).toEqual(['m2'])
    expect(
      (await store.list('agent', 10, { includeArchived: true })).map((memory) => memory.id).sort(),
    ).toEqual(['m1', 'm2'])
    expect(
      (await store.search({ query: 'original', user_id: 'agent' })).map((hit) => hit.id),
    ).toEqual([])
    expect(
      (
        await store.search({
          query: 'original',
          user_id: 'agent',
          include_archived: true,
        })
      ).map((hit) => hit.id),
    ).toEqual(['m1'])

    const restored = await store.restore('m1')
    expect(restored).toMatchObject({ id: 'm1', status: 'active' })
    expect(restored?.superseded_by).toBeUndefined()
    expect((await store.list('agent')).map((memory) => memory.id).sort()).toEqual(['m1', 'm2'])

    expect(await store.delete('m2', { status: 'superseded', supersededBy: 'm1' })).toBe(true)
    expect(await store.get('m2')).toMatchObject({
      status: 'superseded',
      superseded_by: 'm1',
    })
    expect(await store.delete('m2', { hard: true })).toBe(true)
    expect(await store.get('m2')).toBeNull()
  })

  it('writes the same fact cleanly after its earlier record was archived', async () => {
    const chroma = fakeChroma()
    const store = openStore(chroma)
    stores.push(store)
    await store.init()
    await store.upsert(record('old', 'same fact', { hash: 'same-hash' }), [1, 0, 0, 0])
    expect(await store.findByHash('agent', 'same-hash')).toMatchObject({ id: 'old' })
    await store.delete('old')
    expect(await store.findByHash('agent', 'same-hash')).toBeNull()
    await store.upsert(record('new', 'same fact', { hash: 'same-hash' }), [1, 0, 0, 0])
    expect(await store.findByHash('agent', 'same-hash')).toMatchObject({ id: 'new' })
  })
})

describe('Chroma lossless repair backfill', () => {
  it('adds scalar metadata and normalizes vectors in place without calling the embedder', async () => {
    const chroma = fakeChroma()
    const createdAt = '2026-02-03T04:05:06.000Z'
    chroma.seed({
      collection: 'memories',
      id: 'legacy-1',
      document: 'legacy memory',
      metadata: {
        data: 'legacy memory',
        user_id: 'agent',
        category: 'fact',
        tags: JSON.stringify(['Alpha']),
        hash: 'legacy-hash',
        created_at: createdAt,
        updated_at: createdAt,
        agent_id: 'a1',
        rank: 3,
      },
      embedding: [3, 4, 0, 0],
    })
    const store = openStore(chroma)
    stores.push(store)
    await store.init()
    let embedded = 0
    const reports = await store.repairIndex({
      dimension: DIM,
      embed: async (texts) => {
        embedded += texts.length
        return texts.map(() => [1, 0, 0, 0])
      },
    })
    const report = reports.find((entry) => entry.collection === 'memories')!
    expect(report).toMatchObject({
      collection: 'memories',
      orphans: 0,
      repaired: 0,
      metadataUpdated: 1,
      vectorsNormalized: 1,
    })
    expect(embedded).toBe(0)

    const stored = chroma.items.find((item) => item.id === 'legacy-1')!
    expect(stored.metadata).toMatchObject({
      data: 'legacy memory',
      user_id: 'agent',
      category: 'fact',
      tags: JSON.stringify(['Alpha']),
      hash: 'legacy-hash',
      created_at: createdAt,
      updated_at: createdAt,
      created_at_ms: Date.parse(createdAt),
      updated_at_ms: Date.parse(createdAt),
      status: 'active',
      agent_id: 'a1',
      rank: 3,
      [tagKey('Alpha')]: true,
    })
    expect(stored.embedding).toEqual([0.6, 0.8, 0, 0])
    // Direction is preserved: the normalized dot stays 1.
    const direction = dot(stored.embedding, [3 / 5, 4 / 5, 0, 0])
    expect(direction).toBeCloseTo(1, 10)

    const metadataUpdates = chroma
      .updates()
      .filter((call) => (call.body['metadatas'] as unknown[] | undefined)?.length)
    const vectorUpdates = chroma
      .updates()
      .filter((call) => (call.body['embeddings'] as unknown[] | undefined)?.length)
    expect(metadataUpdates.length).toBeGreaterThan(0)
    expect(vectorUpdates.length).toBeGreaterThan(0)
  })

  it('leaves an already complete record untouched', async () => {
    const chroma = fakeChroma()
    const createdAt = '2026-02-03T04:05:06.000Z'
    chroma.seed({
      collection: 'memories',
      id: 'complete-1',
      document: 'complete memory',
      metadata: {
        data: 'complete memory',
        user_id: 'agent',
        category: 'fact',
        tags: '[]',
        hash: 'complete-hash',
        created_at: createdAt,
        updated_at: createdAt,
        created_at_ms: Date.parse(createdAt),
        updated_at_ms: Date.parse(createdAt),
        status: 'active',
      },
      embedding: [1, 0, 0, 0],
    })
    const store = openStore(chroma)
    stores.push(store)
    await store.init()
    const reports = await store.repairIndex({
      dimension: DIM,
      embed: async () => {
        throw new Error('the repair must not embed')
      },
    })
    expect(reports.find((entry) => entry.collection === 'memories')).toEqual({
      collection: 'memories',
      orphans: 0,
      repaired: 0,
    })
    expect(chroma.updates()).toEqual([])
  })
})

it('tags map to metadata keys that survive the upsert path', async () => {
  const chroma = fakeChroma()
  const store = openStore(chroma)
  stores.push(store)
  await store.init()
  await store.upsert(
    record('tagged', 'tagged memory', { tags: ['Alpha', '手冲咖啡'] }),
    [1, 0, 0, 0],
  )
  const stored = chroma.items.find((item) => item.id === 'tagged')!
  expect(stored.metadata[tagKey('Alpha')]).toBe(true)
  expect(stored.metadata[tagKey('手冲咖啡')]).toBe(true)
  expect(stored.metadata['tags']).toBe(JSON.stringify(['Alpha', '手冲咖啡']))
  expect(createHash('sha256').update('alpha').digest('hex')).toHaveLength(64)
})
