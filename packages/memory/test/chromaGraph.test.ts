import { afterEach, describe, expect, it } from 'vitest'
import {
  canonicalEntityId,
  ChromaHttpMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  type ChromaStoreWarning,
  type DistanceSpace,
  type Embedder,
  type MemoryRelationInput,
} from '../src/index.js'

const DIM = 4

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
      if ('$in' in operator && !(operator['$in'] as unknown[]).includes(actual)) return false
      if (
        '$lte' in operator &&
        !(typeof actual === 'number' && actual <= Number(operator['$lte']))
      ) {
        return false
      }
      if (
        '$gte' in operator &&
        !(typeof actual === 'number' && actual >= Number(operator['$gte']))
      ) {
        return false
      }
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
 * A small Chroma v2 fake that filters metadata, serves both edge collections,
 * and rejects a vector whose dimension does not fit, exactly like real Chroma.
 */
function fakeChroma(options: { dimensions?: Record<string, number> } = {}) {
  const collectionIds: Record<string, string> = {
    memories: 'col-primary',
    memories_lexical: 'col-fallback',
    graph_edges: 'col-graph',
    graph_edges_lexical: 'col-graph-fallback',
  }
  const spaces: Record<string, DistanceSpace> = {
    memories: 'l2',
    memories_lexical: 'l2',
    graph_edges: 'cosine',
    graph_edges_lexical: 'cosine',
  }
  const collectionMetadata: Record<string, Record<string, unknown>> = {}
  const items: Stored[] = []
  const collectionCreates: Array<Record<string, unknown>> = []
  const calls: Array<{
    action: string
    collection: string
    body: Record<string, unknown>
  }> = []
  const collectionName = (id: string): string | null =>
    Object.entries(collectionIds).find(([, value]) => value === id)?.[0] ?? null
  const dimensionOf = (name: string): number =>
    options.dimensions?.[name] ??
    items.find((item) => item.collection === name)?.embedding.length ??
    (name.endsWith('_lexical') ? 128 : DIM)
  const collectionResponse = (name: string): Record<string, unknown> => ({
    id: collectionIds[name],
    name,
    dimension: dimensionOf(name),
    metadata: collectionMetadata[name] ?? {},
    configuration_json: { hnsw_configuration: { space: spaces[name] } },
  })
  const selected = (collection: string, where: Where | undefined): Stored[] =>
    items.filter((item) => item.collection === collection && matches(item.metadata, where))
  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), { status })
  const dimensionError = (name: string, vector: number[] | undefined): Response =>
    json(
      {
        detail: `Collection expecting embedding with dimension of ${dimensionOf(name)}, got ${vector?.length ?? 0}`,
      },
      400,
    )

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (url.endsWith('/heartbeat')) return json({})
    if (url.endsWith('/collections')) {
      if ((init?.method ?? 'POST').toUpperCase() === 'GET') {
        return json(Object.keys(collectionIds).map(collectionResponse))
      }
      const name = String(body['name'])
      const id = collectionIds[name]
      if (!id) return json({}, 404)
      collectionCreates.push(body)
      if (body['metadata']) {
        collectionMetadata[name] = body['metadata'] as Record<string, unknown>
      }
      return json(collectionResponse(name))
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

    if (action === 'upsert') {
      const ids = body['ids'] as string[]
      const embeddings = body['embeddings'] as number[][]
      const documents = body['documents'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>>
      for (const embedding of embeddings) {
        if (!embedding || embedding.length !== dimensionOf(name)) {
          return dimensionError(name, embedding)
        }
      }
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
      if (query.length !== dimensionOf(name)) return dimensionError(name, query)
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
    const offset = Number(body['offset'] ?? 0)
    const limit = Number(body['limit'] ?? matching.length)
    const page = matching.slice(offset, offset + limit)
    return json({
      ids: page.map((item) => item.id),
      documents: withDocuments ? page.map((item) => item.document) : null,
      metadatas: withMetadatas ? page.map((item) => item.metadata) : null,
    })
  }

  return {
    fetchImpl,
    items,
    collectionCreates,
    calls,
    seed(item: Stored): void {
      items.push(item)
    },
    graphQueries: () =>
      calls.filter((call) => call.action === 'query' && call.collection === 'graph_edges'),
    lexicalGraphQueries: () =>
      calls.filter((call) => call.action === 'query' && call.collection === 'graph_edges_lexical'),
  }
}

const stores: ChromaHttpMemoryStore[] = []
const engines: MemoryEngine[] = []
afterEach(async () => {
  while (engines.length > 0) await engines.pop()?.close()
  while (stores.length > 0) await stores.pop()?.close()
})

async function openStore(
  chroma: ReturnType<typeof fakeChroma>,
  onWarning?: (warning: ChromaStoreWarning) => void,
): Promise<ChromaHttpMemoryStore> {
  const store = new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
    ...(onWarning ? { onWarning } : {}),
  })
  stores.push(store)
  await store.init()
  return store
}

