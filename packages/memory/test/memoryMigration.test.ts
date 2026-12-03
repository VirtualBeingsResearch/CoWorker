import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  SHARED_MEMORY_OWNER,
  archiveChromaDataDirectory,
  canonicalEntityId,
  cleanupChromaDirectoryBackups,
  cleanupFileMemoryBackups,
  listChromaDirectoryBackups,
  listFileMemoryBackups,
  type DistanceSpace,
  type Embedder,
  type GraphEdge,
  type MemoryStore,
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
          collection.metadata = {
            ...collection.metadata,
            ...(body['new_metadata'] as Record<string, unknown>),
          }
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

function seedMemory(
  chroma: ReturnType<typeof fakeChroma>,
  collection: string,
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
  dimension = LEGACY_DIM,
  vector?: number[],
): void {
  chroma.seed(
    collection,
    id,
    content,
    memoryMetadata(id, content, overrides),
    vector ?? new Array<number>(dimension).fill(0.01),
  )
}

function seedEdge(
  chroma: ReturnType<typeof fakeChroma>,
  collection: string,
  id: string,
  subject: string,
  predicate: string,
  object: string,
  overrides: Record<string, unknown> = {},
  dimension = LEGACY_DIM,
  vector?: number[],
): void {
  const document = `${subject} ${predicate} ${object}`
  chroma.seed(
    collection,
    id,
    document,
    edgeMetadata(subject, predicate, object, overrides),
    vector ?? new Array<number>(dimension).fill(0.01),
  )
}

function fixedEmbedder(name: string, model: string, dimension: number): Embedder {
  return {
    name,
    model,
    dimension,
    async embed(text: string): Promise<number[] | null> {
      return vectorFor(dimension, text)
    },
    async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
      return texts.map((text) => vectorFor(dimension, text))
    },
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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function openStore(chroma: ReturnType<typeof fakeChroma>): Promise<ChromaHttpMemoryStore> {
  const store = new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
  })
  stores.push(store)
  await store.init()
  return store
}

/** Replaces the staging session's first write with one concurrent mutation burst. */
function hookFirstStagingWrite(store: MemoryStore, burst: () => Promise<void>): void {
  const original = store.beginMigrationStaging?.bind(store)
  if (!original) throw new Error('test store has no migration staging')
  store.beginMigrationStaging = async (options) => {
    const session = await original(options)
    let fired = false
    const writeMemories = session.writeMemories.bind(session)
    session.writeMemories = async (batch, signal) => {
      if (!fired) {
        fired = true
        await burst()
      }
      return writeMemories(batch, signal)
    }
    return session
  }
}

function markdownFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  const out: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }) as Dirent[]) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.md')) out.push(full)
    }
  }
  walk(directory)
  return out
}

