import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import {
  ChromaHttpMemoryStore,
  DEFAULT_LOCAL_EMBED_MODEL,
  FileMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  OpenAICompatEmbedder,
  canonicalEntityId,
  describeEmbedder,
  type ChromaStoreWarning,
  type DistanceSpace,
  type Embedder,
  type EmbedderDescriptor,
} from '../src/index.js'

const NOW = '2026-01-02T03:04:05.000Z'
const LATER = '2026-02-03T04:05:06.000Z'
const DIM = 4
const LEGACY_DIM = 768

type Where = Record<string, unknown>

interface FakeItem {
  document: string
  metadata: Record<string, unknown>
  embedding: number[]
}

interface FakeCollection {
  id: string
  name: string
  dimension: number | null
  space: DistanceSpace
  metadata: Record<string, unknown>
  items: Map<string, FakeItem>
}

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
 * A mutable Chroma v2 fake with the full collection lifecycle the store uses:
 * listing, get-or-create, renames with metadata (empty 204 bodies), deletes by
 * collection name, per-collection dimensions, and every record operation.
 */
function fakeChroma() {
  let nextCollection = 1
  const collections = new Map<string, FakeCollection>()
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), { status })
  const empty = (): Response => new Response(null, { status: 204 })
  const byName = (name: string): FakeCollection | undefined =>
    [...collections.values()].find((collection) => collection.name === name)

  const createCollection = (
    name: string,
    metadata: Record<string, unknown> = {},
  ): FakeCollection => {
    const collection: FakeCollection = {
      id: `col-${nextCollection++}`,
      name,
      dimension: null,
      space: (String(metadata['hnsw:space'] ?? 'l2').toLowerCase() as DistanceSpace) || 'l2',
      metadata: { ...metadata },
      items: new Map(),
    }
    collections.set(collection.id, collection)
    return collection
  }

  const ensureCollection = (name: string): FakeCollection => byName(name) ?? createCollection(name)

  const seed = (
    name: string,
    id: string,
    document: string,
    metadata: Record<string, unknown>,
    embedding: number[],
  ): void => {
    const collection = ensureCollection(name)
    collection.dimension = embedding.length
    collection.items.set(id, { document, metadata, embedding })
  }

  const lockDimension = (name: string, dimension: number): void => {
    ensureCollection(name).dimension = dimension
  }

  const recordResponse = (
    collection: FakeCollection,
    ids: string[],
    body: Record<string, unknown>,
  ): Response => {
    const include = body['include'] as string[] | undefined
    const all = include === undefined
    const withDocuments = all || include.includes('documents')
    const withMetadatas = all || include.includes('metadatas')
    const withEmbeddings = all || include.includes('embeddings')
    const items = ids.map((id) => collection.items.get(id)!).filter(Boolean)
    return json({
      ids,
      documents: withDocuments ? items.map((item) => item.document) : null,
      metadatas: withMetadatas ? items.map((item) => item.metadata) : null,
      ...(withEmbeddings ? { embeddings: items.map((item) => item.embedding) } : {}),
    })
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ method, path: url, body })
    if (url.endsWith('/heartbeat')) return json({})

    if (url.endsWith('/collections')) {
      if (method === 'GET') {
        return json(
          [...collections.values()].map((collection) => ({
            id: collection.id,
            name: collection.name,
            dimension: collection.dimension,
            metadata: collection.metadata,
            configuration_json: { hnsw_configuration: { space: collection.space } },
          })),
        )
      }
      const name = String(body['name'])
      const existing = byName(name)
      if (existing) return json({ id: existing.id, name: existing.name })
      const metadata = (body['metadata'] as Record<string, unknown> | undefined) ?? {}
      const created = createCollection(name, metadata)
      return json({ id: created.id, name: created.name })
    }

    const collectionUpdate = url.match(/\/collections\/([^/]+)$/)
    if (collectionUpdate && !url.endsWith('/collections')) {
      const id = decodeURIComponent(collectionUpdate[1]!)
      if (method === 'PUT') {
        const collection = collections.get(id)
        if (!collection) return json({}, 404)
        const newName = typeof body['new_name'] === 'string' ? body['new_name'] : undefined
        if (newName) {
          const conflict = byName(newName)
          if (conflict && conflict.id !== collection.id) return json({}, 409)
          collection.name = newName
        }
        if (body['new_metadata'] && typeof body['new_metadata'] === 'object') {
          collection.metadata = body['new_metadata'] as Record<string, unknown>
        }
        return empty()
      }
      if (method === 'DELETE') {
        const collection = byName(id)
        if (!collection) return json({}, 404)
        collections.delete(collection.id)
        return empty()
      }
      return json({}, 404)
    }

    const countMatch = url.match(/\/collections\/([^/]+)\/count$/)
    if (countMatch) {
      const collection = collections.get(decodeURIComponent(countMatch[1]!))
      if (!collection) return json({}, 404)
      return json(collection.items.size)
    }

    const recordMatch = url.match(/\/collections\/([^/]+)\/(get|query|upsert|update|delete)$/)
    if (!recordMatch) return json({}, 404)
    const collection = collections.get(decodeURIComponent(recordMatch[1]!))
    if (!collection) return json({}, 404)
    const action = recordMatch[2]!

    const dimensionError = (vector: number[] | undefined): Response =>
      json(
        {
          detail: `Collection expecting embedding with dimension of ${collection.dimension}, got ${vector?.length ?? 0}`,
        },
        400,
      )

    if (action === 'upsert') {
      const ids = body['ids'] as string[]
      const embeddings = body['embeddings'] as number[][]
      const documents = body['documents'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>>
      for (const embedding of embeddings) {
        if (!embedding || embedding.length === 0) return dimensionError(embedding)
        if (collection.dimension === null) collection.dimension = embedding.length
        if (embedding.length !== collection.dimension) return dimensionError(embedding)
      }
      ids.forEach((id, index) => {
        collection.items.set(id, {
          document: documents[index] ?? '',
          metadata: metadatas[index] ?? {},
          embedding: embeddings[index]!,
        })
      })
      return json({})
    }

    if (action === 'update') {
      const ids = body['ids'] as string[]
      const metadatas = body['metadatas'] as Array<Record<string, unknown>> | undefined
      const embeddings = body['embeddings'] as number[][] | undefined
      ids.forEach((id, index) => {
        const item = collection.items.get(id)
        if (!item) return
        if (metadatas?.[index]) item.metadata = metadatas[index]!
        if (embeddings?.[index]) item.embedding = embeddings[index]!
      })
      return json({})
    }

    if (action === 'delete') {
      for (const id of body['ids'] as string[]) collection.items.delete(id)
      return json({ deleted: 1 })
    }

    const requested = body['ids'] as string[] | undefined
    const selected = [...collection.items.entries()].filter(
      ([id, item]) =>
        (!requested || requested.includes(id)) && matches(item.metadata, body['where'] as Where),
    )

    if (action === 'query') {
      const query = (body['query_embeddings'] as number[][])[0] ?? []
      if (collection.dimension !== null && query.length !== collection.dimension) {
        return dimensionError(query)
      }
      const ranked = selected
        .map(([id, item]) => ({
          id,
          item,
          distance: distanceFor(collection.space, query, item.embedding),
        }))
        .sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id))
        .slice(0, Number(body['n_results'] ?? selected.length))
      const include = body['include'] as string[] | undefined
      const all = include === undefined
      return json({
        ids: [ranked.map((entry) => entry.id)],
        documents: all
          ? [ranked.map((entry) => entry.item.document)]
          : include?.includes('documents')
            ? [ranked.map((entry) => entry.item.document)]
            : null,
        metadatas: all
          ? [ranked.map((entry) => entry.item.metadata)]
          : include?.includes('metadatas')
            ? [ranked.map((entry) => entry.item.metadata)]
            : null,
        distances: [ranked.map((entry) => entry.distance)],
      })
    }

    const offset = Number(body['offset'] ?? 0)
    const limit = Number(body['limit'] ?? selected.length)
    const page = selected.slice(offset, offset + limit)
    return recordResponse(
      collection,
      page.map(([id]) => id),
      body,
    )
  }

  return {
    fetchImpl,
    collections,
    calls,
    seed,
    lockDimension,
    createCollection,
    listNames: (): string[] => [...collections.values()].map((collection) => collection.name),
    collection: (name: string): FakeCollection | undefined => byName(name),
    countCalls: (pathSuffix: string): number =>
      calls.filter((call) => call.path.endsWith(pathSuffix)).length,
  }
}

