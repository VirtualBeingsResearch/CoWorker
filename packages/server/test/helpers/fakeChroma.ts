import type { DistanceSpace } from '@coworker/memory'

export const NOW = '2026-01-02T03:04:05.000Z'
export const LATER = '2026-02-03T04:05:06.000Z'
export const DIM = 4
export const LEGACY_DIM = 768

type Where = Record<string, unknown>

export interface FakeItem {
  document: string
  metadata: Record<string, unknown>
  embedding: number[]
}

export interface FakeCollection {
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
 * A mutable Chroma v2 fake with the collection lifecycle the real store uses:
 * listing, get-or-create, renames with metadata, deletes by collection name,
 * per-collection dimensions, and every record operation. Re-embedding tests
 * need the same server surface as `packages/memory/test/chromaReembed.test.ts`.
 */
export function fakeChroma() {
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

export type FakeChroma = ReturnType<typeof fakeChroma>

export function vectorFor(dimension: number, text = ''): number[] {
  const vector = new Array<number>(dimension).fill(0)
  let hash = 0
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  vector[hash % dimension] = 1
  return vector
}

export function memoryMetadata(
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

export function edgeMetadata(
  subject: string,
  predicate: string,
  object: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    owner: 'agent',
    subject_id: subject,
    subject_name: subject,
    predicate,
    object_id: object,
    object_name: object,
    valid_from: NOW,
    valid_from_ms: Date.parse(NOW),
    valid_to: '',
    valid_to_ms: 0,
    source_memory_id: 'source-memory',
    ...overrides,
  }
}