function directoryNames(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

describe('chroma data-directory backups', () => {
  it('archives sqlite and segment directories without touching neighbours', () => {
    const root = tempDir('coworker-chroma-dir-')
    const segment = '123e4567-e89b-12d3-a456-426614174000'
    mkdirSync(path.join(root, segment), { recursive: true })
    writeFileSync(path.join(root, segment, 'data.bin'), 'segment')
    writeFileSync(path.join(root, 'chroma.sqlite3'), 'sqlite')
    writeFileSync(path.join(root, 'chroma.sqlite3-wal'), 'wal')
    writeFileSync(path.join(root, 'chroma.sqlite3-shm'), 'shm')
    writeFileSync(path.join(root, 'persons.json'), '{"people":[]}')
    writeFileSync(path.join(root, 'alarms.json'), '{"alarms":[]}')
    mkdirSync(path.join(root, 'long_term', 'main'), { recursive: true })
    writeFileSync(path.join(root, 'long_term', 'main', 'm.md'), '# memory')
    mkdirSync(path.join(root, 'entities', 'main'), { recursive: true })
    writeFileSync(path.join(root, 'entities', 'main', 'e.md'), '# entity')

    const backup = archiveChromaDataDirectory(root, 'run-1', {
      recordCount: 3,
      graphEdgeCount: 2,
      dimension: DIM,
      embedderModel: 'model-b',
    })
    expect(backup).toMatchObject({
      kind: 'chroma_directory',
      source: 'chroma',
      recordCount: 3,
      dimension: DIM,
      embedderModel: 'model-b',
      name: 'chroma__backup_run-1',
    })
    const archive = path.join(root, 'chroma__backup_run-1')
    expect(existsSync(path.join(archive, 'chroma.sqlite3'))).toBe(true)
    expect(existsSync(path.join(archive, 'chroma.sqlite3-wal'))).toBe(true)
    expect(existsSync(path.join(archive, segment))).toBe(true)
    expect(existsSync(path.join(root, 'chroma.sqlite3'))).toBe(false)
    expect(existsSync(path.join(root, segment))).toBe(false)
    expect(readFileSync(path.join(root, 'persons.json'), 'utf8')).toContain('people')
    expect(readFileSync(path.join(root, 'alarms.json'), 'utf8')).toContain('alarms')
    expect(existsSync(path.join(root, 'long_term', 'main', 'm.md'))).toBe(true)
    expect(existsSync(path.join(root, 'entities', 'main', 'e.md'))).toBe(true)
    expect(JSON.parse(readFileSync(path.join(archive, 'backup_meta.json'), 'utf8'))).toMatchObject({
      runId: 'run-1',
      recordCount: 3,
      graphEdgeCount: 2,
      dimension: DIM,
      embedderModel: 'model-b',
    })

    expect(listChromaDirectoryBackups(root)).toEqual([
      expect.objectContaining({
        id: 'chroma_directory:chroma__backup_run-1',
        name: 'chroma__backup_run-1',
        recordCount: 3,
      }),
    ])

    const refused = cleanupChromaDirectoryBackups(root, ['chroma.sqlite3'])
    expect(refused.deleted).toEqual([])
    expect(refused.failed).toHaveLength(1)
    expect(existsSync(archive)).toBe(true)
    expect(cleanupChromaDirectoryBackups(root, ['chroma__backup_run-1'])).toEqual({
      deleted: ['chroma__backup_run-1'],
      failed: [],
    })
    expect(existsSync(archive)).toBe(false)
  })

  it('lists and cleans file-directory backups with strict prefixes', () => {
    const root = tempDir('coworker-file-backup-')
    mkdirSync(path.join(root, 'long_term__backup_run-1'), { recursive: true })
    writeFileSync(
      path.join(root, 'long_term__backup_run-1', '.backup_meta.json'),
      JSON.stringify({ recordCount: 7, createdAt: NOW }),
    )
    mkdirSync(path.join(root, 'entities__backup_run-1'), { recursive: true })
    mkdirSync(path.join(root, 'long_term', 'main'), { recursive: true })
    writeFileSync(path.join(root, 'long_term', 'main', 'live.md'), '# live')
    mkdirSync(path.join(root, 'long_term__migrate_run-2'), { recursive: true })

    const listed = listFileMemoryBackups(root)
    expect(listed.backups).toHaveLength(2)
    expect(listed.backups[0]).toMatchObject({
      kind: 'file_directory',
      name: 'entities__backup_run-1',
      source: 'entities',
    })
    expect(listed.backups[1]).toMatchObject({
      name: 'long_term__backup_run-1',
      source: 'long_term',
      recordCount: 7,
      createdAt: NOW,
    })
    expect(listed.stagingLeftovers).toEqual(['long_term__migrate_run-2'])

    const refused = cleanupFileMemoryBackups(root, { names: ['long_term', 'entities'] })
    expect(refused.deleted).toEqual([])
    expect(refused.failed).toHaveLength(2)
    expect(existsSync(path.join(root, 'long_term', 'main', 'live.md'))).toBe(true)

    const cleaned = cleanupFileMemoryBackups(root, {
      names: ['long_term__backup_run-1', 'entities__backup_run-1'],
    })
    expect(cleaned.failed).toEqual([])
    expect(cleaned.deleted.sort()).toEqual(['entities__backup_run-1', 'long_term__backup_run-1'])
    expect(existsSync(path.join(root, 'long_term__backup_run-1'))).toBe(false)
    // Staging leftovers survive unless explicitly included.
    expect(listFileMemoryBackups(root).stagingLeftovers).toEqual(['long_term__migrate_run-2'])
    expect(
      cleanupFileMemoryBackups(root, {
        includeStagingLeftovers: true,
        names: ['long_term__migrate_run-2'],
      }).deleted,
    ).toEqual(['long_term__migrate_run-2'])
    expect(existsSync(path.join(root, 'long_term__migrate_run-2'))).toBe(false)
  })
})

describe('mem0 -> mem0 online re-embed', () => {
  it('re-embeds memories and relations while concurrent writes are reconciled', async () => {
    const chroma = fakeChroma()
    seedMemory(chroma, 'memories', 'm1', 'old m1')
    seedMemory(chroma, 'memories', 'm2', 'old m2')
    seedMemory(chroma, 'memories', 'm3', 'old m3')
    seedMemory(chroma, 'memories', 'm5', 'm5')
    seedMemory(chroma, 'memories', 'm6', 'm6', { status: 'archived' })
    seedMemory(
      chroma,
      'memories_lexical',
      'm3',
      'new m3',
      { updated_at: LATER, updated_at_ms: Date.parse(LATER) },
      128,
      vectorFor(128, 'new m3'),
    )
    seedMemory(chroma, 'memories_lexical', 'm7', 'm7', {}, 128, vectorFor(128, 'm7'))
    seedEdge(chroma, 'graph_edges', 'g1', '小王', '跟进', '支付重构项目', {
      source_memory_id: 'm1',
    })
    seedEdge(chroma, 'graph_edges', 'g2', '支付重构项目', '依赖', 'Redis 集群', {
      source_memory_id: 'm2',
    })
    seedEdge(
      chroma,
      'graph_edges_lexical',
      'g3',
      'Redis 集群',
      '运行于',
      '生产环境',
      { source_memory_id: 'm7' },
      128,
      vectorFor(128, 'Redis 集群 运行于 生产环境'),
    )

    const store = await openStore(chroma)
    const oldEmbedder = fixedEmbedder('local', 'model-a', LEGACY_DIM)
    const engine = new MemoryEngine({ store, embedder: oldEmbedder })
    engines.push(engine)
    await engine.init()

    let concurrentWriteId = ''
    let concurrentRan = false
    const targetEmbedder: Embedder = {
      name: 'local',
      model: 'model-b',
      // The probe discovers the size; the engine must remember it afterwards.
      dimension: null,
      async embed(text: string): Promise<number[] | null> {
        return (await this.embedBatch([text]))[0] ?? null
      },
      async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
        const isProbe = texts.length === 1 && texts[0] === 'coworker embedder probe'
        if (!concurrentRan && !isProbe) {
          concurrentRan = true
          const written = await engine.write('concurrent memory', { userId: 'agent' })
          concurrentWriteId = written.ids[0]!
          await engine.update('m1', 'new m1')
          await engine.delete('m2', { hard: true })
          await engine.delete('m5')
          await engine.restore('m6')
          await engine.applyRelations(
            [
              { subject: '小王', predicate: '跟进', object: '新的项目', op: 'add' },
              { subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' },
            ],
            { sourceMemoryId: concurrentWriteId },
          )
        }
        return texts.map((text) => vectorFor(DIM, text))
      },
    }

    const progress = await engine.migrateOnline({ targetEmbedder })
    expect(concurrentRan).toBe(true)
    expect(progress).toMatchObject({
      state: 'completed',
      phase: 'completed',
      mode: 'reembed',
      sourceBackend: 'chroma',
      targetBackend: 'chroma',
      hotSwapped: true,
      error: null,
    })
    expect(progress.runId).not.toBeNull()
    expect(progress.targetEmbedder).toMatchObject({ model: 'model-b', dimension: DIM })
    expect(progress.backupsCreated).toHaveLength(2)
    expect(progress.backupsCreated.every((backup) => backup.kind === 'chroma_collection')).toBe(
      true,
    )
    expect(progress.deltaReconciled).toBeGreaterThan(0)
    expect(engine.storeName).toBe('chroma')
    expect(engine.getEmbedderDescriptor()).toMatchObject({ model: 'model-b', dimension: DIM })

    const memories = chroma.collection('memories')!
    expect(memories.dimension).toBe(DIM)
    expect([...memories.items.keys()].sort()).toEqual(
      ['m1', 'm3', 'm5', 'm6', 'm7', concurrentWriteId].sort(),
    )
    expect(memories.items.get('m1')?.document).toBe('new m1')
    expect(memories.items.get('m3')?.document).toBe('new m3')
    expect(memories.items.get('m5')?.metadata['status']).toBe('archived')
    expect(memories.items.get('m6')?.metadata['status']).toBe('active')
    expect(memories.items.get(concurrentWriteId)?.document).toBe('concurrent memory')
    expect(memories.metadata['coworker:embedder_fingerprint']).toBe('local:model-b')
    expect(memories.metadata['coworker:embedder_model']).toBe('model-b')
    expect(memories.metadata['coworker:embedder_dimension']).toBe(DIM)

    const graph = chroma.collection('graph_edges')!
    expect(graph.dimension).toBe(DIM)
    expect(graph.metadata['coworker:embedder_fingerprint']).toBe('local:model-b')
    expect(graph.items.get('g1')?.metadata['valid_to']).toBeTruthy()
    expect(graph.items.get('g1')?.metadata['valid_to_ms']).toBeGreaterThan(0)
    const concurrentEdge = [...graph.items.entries()].find(
      ([, item]) => item.metadata['object_name'] === '新的项目',
    )
    expect(concurrentEdge).toBeDefined()
    expect(concurrentEdge![1].metadata['source_memory_id']).toBe(concurrentWriteId)
    expect([...graph.items.keys()].sort()).toEqual(['g1', 'g2', 'g3', concurrentEdge![0]].sort())

    expect(chroma.collection('memories_lexical')?.items.size).toBe(0)
    expect(chroma.collection('graph_edges_lexical')?.items.size).toBe(0)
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

    // Backups stay until an explicit, user-confirmed cleanup.
    const status = await engine.inspectMigrationStatus()
    expect(status.storeName).toBe('chroma')
    expect(status.needsReembed).toBe(false)
    expect(status.collections[0]).toMatchObject({ status: 'compatible', dimension: DIM })
    expect(status.collections[1]).toMatchObject({ status: 'compatible', dimension: DIM })
    expect(status.backups.map((backup) => backup.name).sort()).toEqual(
      progress.backupsCreated.map((backup) => backup.name).sort(),
    )
    expect(status.stagingLeftovers).toEqual([])
    expect(status.job.state).toBe('completed')
    const memoryBackup = chroma.collection(progress.backupsCreated[0]!.name)!
    expect(memoryBackup.items.has('m1')).toBe(true)
    expect(memoryBackup.dimension).toBe(LEGACY_DIM)

    const live = await engine.cleanupBackups({
      names: ['memories', 'memories_lexical', 'graph_edges', 'graph_edges_lexical'],
    })
    expect(live.deleted).toEqual([])
    expect(live.failed).toHaveLength(4)
    expect(chroma.listNames()).toContain('memories')
    expect(chroma.listNames()).toContain('graph_edges')

    // Backup ids are accepted for selective cleanup, exactly like names.
    const firstBackup = progress.backupsCreated[0]!
    const selective = await engine.cleanupBackups({ names: [firstBackup.id] })
    expect(selective).toEqual({ deleted: [firstBackup.id], failed: [] })
    expect(chroma.listNames()).not.toContain(firstBackup.name)

    const cleanup = await engine.cleanupBackups()
    expect(cleanup.failed).toEqual([])
    expect(cleanup.deleted).toEqual([progress.backupsCreated[1]!.name])
    expect(chroma.listNames()).not.toContain(progress.backupsCreated[1]!.name)
  })

  it('removes an empty old collection instead of keeping a zero-record backup', async () => {
    const chroma = fakeChroma()
    chroma.lockDimension('memories', LEGACY_DIM)
    chroma.lockDimension('graph_edges', LEGACY_DIM)
    const store = await openStore(chroma)
    const engine = new MemoryEngine({ store, embedder: fixedEmbedder('local', 'model-a', DIM) })
    engines.push(engine)
    await engine.init()

    const progress = await engine.migrateOnline({
      targetEmbedder: fixedEmbedder('local', 'model-b', DIM),
    })
    expect(progress.state).toBe('completed')
    expect(progress.backupsCreated).toEqual([])
    expect(chroma.collection('memories')?.dimension).not.toBe(LEGACY_DIM)
    expect(chroma.collection('graph_edges')?.dimension).not.toBe(LEGACY_DIM)
    const status = await engine.inspectMigrationStatus()
    expect(status.needsReembed).toBe(false)
    expect(status.collections[0]).toMatchObject({ dimension: DIM, status: 'compatible' })
    expect(status.collections[1]).toMatchObject({ dimension: DIM, status: 'compatible' })
    expect(chroma.listNames().some((name) => name.includes('__backup_'))).toBe(false)
  })

  it('leaves the originals untouched and cleans staging when embedding fails', async () => {
    const chroma = fakeChroma()
    seedMemory(chroma, 'memories', 'm1', 'm1')
    const store = await openStore(chroma)
    const engine = new MemoryEngine({
      store,
      embedder: fixedEmbedder('local', 'model-a', DIM),
      migrationRetryDelaysMs: [0, 0],
    })
    engines.push(engine)
    await engine.init()

    const failing: Embedder = {
      name: 'local',
      model: 'model-b',
      dimension: DIM,
      async embed(): Promise<number[] | null> {
        throw new Error('embedding endpoint is down')
      },
      async embedBatch(): Promise<Array<number[] | null>> {
        throw new Error('embedding endpoint is down')
      },
    }
    const progress = await engine.migrateOnline({ targetEmbedder: failing })
    expect(progress).toMatchObject({ state: 'failed', phase: 'failed', hotSwapped: false })
    expect(progress.error).toContain('embedding endpoint is down')
    expect(chroma.collection('memories')?.dimension).toBe(LEGACY_DIM)
    expect(chroma.collection('memories')?.items.has('m1')).toBe(true)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)
    expect(chroma.listNames().some((name) => name.includes('__backup_'))).toBe(false)
    expect(engine.storeName).toBe('chroma')
  })

  it('cancels safely on an AbortSignal and removes staging collections', async () => {
    const chroma = fakeChroma()
    seedMemory(chroma, 'memories', 'm1', 'm1')
    const store = await openStore(chroma)
    const controller = new AbortController()
    const engine = new MemoryEngine({ store, embedder: fixedEmbedder('local', 'model-a', DIM) })
    engines.push(engine)
    await engine.init()

    const cancelling: Embedder = {
      name: 'local',
      model: 'model-b',
      dimension: DIM,
      async embed(): Promise<number[] | null> {
        controller.abort()
        throw new Error('stopped')
      },
      async embedBatch(): Promise<Array<number[] | null>> {
        controller.abort()
        throw new Error('stopped')
      },
    }
    const progress = await engine.migrateOnline({
      targetEmbedder: cancelling,
      signal: controller.signal,
    })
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
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    engines.push(engine)
    await engine.init()

    const refused = await engine.cleanupBackups()
    expect(refused).toEqual({ deleted: [], failed: [] })
    expect(chroma.listNames()).toContain('memories__reembed_orphan')

    const cleaned = await engine.cleanupBackups({ includeStagingLeftovers: true })
    expect(cleaned.failed).toEqual([])
    expect(cleaned.deleted.sort()).toEqual([
      'graph_edges__reembed_orphan',
      'memories__reembed_orphan',
    ])
    expect(chroma.listNames()).not.toContain('memories__reembed_orphan')
  })
})