function graphItem(
  chroma: ReturnType<typeof fakeChroma>,
  subject: string,
  object: string,
  collection = 'graph_edges',
) {
  return chroma.items.find(
    (item) =>
      item.collection === collection &&
      item.metadata['subject_id'] === canonicalEntityId(subject) &&
      item.metadata['object_id'] === canonicalEntityId(object),
  )
}

const embed = async (texts: string[]): Promise<Array<number[] | null>> =>
  texts.map((text) => (text.includes('Redis') ? [0.9, 0.1, 0, 0] : [1, 0, 0, 0]))

describe('Chroma graph_edges vector-guided beam search', () => {
  it('creates the collection with cosine space and hydrates a second-hop memory', async () => {
    const chroma = fakeChroma()
    const store = await openStore(chroma)
    const graphCreate = chroma.collectionCreates.find((body) => body['name'] === 'graph_edges')
    expect(graphCreate).toMatchObject({
      name: 'graph_edges',
      get_or_create: true,
      metadata: { 'hnsw:space': 'cosine' },
    })

    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
      { sourceMemoryId: 'mem_100', embed, now: '2026-05-01T00:00:00.000Z' },
    )
    await store.applyRelations(
      'agent',
      [{ subject: '支付重构项目', predicate: '依赖', object: 'Redis 集群', op: 'add' }],
      { sourceMemoryId: 'mem_882', embed, now: '2026-05-02T00:00:00.000Z' },
    )
    expect(graphItem(chroma, '小王', '支付重构项目')?.metadata).toMatchObject({
      owner: 'agent',
      subject_name: '小王',
      predicate: '跟进',
      object_name: '支付重构项目',
      valid_to: '',
      valid_to_ms: 0,
      source_memory_id: 'mem_100',
    })

    const result = await store.queryGraph({
      owners: ['agent'],
      query: '小王跟进的项目是否受缓存影响',
      queryVector: [1, 0, 0, 0],
      maxHops: 2,
      maxEdges: 10,
    })
    expect(result.edges.map((edge) => `${edge.subject_name}->${edge.object_name}`)).toEqual(
      expect.arrayContaining(['小王->支付重构项目', '支付重构项目->Redis 集群']),
    )
    expect(result.memoryIds).toEqual(expect.arrayContaining(['mem_100', 'mem_882']))
    expect(result.edges[0]!.score).toBeGreaterThan(0)

    const queries = chroma.graphQueries()
    expect(queries).toHaveLength(2)
    const hopOneWhere = queries[0]!.body['where'] as Where
    expect(JSON.stringify(hopOneWhere)).toContain('valid_to_ms')
    expect(JSON.stringify(hopOneWhere)).toContain('$or')
    expect(JSON.stringify(hopOneWhere)).toContain(canonicalEntityId('小王'))
    const hopTwoWhere = queries[1]!.body['where'] as Where
    expect(JSON.stringify(hopTwoWhere)).toContain(canonicalEntityId('支付重构项目'))
    expect(JSON.stringify(hopTwoWhere)).not.toContain(canonicalEntityId('小王'))
  })

  it('finds only active edges by default and historical overlaps inside a window', async () => {
    const chroma = fakeChroma()
    const store = await openStore(chroma)
    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
      { sourceMemoryId: 'historical', embed, now: '2025-01-10T00:00:00.000Z' },
    )
    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' }],
      { now: '2025-06-01T00:00:00.000Z' },
    )
    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '关注', object: '缓存命中率', op: 'add' }],
      { sourceMemoryId: 'active', embed, now: '2026-01-01T00:00:00.000Z' },
    )

    const invalidated = graphItem(chroma, '小王', '支付重构项目')!
    expect(invalidated.metadata).toMatchObject({
      valid_to: '2025-06-01T00:00:00.000Z',
      valid_to_ms: Date.parse('2025-06-01T00:00:00.000Z'),
    })
    const update = chroma.calls.find(
      (call) => call.action === 'update' && call.collection === 'graph_edges',
    )
    expect(update?.body['embeddings']).toBeUndefined()

    const active = await store.queryGraph({
      owners: ['agent'],
      query: '小王',
      queryVector: [1, 0, 0, 0],
      maxHops: 1,
    })
    expect(active.edges.map((edge) => edge.object_name)).toEqual(['缓存命中率'])

    const historical = await store.queryGraph({
      owners: ['agent'],
      query: '小王',
      queryVector: [1, 0, 0, 0],
      maxHops: 1,
      start: '2025-01-01T00:00:00.000Z',
      end: '2025-12-31T00:00:00.000Z',
    })
    expect(historical.edges.map((edge) => edge.object_name)).toEqual(['支付重构项目'])
    expect(historical.memoryIds).toEqual(['historical'])

    const windowQuery = chroma.graphQueries().at(-1)!
    const where = windowQuery.body['where'] as Where
    expect(JSON.stringify(where)).toContain('valid_from_ms')
    expect(JSON.stringify(where)).not.toContain('valid_to_ms')
  })

  it('isolates scoped views by owner', async () => {
    const chroma = fakeChroma()
    const store = await openStore(chroma)
    await store.applyRelations(
      'agent',
      [{ subject: 'Alice', predicate: 'owns', object: 'Main Project', op: 'add' }],
      { sourceMemoryId: 'main-memory', embed },
    )
    await store.applyRelations(
      'sprite:scout',
      [{ subject: 'Alice', predicate: 'owns', object: 'Sprite Project', op: 'add' }],
      { sourceMemoryId: 'sprite-memory', embed },
    )
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    engines.push(memory)
    await memory.init()
    const view = memory.createScopedView({ owner: 'sprite:scout' })

    const sprite = await view.queryGraph({ query: 'Alice', maxHops: 1 })
    expect(sprite.edges.map((edge) => edge.object_name)).toEqual(['Sprite Project'])
    const main = await view.queryGraph({
      query: 'Alice',
      owners: ['agent'],
      maxHops: 1,
    })
    expect(main).toEqual({ edges: [], memoryIds: [] })
    const visibleMain = await memory.queryGraph({
      query: 'Alice',
      owners: ['agent'],
      maxHops: 1,
    })
    expect(visibleMain.edges.map((edge) => edge.object_name)).toEqual(['Main Project'])
    expect(view.readableEntityDirs()).toEqual([])
  })
})

