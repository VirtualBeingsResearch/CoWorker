import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tr } from '@coworker/i18n'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  NoopEmbedder,
  type Embedder,
} from '@coworker/memory'
import { MemoryMigrationCoordinator } from '../src/index.js'
import {
  DIM,
  LEGACY_DIM,
  edgeMetadata,
  fakeChroma,
  memoryMetadata,
  vectorFor,
  type FakeChroma,
} from './helpers/fakeChroma.js'
import { createHarness, mountApp, type Harness } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }
const JSON_ADMIN = { ...ADMIN, 'content-type': 'application/json' }

interface MigrationSnapshot {
  current_backend: 'mem0' | 'file'
  store_name: string
  current_embedder: {
    kind: string
    model: string | null
    dimension: number | null
    fingerprint: string
  }
  available_backends: Array<{
    backend: 'file' | 'mem0'
    available: boolean
    reason: string | null
  }>
  needs_reembed: boolean
  can_reembed: boolean
  collections: Array<{
    name: string
    record_count: number
    staged_lexical_count: number
    dimension: number | null
    embedder_kind: string | null
    embedder_model: string | null
    embedder_fingerprint: string | null
    status: string
  }>
  backups: Array<{
    id: string
    kind: string
    name: string
    source: string
    record_count: number | null
    dimension: number | null
    embedder_model: string | null
    created_at: string | null
  }>
  staging_leftovers: string[]
  job: {
    state: string
    run_id: string | null
    mode: string | null
    source_backend: string | null
    target_backend: string | null
    target_embedder: {
      kind: string
      model: string | null
      dimension: number | null
      fingerprint: string
    } | null
    phase: string
    started_at: string | null
    finished_at: string | null
    total_records: number
    processed_records: number
    memories_total: number
    memories_processed: number
    graph_total: number
    graph_processed: number
    delta_reconciled: number
    backups_created: string[]
    hot_swapped: boolean
    error: string | null
  }
}

type App = ReturnType<typeof mountApp>

function seedLegacy(chroma: FakeChroma): void {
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
    'graph_edges',
    'g1',
    'alice knows bob',
    edgeMetadata('alice', 'knows', 'bob'),
    new Array(LEGACY_DIM).fill(0.01),
  )
}

function seedForFileSwitch(chroma: FakeChroma): void {
  chroma.seed(
    'memories',
    'm1',
    'agent memory',
    memoryMetadata('m1', 'agent memory'),
    vectorFor(DIM, 'agent memory'),
  )
  chroma.seed(
    'memories',
    'm2',
    'shared memory',
    memoryMetadata('m2', 'shared memory', { user_id: 'shared' }),
    vectorFor(DIM, 'shared memory'),
  )
  chroma.seed(
    'graph_edges',
    'g1',
    'Alice owns Project X',
    edgeMetadata('Alice', 'owns', 'Project X'),
    vectorFor(DIM, 'Alice owns Project X'),
  )
}

function chromaStore(chroma: FakeChroma): ChromaHttpMemoryStore {
  return new ChromaHttpMemoryStore({
    baseUrl: 'http://chroma.test',
    fetchImpl: chroma.fetchImpl,
    repairRetryDelaysMs: [0, 0],
    reembedRetryDelaysMs: [0, 0],
  })
}

/** A fixed-size embedder that can hold its first batch until the test releases it. */
function gatedEmbedder(): {
  embedder: Embedder
  entered: Promise<void>
  release: () => void
} {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  let held = false
  const embedder: Embedder = {
    name: 'local',
    model: 'model-b',
    dimension: DIM,
    async embed(text: string): Promise<number[]> {
      return vectorFor(DIM, text)
    },
    async embedBatch(texts: string[]): Promise<number[][]> {
      if (!held) {
        held = true
        entered()
        await gate
      }
      return texts.map((text) => vectorFor(DIM, text))
    },
  }
  return { embedder, entered: enteredPromise, release }
}

/** An embedder that stays in flight until the migration's signal aborts it. */
function abortingEmbedder(): { embedder: Embedder; entered: Promise<void> } {
  let entered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  let held = false
  const embedder: Embedder = {
    name: 'local',
    model: 'model-b',
    dimension: DIM,
    async embed(text: string): Promise<number[]> {
      return vectorFor(DIM, text)
    },
    async embedBatch(texts: string[], signal?: AbortSignal): Promise<number[][]> {
      if (!held) {
        held = true
        entered()
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve()
            return
          }
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        throw new Error('re-embedding interrupted by the test')
      }
      return texts.map((text) => vectorFor(DIM, text))
    },
  }
  return { embedder, entered: enteredPromise }
}

