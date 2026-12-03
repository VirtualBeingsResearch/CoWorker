import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { ChromaHttpMemoryStore, FileMemoryStore, type Embedder } from '@coworker/memory'
import {
  DIM,
  LEGACY_DIM,
  NOW,
  edgeMetadata,
  fakeChroma,
  memoryMetadata,
  vectorFor,
  type FakeChroma,
} from './helpers/fakeChroma.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }
const JSON_ADMIN = { ...ADMIN, 'content-type': 'application/json' }

interface ReembedSnapshot {
  supported: boolean
  store_name: string
  current_embedder: {
    kind: string
    model: string | null
    dimension: number | null
    fingerprint: string
  }
  needs_migration: boolean
  can_start: boolean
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
    name: string
    source_collection: string
    id: string
    record_count: number
    dimension: number | null
    embedder_model: string | null
    created_at: string | null
  }>
  staging_leftovers: string[]
  job: {
    state: string
    run_id: string | null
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

describe('admin online memory re-embed', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(embedder: Embedder, seed?: (chroma: FakeChroma) => void) {
    const chroma = fakeChroma()
    seedLegacy(chroma)
    seed?.(chroma)
    const store = new ChromaHttpMemoryStore({
      baseUrl: 'http://chroma.test',
      fetchImpl: chroma.fetchImpl,
      repairRetryDelaysMs: [0, 0],
      reembedRetryDelaysMs: [0, 0],
    })
    const harness = await createHarness({
      adminToken: 'adm-tok',
      memoryStore: store,
      embedder,
    })
    harness.identity.update({ name: 'Lumen' })
    cleanups.push(() => harness.close())
    return { chroma, store, harness, app: mountApp(harness) }
  }

  function request(app: App, method: string, pathname: string, body?: unknown) {
    return app.request(pathname, {
      method,
      headers: body === undefined ? ADMIN : JSON_ADMIN,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async function snapshot(app: App): Promise<ReembedSnapshot> {
    const response = await request(app, 'GET', '/api/admin/memory/reembed')
    expect(response.status).toBe(200)
    return (await response.json()) as ReembedSnapshot
  }

  async function waitForState(app: App, state: string): Promise<ReembedSnapshot> {
    const deadline = Date.now() + 5_000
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

  it('returns an unsupported snapshot for non-Chroma stores', async () => {
    const memoryHarness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => memoryHarness.close())
    const memoryBody = await snapshot(mountApp(memoryHarness))
    expect(memoryBody).toMatchObject({
      supported: false,
      store_name: 'memory',
      needs_migration: false,
      can_start: false,
      collections: [],
      backups: [],
      staging_leftovers: [],
      job: { state: 'idle', phase: 'idle' },
    })

    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-reembed-file-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const fileHarness = await createHarness({
      adminToken: 'adm-tok',
      memoryStore: new FileMemoryStore(dir),
    })
    cleanups.push(() => fileHarness.close())
    const fileBody = await snapshot(mountApp(fileHarness))
    expect(fileBody).toMatchObject({
      supported: false,
      store_name: 'file',
      collections: [],
      backups: [],
      job: { state: 'idle', phase: 'idle' },
    })

    const start = await request(mountApp(memoryHarness), 'POST', '/api/admin/memory/reembed/start')
    expect(start.status).toBe(400)
    expect(await start.json()).toEqual({ detail: tr('api.admin.reembed_unsupported') })
  })

  it('reports the full snake_case Chroma status, including a probe', async () => {
    const probe = probeEmbedder()
    const { chroma, app } = await boot(probe.embedder, (fake) => {
      fake.createCollection('memories__backup_old', {
        'coworker:embedder_model': 'model-a',
        'coworker:backup_created_at': NOW,
      })
      fake.seed(
        'memories__backup_old',
        'old',
        'old memory',
        memoryMetadata('old', 'old memory'),
        vectorFor(DIM, 'old memory'),
      )
    })

    const initial = await snapshot(app)
    expect(initial).toMatchObject({
      supported: true,
      store_name: 'chroma',
      current_embedder: {
        kind: 'local',
        model: 'model-b',
        dimension: null,
        fingerprint: 'local:model-b',
      },
      needs_migration: false,
      can_start: true,
      staging_leftovers: [],
    })
    expect(probe.calls()).toBe(0)
    expect(initial.collections).toEqual([
      expect.objectContaining({
        name: 'memories',
        record_count: 2,
        staged_lexical_count: 0,
        dimension: LEGACY_DIM,
        embedder_kind: null,
        embedder_model: null,
        embedder_fingerprint: null,
        status: 'legacy_unverified',
      }),
      expect.objectContaining({
        name: 'graph_edges',
        record_count: 1,
        dimension: LEGACY_DIM,
        status: 'legacy_unverified',
      }),
    ])
    expect(initial.backups).toEqual([
      expect.objectContaining({
        name: 'memories__backup_old',
        source_collection: 'memories',
        record_count: 1,
        dimension: DIM,
        embedder_model: 'model-a',
        created_at: NOW,
      }),
    ])
    expect(initial.job).toEqual({
      state: 'idle',
      run_id: null,
      phase: 'idle',
      started_at: null,
      finished_at: null,
      total_records: 0,
      processed_records: 0,
      memories_total: 0,
      memories_processed: 0,
      graph_total: 0,
      graph_processed: 0,
      delta_reconciled: 0,
      backups_created: [],
      error: null,
    })

    const probedResponse = await request(app, 'GET', '/api/admin/memory/reembed?probe=1')
    expect(probedResponse.status).toBe(200)
    const probed = (await probedResponse.json()) as ReembedSnapshot
    expect(probe.calls()).toBe(1)
    expect(probed.current_embedder.dimension).toBe(DIM)
    expect(probed.needs_migration).toBe(true)
    expect(probed.can_start).toBe(true)
    expect(probed.collections[0]).toMatchObject({
      name: 'memories',
      dimension: LEGACY_DIM,
      status: 'dimension_mismatch',
    })
    // The fake keeps the seed data untouched by an inspection.
    expect(chroma.collection('memories')?.items.size).toBe(2)
  })

  it('starts once, refuses a second start while running, and completes with backups retained', async () => {
    const gated = gatedEmbedder()
    const { chroma, app } = await boot(gated.embedder)

    const started = await request(app, 'POST', '/api/admin/memory/reembed/start')
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({ started: true })

    const again = await request(app, 'POST', '/api/admin/memory/reembed/start')
    expect(again.status).toBe(409)
    expect(await again.json()).toEqual({ detail: tr('api.admin.reembed_running') })

    await gated.entered
    const running = await snapshot(app)
    expect(running.job.state).toBe('running')
    expect(running.job.phase).toBe('reembedding_memories')

    gated.release()
    const completed = await waitForState(app, 'completed')
    expect(completed.needs_migration).toBe(false)
    expect(completed.collections.map((collection) => collection.status)).toEqual([
      'compatible',
      'compatible',
    ])
    expect(completed.job).toMatchObject({
      state: 'completed',
      phase: 'completed',
      memories_total: 2,
      memories_processed: 2,
      graph_total: 1,
      graph_processed: 1,
      error: null,
    })
    expect(completed.job.backups_created).toHaveLength(2)
    expect(completed.backups.map((backup) => backup.name).sort()).toEqual(
      completed.job.backups_created.slice().sort(),
    )
    expect(completed.backups.every((backup) => backup.record_count > 0)).toBe(true)
    expect(chroma.collection('memories')?.dimension).toBe(DIM)
    expect(chroma.collection('graph_edges')?.dimension).toBe(DIM)
    expect(chroma.listNames().filter((name) => name.includes('__backup_'))).toHaveLength(2)
  })

  it('cancels an in-flight run and leaves the original collections intact', async () => {
    const aborting = abortingEmbedder()
    const { chroma, app } = await boot(aborting.embedder)

    const started = await request(app, 'POST', '/api/admin/memory/reembed/start')
    expect(started.status).toBe(202)
    await aborting.entered

    const cleanupWhileRunning = await request(
      app,
      'POST',
      '/api/admin/memory/reembed/backups/cleanup',
      { confirm_name: 'Lumen' },
    )
    expect(cleanupWhileRunning.status).toBe(409)
    expect(await cleanupWhileRunning.json()).toEqual({
      detail: tr('api.admin.reembed_cleanup_while_running'),
    })

    const cancelled = await request(app, 'POST', '/api/admin/memory/reembed/cancel')
    expect(cancelled.status).toBe(200)
    expect(await cancelled.json()).toMatchObject({ cancelled: true })

    const done = await waitForState(app, 'cancelled')
    expect(done.backups).toEqual([])
    expect(done.job.error).toContain('cancelled')
    expect(chroma.collection('memories')?.dimension).toBe(LEGACY_DIM)
    expect(chroma.collection('memories')?.items.has('m1')).toBe(true)
    expect(chroma.listNames().some((name) => name.includes('__reembed_'))).toBe(false)

    const cancelAgain = await request(app, 'POST', '/api/admin/memory/reembed/cancel')
    expect(cancelAgain.status).toBe(409)
    expect(await cancelAgain.json()).toEqual({ detail: tr('api.admin.reembed_not_running') })
  })

  it('validates confirmation, refuses cleanup while running, and deletes confirmed backups', async () => {
    const gated = gatedEmbedder()
    const { chroma, app } = await boot(gated.embedder)

    expect((await request(app, 'POST', '/api/admin/memory/reembed/start')).status).toBe(202)
    await gated.entered
    const whileRunning = await request(app, 'POST', '/api/admin/memory/reembed/backups/cleanup', {
      confirm_name: 'Lumen',
    })
    expect(whileRunning.status).toBe(409)

    gated.release()
    const completed = await waitForState(app, 'completed')
    const backups = completed.job.backups_created.slice().sort()
    expect(backups).toHaveLength(2)

    const expectedConfirmation = tr('api.admin.confirm_name', { name: 'Lumen' })
    const missing = await request(app, 'POST', '/api/admin/memory/reembed/backups/cleanup', {})
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ detail: expectedConfirmation })

    const wrong = await request(app, 'POST', '/api/admin/memory/reembed/backups/cleanup', {
      confirm_name: 'Nova',
    })
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toEqual({ detail: expectedConfirmation })

    const deleted = await request(app, 'POST', '/api/admin/memory/reembed/backups/cleanup', {
      confirm_name: 'Lumen',
    })
    expect(deleted.status).toBe(200)
    const deletedBody = (await deleted.json()) as {
      deleted: string[]
      failed: Array<{ name: string; error: string }>
    }
    expect(deletedBody.deleted.slice().sort()).toEqual(backups)
    expect(deletedBody.failed).toEqual([])
    expect(chroma.listNames().filter((name) => name.includes('__backup_'))).toEqual([])

    const after = await snapshot(app)
    expect(after.backups).toEqual([])
    expect(after.job.backups_created).toEqual([])

    const audit = (await (await request(app, 'GET', '/api/admin/audit?limit=50')).json()) as {
      entries: Array<{ action: string; result: string; detail: string }>
    }
    expect(
      audit.entries.some(
        (entry) => entry.action === 'memory.reembed.start' && entry.result === 'ok',
      ),
    ).toBe(true)
    expect(
      audit.entries.some(
        (entry) =>
          entry.action === 'memory.reembed.cleanup_backups' &&
          entry.detail === 'deleted=2,failed=0',
      ),
    ).toBe(true)
  })
})