function vectorFor(dimension: number, text = ''): number[] {
  const vector = new Array<number>(dimension).fill(0)
  let hash = 0
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  vector[hash % dimension] = 1
  return vector
}

function memoryMetadata(
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    data: content,
    user_id: 'agent',
    category: 'general',
    tags: '[]',
    hash: `hash-${id}`,
    created_at: NOW,
    updated_at: NOW,
    created_at_ms: Date.parse(NOW),
    updated_at_ms: Date.parse(NOW),
    status: 'active',
    ...overrides,
  }
}

function record(id: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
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
    ...overrides,
  }
}

function edgeMetadata(
  subject: string,
  predicate: string,
  object: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    owner: 'agent',
    subject_id: canonicalEntityId(subject),
    subject_name: subject,
    predicate,
    object_id: canonicalEntityId(object),
    object_name: object,
    valid_from: NOW,
    valid_from_ms: Date.parse(NOW),
    valid_to: '',
    valid_to_ms: 0,
    source_memory_id: 'source-memory',
    ...overrides,
  }
}

const stores: ChromaHttpMemoryStore[] = []
const engines: MemoryEngine[] = []
const dirs: string[] = []

afterEach(async () => {
  while (engines.length > 0) await engines.pop()?.close()
  while (stores.length > 0) await stores.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function openStore(
  chroma: ReturnType<typeof fakeChroma>,
  onWarning?: (warning: ChromaStoreWarning) => void,
): Promise<ChromaHttpMemoryStore> {
  const store = new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
    reembedRetryDelaysMs: [0, 0],
    ...(onWarning ? { onWarning } : {}),
  })
  stores.push(store)
  await store.init()
  return store
}