describe('file -> mem0 online migration', () => {
  it('hot-swaps Markdown memories and entity cards into Chroma and reconciles concurrent writes', async () => {
    const root = tempDir('coworker-file-to-mem0-')
    const memoryDir = path.join(root, 'long_term')
    const fileStore = new FileMemoryStore(memoryDir)
    const fileEngine = new MemoryEngine({ store: fileStore, embedder: new NoopEmbedder() })
    engines.push(fileEngine)
    await fileEngine.init()

    const agentWrite = await fileEngine.write('agent active memory', {
      userId: 'agent',
      category: 'facts',
      tags: ['agent'],
    })
    const agentId = agentWrite.ids[0]!
    const sharedWrite = await fileEngine.write('shared active memory', {
      userId: SHARED_MEMORY_OWNER,
      tags: ['shared'],
    })
    const sharedId = sharedWrite.ids[0]!
    const spriteWrite = await fileEngine.write('sprite scout memory', {
      userId: 'sprite:scout',
      tags: ['scout'],
    })
    const spriteId = spriteWrite.ids[0]!
    const archivedWrite = await fileEngine.write('archived memory', { userId: 'agent' })
    const archivedId = archivedWrite.ids[0]!
    await fileEngine.delete(archivedId)
    const oldWrite = await fileEngine.write('superseded memory', { userId: 'agent' })
    const oldId = oldWrite.ids[0]!
    const replacementWrite = await fileEngine.write('replacement memory', {
      userId: 'agent',
      supersedes: [oldId],
    })
    const replacementId = replacementWrite.ids[0]!

    await fileStore.applyRelations(
      'agent',
      [{ subject: 'Alice', predicate: 'reports_to', object: 'Bob', op: 'add' }],
      { sourceMemoryId: agentId, now: NOW },
    )
    await fileStore.applyRelations(
      'agent',
      [{ subject: 'Alice', predicate: 'reports_to', object: 'Bob', op: 'invalidate' }],
      { now: LATER },
    )
    await fileStore.applyRelations(
      'shared',
      [{ subject: 'Carol', predicate: 'owns', object: 'Project X', op: 'add' }],
      { sourceMemoryId: sharedId, now: NOW },
    )
    await fileStore.applyRelations(
      'sprite:scout',
      [{ subject: 'Scout', predicate: 'tracks', object: 'Trail', op: 'add' }],
      { sourceMemoryId: spriteId, now: NOW },
    )

    const scopedView = fileEngine.createScopedView({ owner: 'sprite:scout' })
    const before = await scopedView.list()
    expect(before.map((item) => item.id).sort()).toEqual([spriteId, sharedId].sort())

    const chroma = fakeChroma()
    const targetStore = await openStore(chroma)
    const targetEmbedder = fixedEmbedder('local', 'model-b', DIM)
    let concurrentMemoryId = ''
    let concurrentRan = false
    hookFirstStagingWrite(targetStore, async () => {
      concurrentRan = true
      const written = await fileEngine.write('concurrent shared memory', {
        userId: SHARED_MEMORY_OWNER,
      })
      concurrentMemoryId = written.ids[0]!
      await fileEngine.applyRelations(
        [{ subject: 'Carol', predicate: 'works_with', object: 'Dave' }],
        { shared: true, sourceMemoryId: concurrentMemoryId },
      )
    })

    const progress = await fileEngine.migrateOnline({
      targetStore,
      targetEmbedder,
      targetBackend: 'mem0',
    })
    expect(concurrentRan).toBe(true)
    expect(progress).toMatchObject({
      state: 'completed',
      phase: 'completed',
      mode: 'backend_switch',
      sourceBackend: 'file',
      targetBackend: 'mem0',
      hotSwapped: true,
    })
    expect(progress.runId).not.toBeNull()
    expect(
      progress.backupsCreated.filter((backup) => backup.kind === 'file_directory'),
    ).toHaveLength(2)
    expect(progress.deltaReconciled).toBeGreaterThan(0)

    expect(fileEngine.storeName).toBe('chroma')
    expect(fileEngine.supportsSearch).toBe(true)
    expect(fileEngine.embedderName).toBe('local')
    expect(fileEngine.getEmbedderDescriptor()).toMatchObject({ model: 'model-b', dimension: DIM })

    // The pre-existing scoped view reads the new store without being recreated.
    expect(scopedView.storeName).toBe('chroma')
    expect(scopedView.supportsSearch).toBe(true)
    const scopedList = await scopedView.list()
    expect(scopedList.map((item) => item.id)).toContain(spriteId)
    expect(scopedList.map((item) => item.id)).toContain(concurrentMemoryId)
    expect(scopedList.map((item) => item.id)).not.toContain(agentId)
    const scopedHits = await scopedView.search({ query: 'sprite scout memory', top_k: 5 })
    expect(scopedHits.map((item) => item.id)).toContain(spriteId)

    // Read APIs answer immediately from the swapped-in backend.
    expect((await fileEngine.get(sharedId))?.content).toBe('shared active memory')
    expect(
      (await fileEngine.list('agent', 100, { includeArchived: true }))
        .map((item) => item.id)
        .sort(),
    ).toEqual([agentId, archivedId, oldId, replacementId].sort())

    const memories = chroma.collection('memories')!
    expect([...memories.items.keys()].sort()).toEqual(
      [agentId, sharedId, spriteId, archivedId, oldId, replacementId, concurrentMemoryId].sort(),
    )
    expect(memories.items.get(archivedId)?.metadata['status']).toBe('archived')
    expect(memories.items.get(oldId)?.metadata['status']).toBe('superseded')
    expect(memories.items.get(oldId)?.metadata['superseded_by']).toBe(replacementId)
    expect(memories.items.get(sharedId)?.metadata['user_id']).toBe(SHARED_MEMORY_OWNER)
    expect(memories.items.get(spriteId)?.metadata['user_id']).toBe('sprite:scout')
    expect(memories.items.get(replacementId)?.metadata['tags']).toBe('[]')

    const graph = chroma.collection('graph_edges')!
    const activeOwns = [...graph.items.entries()].find(
      ([, item]) => item.metadata['object_name'] === 'Project X',
    )
    expect(activeOwns?.[1].metadata['source_memory_id']).toBe(sharedId)
    const historicalReports = [...graph.items.entries()].find(
      ([, item]) =>
        item.metadata['subject_name'] === 'Alice' && item.metadata['predicate'] === 'reports_to',
    )
    expect(historicalReports?.[1].metadata['valid_to']).toBeTruthy()
    const scoutEdge = [...graph.items.entries()].find(
      ([, item]) => item.metadata['subject_name'] === 'Scout',
    )
    expect(scoutEdge?.[1].metadata['owner']).toBe('sprite:scout')
    expect(scoutEdge?.[1].metadata['source_memory_id']).toBe(spriteId)
    const concurrentEdge = [...graph.items.entries()].find(
      ([, item]) => item.metadata['object_name'] === 'Dave',
    )
    expect(concurrentEdge?.[1].metadata['source_memory_id']).toBe(concurrentMemoryId)

    // The live Markdown trees were renamed to backups next to them.
    const memoryBackup = path.join(root, `long_term__backup_${progress.runId}`)
    const entitiesBackup = path.join(root, `entities__backup_${progress.runId}`)
    expect(existsSync(memoryBackup)).toBe(true)
    expect(existsSync(entitiesBackup)).toBe(true)
    expect(existsSync(memoryDir)).toBe(false)
    const status = await fileEngine.inspectMigrationStatus()
    expect(status.backups.filter((backup) => backup.kind === 'file_directory')).toHaveLength(2)
    expect(status.job.state).toBe('completed')

    // Refusing an unrelated name leaves the backups in place.
    const refused = await fileEngine.cleanupBackups({ names: ['long_term'] })
    expect(refused.deleted).toEqual([])
    expect(refused.failed).toHaveLength(1)
    expect(existsSync(memoryBackup)).toBe(true)

    const cleanup = await fileEngine.cleanupBackups()
    expect(cleanup.failed).toEqual([])
    expect(cleanup.deleted).toEqual(
      expect.arrayContaining([
        `long_term__backup_${progress.runId}`,
        `entities__backup_${progress.runId}`,
      ]),
    )
    expect(existsSync(memoryBackup)).toBe(false)
    expect(existsSync(entitiesBackup)).toBe(false)
  })
})