it('falls back to a lexical projection when no embedder is available', async () => {
  const chroma = fakeChroma()
  const store = await openStore(chroma)
  const relations: MemoryRelationInput[] = [
    { subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' },
  ]
  await store.applyRelations('agent', relations, {
    sourceMemoryId: 'mem_1',
    now: '2026-05-01T00:00:00.000Z',
  })
  // Without a real vector the edge is staged in the 128-dim fallback
  // collection, never in a collection whose dimension is fixed by real data.
  const stored = graphItem(chroma, '小王', '支付重构项目', 'graph_edges_lexical')!
  expect(stored.embedding).toHaveLength(128)
  expect(graphItem(chroma, '小王', '支付重构项目')).toBeUndefined()
  const result = await store.queryGraph({
    owners: ['agent'],
    query: '小王',
    maxHops: 1,
  })
  expect(result.edges.map((edge) => edge.object_name)).toEqual(['支付重构项目'])
})

/** An embedder that records every text it was asked for. */
function recordingEmbedder(dimension: number): Embedder & { calls: string[] } {
  const calls: string[] = []
  return {
    name: 'recording',
    model: 'test-model',
    dimension,
    calls,
    async embed(text: string): Promise<number[] | null> {
      calls.push(text)
      return [1, 0, 0, 0].slice(0, dimension)
    },
    async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
      calls.push(...texts)
      return texts.map(() => [1, 0, 0, 0].slice(0, dimension))
    },
  }
}