const descriptorFor = (
  model: string,
  dimension: number | null,
  kind = 'local',
): EmbedderDescriptor => ({
  kind,
  model,
  dimension,
  fingerprint: `${kind}:${model}`,
})

describe('embedder compatibility inspection', () => {
  it('detects a dimension change, a same-dimension model switch, and legacy records', async () => {
    const dimension = fakeChroma()
    dimension.seed(
      'memories',
      'old',
      'old memory',
      memoryMetadata('old', 'old memory'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    const dimensionStore = await openStore(dimension)
    const dimensionStatus = await dimensionStore.inspectEmbedderStatus({
      embedder: descriptorFor('model-b', DIM),
    })
    expect(dimensionStatus.supported).toBe(true)
    expect(dimensionStatus.collections[0]).toMatchObject({
      name: 'memories',
      recordCount: 1,
      dimension: LEGACY_DIM,
      status: 'dimension_mismatch',
    })
    expect(dimensionStatus.needsMigration).toBe(true)
    expect(dimensionStatus.canStart).toBe(true)

    const model = fakeChroma()
    // The fingerprint lives on the collection, where the store stamps it.
    model.createCollection('memories', {
      'coworker:embedder_kind': 'local',
      'coworker:embedder_model': 'model-a',
      'coworker:embedder_fingerprint': 'local:model-a',
      'coworker:embedder_dimension': DIM,
    })
    model.seed(
      'memories',
      'same-dim',
      'model memory',
      memoryMetadata('same-dim', 'model memory'),
      vectorFor(DIM, 'model memory'),
    )
    const modelStore = await openStore(model)
    const modelStatus = await modelStore.inspectEmbedderStatus({
      embedder: descriptorFor('model-b', DIM),
    })
    expect(modelStatus.collections[0]).toMatchObject({
      recordCount: 1,
      dimension: DIM,
      embedderModel: 'model-a',
      status: 'model_mismatch',
    })
    expect(modelStatus.needsMigration).toBe(true)

    const legacy = fakeChroma()
    legacy.seed(
      'memories',
      'legacy',
      'legacy memory',
      memoryMetadata('legacy', 'legacy memory'),
      vectorFor(DIM),
    )
    const legacyStore = await openStore(legacy)
    const legacyStatus = await legacyStore.inspectEmbedderStatus({
      embedder: descriptorFor('model-b', DIM),
    })
    expect(legacyStatus.collections[0]?.status).toBe('legacy_unverified')
    expect(legacyStatus.needsMigration).toBe(false)
    // Legacy records are not proven stale, but a manual re-embed is allowed.
    expect(legacyStatus.canStart).toBe(true)
  })

  it('reports lexical-only records as pending and a missing embedder as unavailable', async () => {
    const pending = fakeChroma()
    pending.seed(
      'memories_lexical',
      'staged',
      'staged memory',
      memoryMetadata('staged', 'staged memory'),
      vectorFor(128, 'staged memory'),
    )
    const pendingStore = await openStore(pending)
    const pendingStatus = await pendingStore.inspectEmbedderStatus({
      embedder: descriptorFor('model-b', DIM),
    })
    expect(pendingStatus.collections[0]).toMatchObject({
      recordCount: 0,
      stagedLexicalCount: 1,
      status: 'pending_lexical',
    })
    expect(pendingStatus.needsMigration).toBe(true)

    const unavailable = fakeChroma()
    unavailable.seed(
      'memories',
      'record',
      'memory',
      memoryMetadata('record', 'memory'),
      vectorFor(DIM),
    )
    const unavailableStore = await openStore(unavailable)
    const unavailableStatus = await unavailableStore.inspectEmbedderStatus({
      embedder: describeEmbedder(new NoopEmbedder()),
    })
    expect(unavailableStatus.collections[0]?.status).toBe('embedder_unavailable')
    expect(unavailableStatus.canStart).toBe(false)
  })

  it('discovers a missing dimension with a probe and reports unsupported stores', async () => {
    const chroma = fakeChroma()
    chroma.seed(
      'memories',
      'wide',
      'wide memory',
      memoryMetadata('wide', 'wide memory'),
      new Array(8).fill(0.1),
    )
    const store = await openStore(chroma)
    const probeEmbedder: Embedder = {
      name: 'probe',
      model: 'probe-model',
      dimension: null,
      async embed(): Promise<number[] | null> {
        return vectorFor(DIM, 'probe')
      },
      async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
        return texts.map(() => vectorFor(DIM, 'probe'))
      },
    }
    const engine = new MemoryEngine({ store, embedder: probeEmbedder })
    engines.push(engine)
    await engine.init()
    const status = await engine.inspectEmbedderStatus({ probe: true })
    expect(status.currentEmbedder.dimension).toBe(DIM)
    expect(status.collections[0]).toMatchObject({
      dimension: 8,
      status: 'dimension_mismatch',
    })

    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-reembed-'))
    dirs.push(dir)
    const fileStore = new FileMemoryStore(dir)
    const fileEngine = new MemoryEngine({ store: fileStore, embedder: new NoopEmbedder() })
    engines.push(fileEngine)
    await fileEngine.init()
    const unsupported = await fileEngine.inspectEmbedderStatus()
    expect(unsupported).toMatchObject({
      supported: false,
      needsMigration: false,
      canStart: false,
      collections: [],
      backups: [],
      stagingLeftovers: [],
      job: { state: 'idle', phase: 'idle' },
    })
    expect(await fileEngine.reembedOnline()).toMatchObject({
      state: 'failed',
      phase: 'failed',
    })
  })

  it('discovers the vector size of an OpenAI-compatible endpoint', async () => {
    const embedder = new OpenAICompatEmbedder({
      baseUrl: 'http://embed.test/v1',
      model: 'endpoint-model',
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3, 4, 5] }] }), {
          status: 200,
        }),
    })
    expect(embedder.dimension).toBeNull()
    expect(describeEmbedder(embedder)).toMatchObject({
      kind: 'openai_compat',
      model: 'endpoint-model',
      dimension: null,
      fingerprint: 'openai_compat:endpoint-model',
    })
    await embedder.embed('hello')
    expect(embedder.dimension).toBe(5)
    expect(DEFAULT_LOCAL_EMBED_MODEL).toContain('sentence-transformers')
  })
})