describe('mem0 -> file online migration', () => {
  it('exports memories and relations into Markdown and Obsidian cards, then hot-swaps', async () => {
    const chroma = fakeChroma()
    seedMemory(chroma, 'memories', 'm1', 'agent memory', { tags: '["agent"]' })
    seedMemory(chroma, 'memories', 'm2', 'shared memory', { user_id: 'shared' })
    seedMemory(chroma, 'memories', 'm3', 'sprite memory', { user_id: 'sprite:scout' })
    seedMemory(chroma, 'memories', 'm4', 'archived memory', { status: 'archived' })
    seedMemory(chroma, 'memories', 'm5', 'old superseded memory', {
      status: 'superseded',
      superseded_by: 'm7',
    })
    seedMemory(
      chroma,
      'memories_lexical',
      'm1',
      'agent memory v2',
      {
        tags: '["agent","newer"]',
        updated_at: LATER,
        updated_at_ms: Date.parse(LATER),
      },
      128,
      vectorFor(128, 'agent memory v2'),
    )
    seedMemory(
      chroma,
      'memories_lexical',
      'm6',
      'lexical only memory',
      {
        user_id: 'shared',
      },
      128,
      vectorFor(128, 'lexical only memory'),
    )
    seedEdge(chroma, 'graph_edges', 'g1', 'Alice', 'reports_to', 'Bob', {
      source_memory_id: 'm1',
    })
    seedEdge(chroma, 'graph_edges', 'g2', 'Carol', 'owns', 'Project X', {
      source_memory_id: 'm2',
      valid_from: '2026-01-02',
    })
    seedEdge(chroma, 'graph_edges', 'g3', 'Carol', 'owned', 'Old Project', {
      source_memory_id: 'm2',
      valid_from: '2025-12-01',
      valid_to: LATER,
      valid_to_ms: Date.parse(LATER),
    })

    const store = await openStore(chroma)
    const engine = new MemoryEngine({ store, embedder: fixedEmbedder('local', 'model-a', DIM) })
    engines.push(engine)
    await engine.init()

    const root = tempDir('coworker-mem0-to-file-')
    const memoryDir = path.join(root, 'long_term')
    const targetStore = new FileMemoryStore(memoryDir)
    await targetStore.init()

    let concurrentMemoryId = ''
    hookFirstStagingWrite(targetStore, async () => {
      const written = await engine.write('concurrent chroma memory', { userId: 'shared' })
      concurrentMemoryId = written.ids[0]!
      await engine.applyRelations([{ subject: 'Alice', predicate: 'works_with', object: 'Dana' }], {
        sourceMemoryId: concurrentMemoryId,
      })
      await engine.applyRelations([
        { subject: 'Alice', predicate: 'reports_to', object: 'Bob', op: 'invalidate' },
      ])
    })

    const progress = await engine.migrateOnline({
      targetStore,
      targetEmbedder: new NoopEmbedder(),
      targetBackend: 'file',
    })
    expect(progress).toMatchObject({
      state: 'completed',
      phase: 'completed',
      mode: 'backend_switch',
      sourceBackend: 'chroma',
      targetBackend: 'file',
      hotSwapped: true,
    })
    expect(progress.deltaReconciled).toBeGreaterThan(0)

    expect(engine.storeName).toBe('file')
    expect(engine.supportsSearch).toBe(false)
    expect(engine.embedderName).toBe('noop')

    // The merged snapshot kept the newer lexical copy and the lexical-only id.
    const agent = await engine.get('m1')
    expect(agent?.content).toBe('agent memory v2')
    expect(agent?.tags).toEqual(['agent', 'newer'])
    expect((await engine.get('m6'))?.content).toBe('lexical only memory')
    expect((await engine.get('m5'))?.status).toBe('superseded')
    expect((await engine.get('m5'))?.superseded_by).toBe('m7')
    expect((await engine.get('m4'))?.status).toBe('archived')
    const all = await engine.list('agent', 100, { includeArchived: true })
    expect(all.map((item) => item.id)).toEqual(expect.arrayContaining(['m1', 'm4', 'm5']))
    const shared = await engine.list('shared', 100, { includeArchived: true })
    expect(shared.map((item) => item.id)).toEqual(
      expect.arrayContaining(['m2', 'm6', concurrentMemoryId]),
    )
    expect((await engine.get(concurrentMemoryId))?.content).toBe('concurrent chroma memory')

    expect(engine.readableStorageDirs()).not.toEqual([])
    expect(engine.readableStorageDirs().every((directory) => existsSync(directory))).toBe(true)
    expect(engine.readableEntityDirs()).not.toEqual([])
    expect(engine.readableEntityDirs().some((directory) => existsSync(directory))).toBe(true)
    expect(markdownFiles(memoryDir).length).toBeGreaterThanOrEqual(7)

    // The entity cards round-trip namespaces, historical windows, and sources.
    const exported: GraphEdge[] = []
    for await (const batch of targetStore.exportGraphEdges()) exported.push(...batch)
    const activeReports = exported.find(
      (edge) =>
        edge.subject_name === 'Alice' && edge.predicate === 'reports_to' && edge.valid_to === null,
    )
    expect(activeReports).toBeUndefined()
    const reports = exported.find(
      (edge) => edge.subject_name === 'Alice' && edge.predicate === 'reports_to',
    )
    expect(reports).toMatchObject({ object_name: 'Bob' })
    expect(reports?.valid_to).toBeTruthy()
    const owns = exported.find((edge) => edge.predicate === 'owns')
    expect(owns).toMatchObject({
      object_name: 'Project X',
      valid_to: null,
      source_memory_id: 'm2',
    })
    const historical = exported.find((edge) => edge.predicate === 'owned')
    expect(historical?.valid_to).toBe('2026-02-03T00:00:00.000Z')
    expect(historical?.source_memory_id).toBeUndefined()
    const concurrentEdge = exported.find((edge) => edge.predicate === 'works_with')
    expect(concurrentEdge).toMatchObject({
      object_name: 'Dana',
      source_memory_id: concurrentMemoryId,
    })

    const cardFile = markdownFiles(path.join(root, 'entities', 'main')).find((file) =>
      readFileSync(file, 'utf8').includes('# Alice'),
    )
    expect(cardFile).toBeDefined()
    const card = readFileSync(cardFile!, 'utf8')
    expect(card).toContain('## Current Relations')
    expect(card).toContain('## Historical Relations')
    expect(card).toContain('source: `')
    expect(card).toContain('[[ent_')
  })
})