function probeEmbedder(): { embedder: Embedder; calls: () => number } {
  let calls = 0
  const embedder: Embedder = {
    name: 'local',
    model: 'model-b',
    dimension: null,
    async embed(text: string): Promise<number[]> {
      calls += 1
      return vectorFor(DIM, text)
    },
    async embedBatch(texts: string[]): Promise<number[][]> {
      calls += 1
      return texts.map((text) => vectorFor(DIM, text))
    },
  }
  return { embedder, calls: () => calls }
}

function markdownFiles(directory: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full)
    }
  }
  walk(directory)
  return out
}

function readAdminMemory(configFile: string): Record<string, unknown> {
  const stored = JSON.parse(readFileSync(configFile, 'utf8')) as {
    memory?: Record<string, unknown>
  }
  return stored.memory ?? {}
}

/**
 * The migration probe checks an external Chroma URL with a real heartbeat;
 * this answers it for tests that drive a switch through the admin API.
 */
async function startHeartbeatServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if ((req.url ?? '').endsWith('/heartbeat')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

describe('admin memory migration', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(options: {
    store: ChromaHttpMemoryStore | FileMemoryStore
    embedder?: Embedder
    env?: Record<string, string>
    memoryDbPath: string
    effMemory?: Record<string, unknown>
    createChromaStore?: (options: { baseUrl: string }) => ReturnType<typeof chromaStore>
  }): Promise<{
    harness: Harness
    coordinator: MemoryMigrationCoordinator
    app: App
  }> {
    const harness = await createHarness({
      adminToken: 'adm-tok',
      memoryStore: options.store,
      ...(options.embedder ? { embedder: options.embedder } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
    harness.identity.update({ name: 'Lumen' })
    cleanups.push(() => harness.close())
    const coordinator = new MemoryMigrationCoordinator({
      memory: harness.memory,
      config: harness.config,
      memoryDbPath: options.memoryDbPath,
      managedChromaHolder: { current: null },
      ...(options.effMemory ? { effMemory: options.effMemory } : {}),
      ...(options.createChromaStore ? { createChromaStore: options.createChromaStore } : {}),
    })
    return { harness, coordinator, app: mountApp(harness, { memoryMigration: coordinator }) }
  }

  function request(app: App, method: string, pathname: string, body?: unknown) {
    return app.request(pathname, {
      method,
      headers: body === undefined ? ADMIN : JSON_ADMIN,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async function snapshot(app: App, probe = false): Promise<MigrationSnapshot> {
    const response = await request(
      app,
      'GET',
      `/api/admin/memory/migration${probe ? '?probe=1' : ''}`,
    )
    expect(response.status).toBe(200)
    return (await response.json()) as MigrationSnapshot
  }

  async function waitForState(app: App, state: string): Promise<MigrationSnapshot> {
    const deadline = Date.now() + 10_000
    let last = await snapshot(app)
    while (last.job.state !== state) {
      if (Date.now() > deadline) {
        throw new Error(`job state ${state} was not reached; last=${last.job.state}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
      last = await snapshot(app)
    }
    return last
  }

  it('reports file and Chroma snapshots, including probe results and available backends', async () => {
    const fileRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-file-'))
    cleanups.push(() => rmSync(fileRoot, { recursive: true, force: true }))
    const fileStore = new FileMemoryStore(path.join(fileRoot, 'long_term'))
    const file = await boot({
      store: fileStore,
      memoryDbPath: fileRoot,
      env: { MEMORY__BACKEND: 'file', MEMORY__CHROMA_URL: 'http://chroma.test' },
    })
    const fileBody = await snapshot(file.app)
    expect(fileBody).toMatchObject({
      current_backend: 'file',
      store_name: 'file',
      needs_reembed: false,
      can_reembed: false,
      backups: [],
      staging_leftovers: [],
      job: { state: 'idle', phase: 'idle', mode: null, hot_swapped: false },
    })
    expect(fileBody.collections.map((collection) => collection.name)).toEqual([
      'long_term',
      'entities',
    ])
    expect(fileBody.available_backends).toEqual([
      { backend: 'file', available: true, reason: null },
      { backend: 'mem0', available: true, reason: null },
    ])

    const unsupported = await request(file.app, 'POST', '/api/admin/memory/migration/start', {
      target_backend: 'file',
    })
    expect(unsupported.status).toBe(400)
    expect(await unsupported.json()).toEqual({
      detail: tr('api.admin.memory_migration_unsupported'),
    })

    const probe = probeEmbedder()
    const chroma = fakeChroma()
    seedLegacy(chroma)
    const memoryRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-mem0-'))
    cleanups.push(() => rmSync(memoryRoot, { recursive: true, force: true }))
    const mem0 = await boot({
      store: chromaStore(chroma),
      embedder: probe.embedder,
      memoryDbPath: memoryRoot,
      env: { MEMORY__BACKEND: 'mem0' },
    })

    const initial = await snapshot(mem0.app)
    expect(initial).toMatchObject({
      current_backend: 'mem0',
      store_name: 'chroma',
      current_embedder: {
        kind: 'local',
        model: 'model-b',
        dimension: null,
        fingerprint: 'local:model-b',
      },
      needs_reembed: false,
      can_reembed: true,
    })
    expect(probe.calls()).toBe(0)
    expect(initial.available_backends).toEqual([
      { backend: 'file', available: true, reason: null },
      { backend: 'mem0', available: true, reason: null },
    ])
    expect(initial.collections.map((collection) => collection.name)).toEqual([
      'memories',
      'graph_edges',
    ])

    const probed = await snapshot(mem0.app, true)
    expect(probe.calls()).toBe(1)
    expect(probed.current_embedder.dimension).toBe(DIM)
    expect(probed.needs_reembed).toBe(true)
    expect(probed.collections[0]).toMatchObject({
      name: 'memories',
      record_count: 2,
      dimension: LEGACY_DIM,
      status: 'dimension_mismatch',
    })
  })

  it('runs a same-backend re-embed once, keeps backups, and completes hot-swapped', async () => {
    const chroma = fakeChroma()
    seedLegacy(chroma)
    const memoryRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-reembed-'))
    cleanups.push(() => rmSync(memoryRoot, { recursive: true, force: true }))
    const gated = gatedEmbedder()
    const { app } = await boot({
      store: chromaStore(chroma),
      embedder: gated.embedder,
      memoryDbPath: memoryRoot,
      env: { MEMORY__BACKEND: 'mem0' },
    })

    const started = await request(app, 'POST', '/api/admin/memory/migration/start')
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({ started: true })

    const again = await request(app, 'POST', '/api/admin/memory/migration/start')
    expect(again.status).toBe(409)
    expect(await again.json()).toEqual({ detail: tr('api.admin.memory_migration_running') })

    await gated.entered
    const running = await snapshot(app)
    expect(running.job.state).toBe('running')
    // The target embedder probe is the first batch the gate holds.
    expect(running.job.phase).toBe('probing')

    gated.release()
    const completed = await waitForState(app, 'completed')
    expect(completed).toMatchObject({
      current_backend: 'mem0',
      store_name: 'chroma',
      needs_reembed: false,
      can_reembed: true,
    })
    expect(completed.collections.map((collection) => collection.status)).toEqual([
      'compatible',
      'compatible',
    ])
    expect(completed.job).toMatchObject({
      state: 'completed',
      mode: 'reembed',
      source_backend: 'chroma',
      target_backend: 'mem0',
      phase: 'completed',
      memories_total: 2,
      memories_processed: 2,
      graph_total: 1,
      graph_processed: 1,
      hot_swapped: true,
      error: null,
    })
    expect(completed.job.backups_created).toHaveLength(2)
    expect(completed.backups.map((backup) => backup.name).sort()).toEqual(
      completed.job.backups_created.slice().sort(),
    )
    expect(completed.backups.every((backup) => backup.kind === 'chroma_collection')).toBe(true)
    expect(chroma.collection('memories')?.dimension).toBe(DIM)
    expect(chroma.collection('graph_edges')?.dimension).toBe(DIM)
    expect(chroma.listNames().filter((name) => name.includes('__backup_'))).toHaveLength(2)
  })

  it('cancels an in-flight migration and leaves the original collections intact', async () => {
    const chroma = fakeChroma()
    seedLegacy(chroma)
    const memoryRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-cancel-'))
    cleanups.push(() => rmSync(memoryRoot, { recursive: true, force: true }))
    const aborting = abortingEmbedder()
    const { app } = await boot({
      store: chromaStore(chroma),
      embedder: aborting.embedder,
      memoryDbPath: memoryRoot,
      env: { MEMORY__BACKEND: 'mem0' },
    })

    expect((await request(app, 'POST', '/api/admin/memory/migration/start')).status).toBe(202)
    await aborting.entered

    const cleanupWhileRunning = await request(
      app,
      'POST',
      '/api/admin/memory/migration/backups/cleanup',
      { confirm_name: 'Lumen' },
    )
    expect(cleanupWhileRunning.status).toBe(409)
    expect(await cleanupWhileRunning.json()).toEqual({
      detail: tr('api.admin.memory_migration_cleanup_while_running'),
    })

    const cancelled = await request(app, 'POST', '/api/admin/memory/migration/cancel')
    expect(cancelled.status).toBe(200)
    expect(await cancelled.json()).toMatchObject({ cancelled: true })

    const done = await waitForState(app, 'cancelled')
    expect(done.job.error).toContain('cancelled')
    expect(done.backups).toEqual([])
    expect(chroma.collection('memories')?.dimension).toBe(LEGACY_DIM)
    expect(chroma.collection('memories')?.items.has('m1')).toBe(true)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)

    const cancelAgain = await request(app, 'POST', '/api/admin/memory/migration/cancel')
    expect(cancelAgain.status).toBe(409)
    expect(await cancelAgain.json()).toEqual({
      detail: tr('api.admin.memory_migration_not_running'),
    })
  })

  it('hot-swaps mem0 to file, writes Markdown and entity cards, and archives Chroma', async () => {
    const chroma = fakeChroma()
    seedForFileSwitch(chroma)
    const memoryRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-to-file-'))
    cleanups.push(() => rmSync(memoryRoot, { recursive: true, force: true }))
    mkdirSync(memoryRoot, { recursive: true })
    writeFileSync(path.join(memoryRoot, 'chroma.sqlite3'), 'old chroma database')
    const { harness, app } = await boot({
      store: chromaStore(chroma),
      embedder: new NoopEmbedder(),
      memoryDbPath: memoryRoot,
      env: { MEMORY__BACKEND: 'mem0', MEMORY__EMBEDDER: 'noop' },
    })
    expect(harness.memory.storeName).toBe('chroma')

    const started = await request(app, 'POST', '/api/admin/memory/migration/start', {
      target_backend: 'file',
    })
    expect(started.status).toBe(202)
    const completed = await waitForState(app, 'completed')

    expect(harness.memory.storeName).toBe('file')
    expect(harness.memory.supportsSearch).toBe(false)
    expect(completed).toMatchObject({
      current_backend: 'file',
      store_name: 'file',
      needs_reembed: false,
      can_reembed: false,
      job: {
        state: 'completed',
        mode: 'backend_switch',
        source_backend: 'chroma',
        target_backend: 'file',
        hot_swapped: true,
        error: null,
      },
    })
    expect((await harness.memory.get('m1'))?.content).toBe('agent memory')
    expect((await harness.memory.get('m2'))?.content).toBe('shared memory')

    const longTerm = path.join(memoryRoot, 'long_term')
    expect(markdownFiles(longTerm).length).toBeGreaterThanOrEqual(2)
    const entityFiles = markdownFiles(path.join(memoryRoot, 'entities'))
    expect(entityFiles.length).toBeGreaterThan(0)
    expect(entityFiles.some((file) => readFileSync(file, 'utf8').includes('Alice'))).toBe(true)

    expect(readAdminMemory(harness.config.admin.configFile)).toMatchObject({ backend: 'file' })
    expect(existsSync(path.join(memoryRoot, 'chroma.sqlite3'))).toBe(false)
    const chromaBackups = completed.backups.filter((backup) => backup.kind === 'chroma_directory')
    expect(chromaBackups).toHaveLength(1)
    expect(chromaBackups[0]!.name).toContain('chroma__backup_')

    const missingConfirm = await request(
      app,
      'POST',
      '/api/admin/memory/migration/backups/cleanup',
      {},
    )
    expect(missingConfirm.status).toBe(400)
    expect(await missingConfirm.json()).toEqual({
      detail: tr('api.admin.confirm_name', { name: 'Lumen' }),
    })
    const deleted = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {
      confirm_name: 'Lumen',
    })
    expect(deleted.status).toBe(200)
    expect((await deleted.json()) as { deleted: string[] }).toMatchObject({
      deleted: [chromaBackups[0]!.name],
      failed: [],
    })
    expect(existsSync(path.join(memoryRoot, chromaBackups[0]!.name))).toBe(false)
  })

  it('hot-swaps file to mem0 through Chroma and keeps directory backups until confirmed', async () => {
    const chroma = fakeChroma()
    const chromaServer = await startHeartbeatServer()
    cleanups.push(chromaServer.close)
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-to-mem0-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const fileStore = new FileMemoryStore(path.join(root, 'long_term'))
    const { harness, app } = await boot({
      store: fileStore,
      embedder: new NoopEmbedder(),
      memoryDbPath: root,
      env: {
        MEMORY__BACKEND: 'file',
        MEMORY__EMBEDDER: 'noop',
        MEMORY__CHROMA_URL: chromaServer.url,
      },
      createChromaStore: () => chromaStore(chroma),
    })
    const memory = harness.memory
    const first = await memory.write('agent memory', { userId: 'agent' })
    const second = await memory.write('shared memory', { userId: 'shared' })
    await memory.applyRelations([{ subject: 'Alice', predicate: 'owns', object: 'Project X' }], {
      sourceMemoryId: first.ids[0]!,
      userId: 'agent',
    })
    expect(harness.memory.storeName).toBe('file')

    const started = await request(app, 'POST', '/api/admin/memory/migration/start', {
      target_backend: 'mem0',
    })
    expect(started.status).toBe(202)
    const completed = await waitForState(app, 'completed')

    expect(harness.memory.storeName).toBe('chroma')
    expect(harness.memory.supportsSearch).toBe(true)
    expect(completed).toMatchObject({
      current_backend: 'mem0',
      store_name: 'chroma',
      job: {
        state: 'completed',
        mode: 'backend_switch',
        source_backend: 'file',
        target_backend: 'mem0',
        hot_swapped: true,
        error: null,
      },
    })
    expect(readAdminMemory(harness.config.admin.configFile)).toMatchObject({ backend: 'mem0' })
    expect([...chroma.collection('memories')!.items.keys()].sort()).toEqual(
      [first.ids[0]!, second.ids[0]!].sort(),
    )
    expect([...chroma.collection('graph_edges')!.items.values()]).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ subject_name: 'Alice', object_name: 'Project X' }),
      }),
    ])

    const backupNames = completed.backups.map((backup) => backup.name).sort()
    expect(backupNames).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^long_term__backup_/),
        expect.stringMatching(/^entities__backup_/),
      ]),
    )
    expect(backupNames.every((name) => name.includes('__backup_'))).toBe(true)
    expect(existsSync(path.join(root, 'long_term'))).toBe(false)
    expect(existsSync(path.join(root, 'entities'))).toBe(false)

    const beforeCleanup = await snapshot(app)
    expect(beforeCleanup.backups.map((backup) => backup.name).sort()).toEqual(backupNames)

    const deleted = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {
      confirm_name: 'Lumen',
      names: backupNames,
    })
    expect(deleted.status).toBe(200)
    const deletedBody = (await deleted.json()) as {
      deleted: string[]
      failed: Array<{ name: string; error: string }>
    }
    expect(deletedBody.deleted.sort()).toEqual(backupNames)
    expect(deletedBody.failed).toEqual([])
    expect(backupNames.every((name) => !existsSync(path.join(root, name)))).toBe(true)
    const after = await snapshot(app)
    expect(after.backups).toEqual([])
  })

  it('probes the target embedder before starting Chroma for a file -> mem0 switch', async () => {
    const chromaServer = await startHeartbeatServer()
    cleanups.push(chromaServer.close)
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-embedder-probe-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const fileStore = new FileMemoryStore(path.join(root, 'long_term'))
    const createChromaStore = vi.fn(() => chromaStore(fakeChroma()))
    const { harness, coordinator, app } = await boot({
      store: fileStore,
      embedder: new NoopEmbedder(),
      memoryDbPath: root,
      env: {
        MEMORY__BACKEND: 'file',
        MEMORY__EMBEDDER: 'openai_compat',
        MEMORY__EMBED_BASE_URL: 'http://127.0.0.1:1/v1',
        MEMORY__EMBED_MODEL: 'probe-model',
        MEMORY__CHROMA_URL: chromaServer.url,
      },
      createChromaStore,
    })
    await harness.memory.write('before the switch', { userId: 'agent' })

    const started = coordinator.start({ targetBackend: 'mem0' })
    expect(started.started).toBe(true)
    await coordinator.wait()

    expect(coordinator.job.state).toBe('failed')
    expect(coordinator.job.error).toBeTruthy()
    // The API reports the same preflight failure even though the engine never
    // started, and the switch stopped before creating a Chroma store.
    const failed = await snapshot(app)
    expect(failed.job.state).toBe('failed')
    expect(failed.job.error).toBeTruthy()
    expect(createChromaStore).not.toHaveBeenCalled()
    expect(harness.memory.storeName).toBe('file')
  })

  it('requires confirm_name and deletes confirmed backups across every kind', async () => {
    const chroma = fakeChroma()
    seedLegacy(chroma)
    const memoryRoot = mkdtempSync(path.join(os.tmpdir(), 'coworker-migration-cleanup-'))
    cleanups.push(() => rmSync(memoryRoot, { recursive: true, force: true }))
    mkdirSync(path.join(memoryRoot, 'long_term__backup_manual'), { recursive: true })
    mkdirSync(path.join(memoryRoot, 'chroma__backup_manual'), { recursive: true })
    const gated = gatedEmbedder()
    const { app } = await boot({
      store: chromaStore(chroma),
      embedder: gated.embedder,
      memoryDbPath: memoryRoot,
      env: { MEMORY__BACKEND: 'mem0' },
    })

    expect((await request(app, 'POST', '/api/admin/memory/migration/start')).status).toBe(202)
    await gated.entered
    const whileRunning = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {
      confirm_name: 'Lumen',
    })
    expect(whileRunning.status).toBe(409)
    expect(await whileRunning.json()).toEqual({
      detail: tr('api.admin.memory_migration_cleanup_while_running'),
    })

    gated.release()
    const completed = await waitForState(app, 'completed')
    const backups = completed.job.backups_created.slice().sort()
    expect(backups).toHaveLength(2)
    const listed = await snapshot(app)
    expect(listed.backups.map((backup) => backup.kind).sort()).toEqual([
      'chroma_collection',
      'chroma_collection',
      'chroma_directory',
      'file_directory',
    ])

    const expectedConfirmation = tr('api.admin.confirm_name', { name: 'Lumen' })
    const missing = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {})
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ detail: expectedConfirmation })
    const wrong = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {
      confirm_name: 'Nova',
    })
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toEqual({ detail: expectedConfirmation })

    const deleted = await request(app, 'POST', '/api/admin/memory/migration/backups/cleanup', {
      confirm_name: 'Lumen',
    })
    expect(deleted.status).toBe(200)
    const deletedBody = (await deleted.json()) as {
      deleted: string[]
      failed: Array<{ name: string; error: string }>
    }
    expect(deletedBody.deleted.sort()).toEqual(
      [...backups, 'chroma__backup_manual', 'long_term__backup_manual'].sort(),
    )
    expect(deletedBody.failed).toEqual([])
    expect(chroma.listNames().filter((name) => name.includes('__backup_'))).toEqual([])
    expect(existsSync(path.join(memoryRoot, 'long_term__backup_manual'))).toBe(false)
    expect(existsSync(path.join(memoryRoot, 'chroma__backup_manual'))).toBe(false)

    const after = await snapshot(app)
    expect(after.backups).toEqual([])

    const audit = (await (await request(app, 'GET', '/api/admin/audit?limit=50')).json()) as {
      entries: Array<{ action: string; result: string; detail: string }>
    }
    expect(
      audit.entries.some(
        (entry) => entry.action === 'memory.migration.start' && entry.result === 'ok',
      ),
    ).toBe(true)
    expect(
      audit.entries.some(
        (entry) =>
          entry.action === 'memory.migration.cleanup_backups' &&
          entry.detail === 'deleted=4,failed=0',
      ),
    ).toBe(true)
  })
})