it('embeds the query before queryGraph so no 128-dim fallback reaches graph_edges', async () => {
  const chroma = fakeChroma({ dimensions: { graph_edges: 4 } })
  const store = await openStore(chroma)
  await store.applyRelations(
    'agent',
    [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
    { sourceMemoryId: 'mem_1', embed, now: '2026-05-01T00:00:00.000Z' },
  )
  const embedder = recordingEmbedder(4)
  const memory = new MemoryEngine({ store, embedder })
  engines.push(memory)
  await memory.init()

  const result = await memory.queryGraph({
    owners: ['agent'],
    query: '小王跟进的项目',
    maxHops: 1,
  })
  expect(result.edges.map((edge) => edge.object_name)).toEqual(['支付重构项目'])
  // The configured embedder was asked for the query, and the vector went to
  // `graph_edges`; the old bug skipped this and sent a 128-dim lexical vector.
  expect(embedder.calls).toContain('小王跟进的项目')
  expect(chroma.graphQueries().length).toBeGreaterThan(0)
  expect(chroma.lexicalGraphQueries().length).toBeGreaterThan(0)
})

/** A legacy edge collection locked to 768 dimensions. */
function seedLegacyGraphEdge(chroma: ReturnType<typeof fakeChroma>): void {
  const vector = Array.from({ length: 768 }, () => 0.01)
  chroma.seed({
    collection: 'graph_edges',
    id: 'legacy-edge',
    document: 'Alice owns Legacy Project',
    embedding: vector,
    metadata: {
      owner: 'agent',
      subject_id: canonicalEntityId('Alice'),
      subject_name: 'Alice',
      predicate: 'owns',
      object_id: canonicalEntityId('Legacy Project'),
      object_name: 'Legacy Project',
      valid_from: '2025-01-01T00:00:00.000Z',
      valid_from_ms: Date.parse('2025-01-01T00:00:00.000Z'),
      valid_to: '',
      valid_to_ms: 0,
      source_memory_id: 'legacy-memory',
    },
  })
}

it('stages relations in graph_edges_lexical against a 768-dim graph_edges and reads both', async () => {
  const chroma = fakeChroma()
  seedLegacyGraphEdge(chroma)
  const warnings: ChromaStoreWarning[] = []
  const store = await openStore(chroma, (warning) => warnings.push(warning))
  const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  engines.push(memory)
  await memory.init()

  const applied = await memory.applyRelations(
    [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
    { userId: 'agent', sourceMemoryId: 'mem_1' },
  )
  expect(applied.added).toBe(1)
  const staged = graphItem(chroma, '小王', '支付重构项目', 'graph_edges_lexical')!
  expect(staged.embedding).toHaveLength(128)
  expect(graphItem(chroma, '小王', '支付重构项目')).toBeUndefined()

  const result = await memory.queryGraph({
    owners: ['agent'],
    query: 'Alice 小王',
    maxHops: 1,
  })
  expect(result.edges.map((edge) => `${edge.subject_name}->${edge.object_name}`)).toEqual(
    expect.arrayContaining(['Alice->Legacy Project', '小王->支付重构项目']),
  )
  expect(warnings.some((warning) => warning.code === 'embedding_dimension_mismatch')).toBe(false)
})

it('stages mismatched relation vectors and warns once when the graph query falls back', async () => {
  const chroma = fakeChroma()
  seedLegacyGraphEdge(chroma)
  const warnings: ChromaStoreWarning[] = []
  const store = await openStore(chroma, (warning) => warnings.push(warning))
  const embedder = recordingEmbedder(4)
  const memory = new MemoryEngine({ store, embedder })
  engines.push(memory)
  await memory.init()

  await memory.applyRelations(
    [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
    { userId: 'agent', sourceMemoryId: 'mem_1' },
  )
  // The 4-dim vector cannot go to the 768-dim collection: the edge is staged
  // in the lexical sibling and the caller sees one warning, not an HTTP 400.
  const staged = graphItem(chroma, '小王', '支付重构项目', 'graph_edges_lexical')!
  expect(staged.embedding).toHaveLength(128)
  expect(graphItem(chroma, '小王', '支付重构项目')).toBeUndefined()

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await memory.queryGraph({
      owners: ['agent'],
      query: 'Alice 小王',
      maxHops: 1,
    })
    expect(result.edges.map((edge) => `${edge.subject_name}->${edge.object_name}`)).toEqual(
      expect.arrayContaining(['Alice->Legacy Project', '小王->支付重构项目']),
    )
  }
  expect(warnings.map((warning) => warning.code)).toEqual(['embedding_dimension_mismatch'])
  expect(warnings[0]!.detail).toContain('768')
})