describe('cross-backend rollback', () => {
  it('leaves the original file store live and removes staging when migration fails', async () => {
    const root = tempDir('coworker-file-to-mem0-fail-')
    const memoryDir = path.join(root, 'long_term')
    const fileStore = new FileMemoryStore(memoryDir)
    const fileEngine = new MemoryEngine({
      store: fileStore,
      embedder: new NoopEmbedder(),
      migrationRetryDelaysMs: [0, 0],
    })
    engines.push(fileEngine)
    await fileEngine.init()
    const written = await fileEngine.write('keep me', { userId: 'agent' })
    const id = written.ids[0]!
    await fileStore.applyRelations(
      'agent',
      [{ subject: 'Alice', predicate: 'owns', object: 'Project', op: 'add' }],
      { sourceMemoryId: id, now: NOW },
    )

    const chroma = fakeChroma()
    const targetStore = await openStore(chroma)
    let calls = 0
    const failing: Embedder = {
      name: 'local',
      model: 'model-b',
      dimension: DIM,
      async embed(text: string): Promise<number[] | null> {
        return (await this.embedBatch([text]))[0] ?? null
      },
      async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
        calls += 1
        if (calls > 1) throw new Error('target embedder failed')
        return texts.map((text) => vectorFor(DIM, text))
      },
    }

    const progress = await fileEngine.migrateOnline({
      targetStore,
      targetEmbedder: failing,
      targetBackend: 'mem0',
    })
    expect(progress).toMatchObject({ state: 'failed', phase: 'failed', hotSwapped: false })
    expect(progress.error).toContain('target embedder failed')
    expect(fileEngine.storeName).toBe('file')
    expect((await fileEngine.get(id))?.content).toBe('keep me')
    expect(existsSync(memoryDir)).toBe(true)
    expect(existsSync(path.join(root, 'entities'))).toBe(true)
    expect(directoryNames(root).some((name) => name.includes('__migrate_'))).toBe(false)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)
  })

  it('leaves the original Chroma store live and removes staging on cancellation', async () => {
    const chroma = fakeChroma()
    seedMemory(chroma, 'memories', 'm1', 'keep me')
    const store = await openStore(chroma)
    const controller = new AbortController()
    const engine = new MemoryEngine({ store, embedder: fixedEmbedder('local', 'model-a', DIM) })
    engines.push(engine)
    await engine.init()

    const root = tempDir('coworker-mem0-to-file-cancel-')
    const targetStore = new FileMemoryStore(path.join(root, 'long_term'))
    await targetStore.init()
    const cancelling: Embedder = {
      name: 'noop',
      model: null,
      dimension: null,
      async embed(): Promise<number[] | null> {
        return null
      },
      async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
        controller.abort()
        return texts.map(() => null)
      },
    }
    hookFirstStagingWrite(targetStore, async () => {
      controller.abort()
    })

    const progress = await engine.migrateOnline({
      targetStore,
      targetEmbedder: cancelling,
      targetBackend: 'file',
      signal: controller.signal,
    })
    expect(progress).toMatchObject({ state: 'cancelled', phase: 'cancelled' })
    expect(engine.storeName).toBe('chroma')
    expect((await engine.get('m1'))?.content).toBe('keep me')
    expect(markdownFiles(root)).toEqual([])
    expect(directoryNames(root).some((name) => name.includes('__migrate_'))).toBe(false)
    expect(chroma.listNames()).toContain('memories')
  })
})