describe('runtime write staging during a dimension mismatch', () => {
  it('stages upserts in memories_lexical, keeps them readable, and warns once', async () => {
    const chroma = fakeChroma()
    chroma.seed(
      'memories',
      'legacy',
      'legacy memory',
      memoryMetadata('legacy', 'legacy memory'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    const warnings: ChromaStoreWarning[] = []
    const store = await openStore(chroma, (warning) => warnings.push(warning))

    await store.upsert(record('new-1', 'a new memory'), vectorFor(DIM, 'a new memory'))
    await store.upsert(record('new-2', 'another memory'), vectorFor(DIM, 'another memory'))

    const memories = chroma.collection('memories')!
    const lexical = chroma.collection('memories_lexical')!
    expect(memories.dimension).toBe(LEGACY_DIM)
    expect(memories.items.size).toBe(1)
    expect(lexical.items.get('new-1')?.embedding).toHaveLength(128)
    expect(lexical.items.get('new-2')?.embedding).toHaveLength(128)
    expect(warnings.map((warning) => warning.code)).toEqual(['embedding_dimension_mismatch'])
    expect(warnings[0]!.detail).toContain('768')

    // Reads must never crash on the dimension mismatch.
    expect(await store.get('new-1')).toMatchObject({ id: 'new-1', content: 'a new memory' })
    const hits = await store.search({
      query: 'a new memory',
      user_id: 'agent',
      top_k: 5,
      queryVector: vectorFor(DIM, 'a new memory'),
    })
    expect(hits.map((hit) => hit.id)).toContain('new-1')
    expect((await store.list('agent')).map((hit) => hit.id).sort()).toEqual([
      'legacy',
      'new-1',
      'new-2',
    ])
  })
})

describe('online blue-green re-embedding', () => {
  it('re-embeds memories and graph edges while concurrent writes are staged and reconciled', async () => {
    const chroma = fakeChroma()
    // Dimensions locked by the previous embedder.
    chroma.seed(
      'memories',
      'm1',
      'old m1',
      memoryMetadata('m1', 'old m1'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'memories',
      'm2',
      'old m2',
      memoryMetadata('m2', 'old m2'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'memories',
      'm3',
      'old m3',
      memoryMetadata('m3', 'old m3'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'memories',
      'm5',
      'm5',
      memoryMetadata('m5', 'm5'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'memories',
      'm6',
      'm6',
      memoryMetadata('m6', 'm6', { status: 'archived' }),
      new Array(LEGACY_DIM).fill(0.01),
    )
    // A newer lexical copy and a record that only ever existed lexically.
    chroma.seed(
      'memories_lexical',
      'm3',
      'new m3',
      memoryMetadata('m3', 'new m3', {
        updated_at: LATER,
        updated_at_ms: Date.parse(LATER),
      }),
      vectorFor(128, 'new m3'),
    )
    chroma.seed('memories_lexical', 'm7', 'm7', memoryMetadata('m7', 'm7'), vectorFor(128, 'm7'))
    chroma.seed(
      'graph_edges',
      'g1',
      '小王 跟进 支付重构项目',
      edgeMetadata('小王', '跟进', '支付重构项目', { source_memory_id: 'm1' }),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'graph_edges',
      'g2',
      '支付重构项目 依赖 Redis 集群',
      edgeMetadata('支付重构项目', '依赖', 'Redis 集群', { source_memory_id: 'm2' }),
      new Array(LEGACY_DIM).fill(0.01),
    )
    chroma.seed(
      'graph_edges_lexical',
      'g3',
      'Redis 集群 运行于 生产环境',
      edgeMetadata('Redis 集群', '运行于', '生产环境', { source_memory_id: 'm7' }),
      vectorFor(128, 'Redis 集群 运行于 生产环境'),
    )

    const warnings: ChromaStoreWarning[] = []
    const store = await openStore(chroma, (warning) => warnings.push(warning))
    const embeddedTexts: string[][] = []
    let concurrentWritesRan = false

    const embedBatch = async (texts: string[]): Promise<Array<number[] | null>> => {
      embeddedTexts.push([...texts])
      if (!concurrentWritesRan) {
        concurrentWritesRan = true
        // Everything below arrives while the copy is in flight.
        await store.upsert(
          record('m4', 'concurrent write', { created_at: LATER, updated_at: LATER }),
          vectorFor(DIM, 'concurrent write'),
        )
        await store.upsert(record('m1', 'new m1', { updated_at: LATER }), vectorFor(DIM, 'new m1'))
        await store.delete('m2', { hard: true })
        await store.delete('m5')
        await store.restore('m6')
        await store.applyRelations(
          'agent',
          [
            { subject: '小王', predicate: '跟进', object: '新的项目', op: 'add' },
            { subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' },
          ],
          {
            sourceMemoryId: 'm4',
            now: LATER,
            embed: async (relationTexts) => relationTexts.map((text) => vectorFor(DIM, text)),
          },
        )
      }
      return texts.map((text) => vectorFor(DIM, text))
    }
    const embedder: Embedder = {
      name: 'local',
      model: 'model-b',
      dimension: DIM,
      embed: async (text) => (await embedBatch([text]))[0] ?? null,
      embedBatch,
    }
    const engine = new MemoryEngine({ store, embedder })
    engines.push(engine)
    await engine.init()

    const progress = await engine.reembedOnline()
    expect(concurrentWritesRan).toBe(true)
    expect(progress).toMatchObject({
      state: 'completed',
      phase: 'completed',
      error: null,
      memoriesTotal: 6,
      graphTotal: 4,
    })
    expect(progress.runId).not.toBeNull()
    expect(progress.backupsCreated).toHaveLength(2)
    expect(progress.deltaReconciled).toBeGreaterThan(0)

    // The new collections hold the merged, deduplicated, reconciled records.
    const memories = chroma.collection('memories')!
    expect(memories.dimension).toBe(DIM)
    expect([...memories.items.keys()].sort()).toEqual(['m1', 'm3', 'm4', 'm5', 'm6', 'm7'])
    expect(memories.items.get('m1')?.document).toBe('new m1')
    expect(memories.items.get('m3')?.document).toBe('new m3')
    expect(memories.items.get('m5')?.metadata['status']).toBe('archived')
    expect(memories.items.get('m6')?.metadata['status']).toBe('active')
    expect(memories.metadata['coworker:embedder_fingerprint']).toBe('local:model-b')
    expect(memories.metadata['coworker:embedder_model']).toBe('model-b')
    expect(memories.metadata['coworker:embedder_dimension']).toBe(DIM)

    const graph = chroma.collection('graph_edges')!
    expect(graph.dimension).toBe(DIM)
    expect(graph.metadata['coworker:embedder_fingerprint']).toBe('local:model-b')
    expect(graph.items.get('g1')?.metadata['valid_to']).toBe(LATER)
    // The relation added during the migration got a fresh edge id.
    const concurrentEdge = [...graph.items.entries()].find(
      ([, item]) => item.metadata['object_name'] === '新的项目',
    )
    expect(concurrentEdge).toBeDefined()
    expect([...graph.items.keys()].sort()).toEqual(['g1', 'g2', 'g3', concurrentEdge![0]].sort())

    // Migrated records left the lexical siblings.
    expect(chroma.collection('memories_lexical')?.items.size).toBe(0)
    expect(chroma.collection('graph_edges_lexical')?.items.size).toBe(0)

    // Native vector search and graph queries work with the new embedder.
    expect(await store.get('m2')).toBeNull()
    expect(await store.get('m5')).toMatchObject({ status: 'archived' })
    expect(await store.get('m6')).toMatchObject({ status: 'active' })
    const hits = await store.search({
      query: 'new m1',
      user_id: 'agent',
      top_k: 10,
      queryVector: vectorFor(DIM, 'new m1'),
    })
    expect(hits.map((hit) => hit.id)).toContain('m1')
    expect(hits.map((hit) => hit.id)).not.toContain('m2')
    const graphResult = await engine.queryGraph({
      query: '小王 支付重构项目 Redis 集群 新的项目 生产环境',
      maxHops: 2,
      maxEdges: 10,
    })
    expect(graphResult.edges.map((edge) => edge.id).sort()).toEqual(
      expect.arrayContaining(['g2', 'g3', concurrentEdge![0]]),
    )
    expect(graphResult.edges.some((edge) => edge.id === 'g1')).toBe(false)
    expect(embeddedTexts.every((texts) => texts.length <= 32)).toBe(true)
    expect(embeddedTexts.length).toBeGreaterThan(0)

    // Backups are retained with the original collections until the user asks.
    const status = await engine.inspectEmbedderStatus()
    expect(status.needsMigration).toBe(false)
    expect(status.collections[0]).toMatchObject({ status: 'compatible', dimension: DIM })
    expect(status.collections[1]).toMatchObject({ status: 'compatible', dimension: DIM })
    expect(status.backups.map((backup) => backup.name).sort()).toEqual(
      progress.backupsCreated.slice().sort(),
    )
    expect(status.backups.every((backup) => backup.recordCount > 0)).toBe(true)
    expect(status.stagingLeftovers).toEqual([])
    const memoryBackup = chroma.collection(progress.backupsCreated[0]!)!
    expect(memoryBackup.items.has('m1')).toBe(true)
    expect(memoryBackup.dimension).toBe(LEGACY_DIM)

    // Explicit user-confirmed cleanup removes the backups and nothing else.
    const live = await store.cleanupReembedBackups({
      names: ['memories', 'memories_lexical', 'graph_edges', 'graph_edges_lexical'],
    })
    expect(live.deleted).toEqual([])
    expect(live.failed).toHaveLength(4)
    expect(chroma.listNames()).toContain('memories')
    expect(chroma.listNames()).toContain('graph_edges')

    const cleanup = await store.cleanupReembedBackups()
    expect(cleanup.failed).toEqual([])
    expect(cleanup.deleted.sort()).toEqual(progress.backupsCreated.slice().sort())
    expect(chroma.listNames()).not.toContain(progress.backupsCreated[0])
    expect(chroma.listNames()).not.toContain(progress.backupsCreated[1])
    expect(store.getReembedProgress()).toMatchObject({ state: 'completed' })
  })

  it('removes an empty old collection instead of keeping a zero-record backup', async () => {
    const chroma = fakeChroma()
    chroma.lockDimension('memories', LEGACY_DIM)
    chroma.lockDimension('graph_edges', LEGACY_DIM)
    const store = await openStore(chroma)
    const engine = new MemoryEngine({
      store,
      embedder: {
        name: 'local',
        model: 'model-b',
        dimension: DIM,
        embed: async () => vectorFor(DIM, 'probe'),
        embedBatch: async (texts) => texts.map((text) => vectorFor(DIM, text)),
      },
    })
    engines.push(engine)
    await engine.init()

    const progress = await engine.reembedOnline()
    expect(progress.state).toBe('completed')
    expect(progress.backupsCreated).toEqual([])
    // The empty collection is recreated without the old vector size, so the
    // next write is not locked to the previous embedder's dimension.
    expect(chroma.collection('memories')?.dimension).not.toBe(LEGACY_DIM)
    expect(chroma.collection('graph_edges')?.dimension).not.toBe(LEGACY_DIM)
    const status = await engine.inspectEmbedderStatus()
    expect(status.needsMigration).toBe(false)
    expect(status.collections[0]).toMatchObject({ dimension: DIM, status: 'compatible' })
    expect(status.collections[1]).toMatchObject({ dimension: DIM, status: 'compatible' })
    expect(chroma.listNames().some((name) => name.includes('__backup_'))).toBe(false)
  })

  it('leaves the originals untouched and cleans staging when embedding fails', async () => {
    const chroma = fakeChroma()
    chroma.seed(
      'memories',
      'm1',
      'm1',
      memoryMetadata('m1', 'm1'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    const store = await openStore(chroma)
    const engine = new MemoryEngine({
      store,
      embedder: {
        name: 'local',
        model: 'model-b',
        dimension: DIM,
        embed: async () => {
          throw new Error('embedding endpoint is down')
        },
        embedBatch: async () => {
          throw new Error('embedding endpoint is down')
        },
      },
    })
    engines.push(engine)
    await engine.init()

    const progress = await engine.reembedOnline()
    expect(progress).toMatchObject({ state: 'failed', phase: 'failed' })
    expect(progress.error).toContain('embedding endpoint is down')
    expect(chroma.collection('memories')?.dimension).toBe(LEGACY_DIM)
    expect(chroma.collection('memories')?.items.has('m1')).toBe(true)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)
    expect(chroma.listNames().some((name) => name.includes('__backup_'))).toBe(false)
  })

  it('cancels safely on an AbortSignal and removes the staging collections', async () => {
    const chroma = fakeChroma()
    chroma.seed(
      'memories',
      'm1',
      'm1',
      memoryMetadata('m1', 'm1'),
      new Array(LEGACY_DIM).fill(0.01),
    )
    const store = await openStore(chroma)
    const controller = new AbortController()
    const engine = new MemoryEngine({
      store,
      embedder: {
        name: 'local',
        model: 'model-b',
        dimension: DIM,
        embed: async () => {
          controller.abort()
          throw new Error('stopped')
        },
        embedBatch: async () => {
          controller.abort()
          throw new Error('stopped')
        },
      },
    })
    engines.push(engine)
    await engine.init()

    const progress = await engine.reembedOnline({ signal: controller.signal })
    expect(progress).toMatchObject({ state: 'cancelled', phase: 'cancelled' })
    expect(chroma.collection('memories')?.dimension).toBe(LEGACY_DIM)
    expect(chroma.collection('memories')?.items.has('m1')).toBe(true)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)
  })

  it('deletes leftover staging collections only when explicitly asked', async () => {
    const chroma = fakeChroma()
    chroma.createCollection('memories__reembed_orphan')
    chroma.createCollection('graph_edges__reembed_orphan')
    const store = await openStore(chroma)

    const refused = await store.cleanupReembedBackups()
    expect(refused).toEqual({ deleted: [], failed: [] })
    expect(chroma.listNames()).toContain('memories__reembed_orphan')

    const cleaned = await store.cleanupReembedBackups({ includeStagingLeftovers: true })
    expect(cleaned.failed).toEqual([])
    expect(cleaned.deleted.sort()).toEqual([
      'graph_edges__reembed_orphan',
      'memories__reembed_orphan',
    ])
    expect(chroma.listNames()).not.toContain('memories__reembed_orphan')
  })
})
