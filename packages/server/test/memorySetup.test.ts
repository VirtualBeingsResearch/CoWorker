import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, loadConfig, resetLogging } from '@coworker/core'
import { tr, withLocale } from '@coworker/i18n'
import {
  idleMemoryMigrationProgress,
  type MemoryIndexRepairReport,
  type MemoryMigrationProgress,
} from '@coworker/memory'
import {
  createEmbedder,
  createMemoryStore,
  createRuntimeFromConfig,
  legacyChromaDbPath,
  MemoryIndexRepairJob,
  MemoryMigrationCoordinator,
  pinLegacyMemoryBackend,
  probeChromaEndpoint,
  reportChromaWarning,
  reportMemoryIndexRepair,
  resolveEmbedderKind,
  resolveMemoryBackend,
  runConfigCheck,
} from '../src/index.js'

function makeDataDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-backend-'))
}

/** Resolves once `done` holds, or rejects after a few seconds. */
async function settle(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * Just enough of Chroma's v2 API over HTTP for a runtime on the mem0 backend:
 * one record in `memories` that its vector index cannot resolve, which is
 * what a repair is for. `hold()` parks the record listing, the first request
 * a repair makes, until `release()`.
 */
async function startLosingChroma(): Promise<{
  url: string
  hold: () => void
  /** Requests that have not been answered yet. */
  waiting: () => number
  release: () => Promise<void>
  close: () => Promise<void>
}> {
  let lost = true
  // Null while requests are answered at once; otherwise the answers waiting for `release()`.
  let parked: Array<() => void> | null = null
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body =
        chunks.length > 0
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {}
      const send = (status: number, value: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      const url = req.url ?? ''
      if (url.endsWith('/heartbeat')) return send(200, {})
      if (url.endsWith('/collections')) {
        return send(200, { id: `col-${String(body['name'])}`, name: body['name'], dimension: 4 })
      }
      if (url.includes('/collections/col-memories_lexical/')) return send(200, 0)
      if (url.endsWith('/count')) return send(200, 1)
      const unresolved = (): void =>
        send(500, {
          error: 'InternalError',
          message: 'Error executing plan: Internal error: Error finding id',
        })
      const answer = (): void => {
        const include = body['include'] as string[] | undefined
        if (include?.includes('embeddings')) {
          // Asked for the stored vectors, a record the vector index lacks fails the request.
          return lost
            ? unresolved()
            : send(200, { ids: ['lost-1'], embeddings: [[0.1, 0.2, 0.3, 0.4]] })
        }
        send(200, {
          ids: ['lost-1'],
          documents: include?.length === 0 ? null : ['Lost memory'],
          metadatas: include?.length === 0 ? null : [{ data: 'Lost memory', user_id: 'agent' }],
        })
      }
      if (url.endsWith('/get')) {
        if (parked) parked.push(answer)
        else answer()
        return
      }
      if (url.endsWith('/query')) {
        return lost
          ? send(500, {
              error: 'InternalError',
              message: 'Error executing plan: Internal error: Error finding id',
            })
          : send(200, { ids: [['lost-1']] })
      }
      if (url.endsWith('/upsert')) {
        lost = false
        return send(200, {})
      }
      send(404, {})
    })().catch(() => res.end())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    hold: () => {
      parked = []
    },
    /** Requests that have not been answered yet. */
    waiting: () => parked?.length ?? 0,
    release: async () => {
      const waiting = parked ?? []
      parked = null
      for (const answer of waiting) answer()
      // Let the released responses reach the client before the server goes away.
      await new Promise((resolve) => setTimeout(resolve, 20))
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/**
 * A tiny HTTP server for the two things the migration probe touches: Chroma's
 * heartbeat and an OpenAI-compatible `/embeddings` endpoint. A null embedding
 * answers the embedding request with a failure, like a broken model server.
 */
async function startProbeServer(
  options: { heartbeat?: number; embedding?: number[] | null } = {},
): Promise<{ url: string; calls: () => number; close: () => Promise<void> }> {
  let calls = 0
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.endsWith('/heartbeat')) {
      res.writeHead(options.heartbeat ?? 200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    if (url.endsWith('/embeddings')) {
      calls += 1
      const embedding = options.embedding ?? null
      if (!embedding) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'model unavailable' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ index: 0, embedding }] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    calls: () => calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** A data directory as a Python instance on its default mem0 backend left it. */
function seedLegacyChroma(dataDir: string): string {
  const dbPath = legacyChromaDbPath(loadConfig({ COWORKER_DATA_DIR: dataDir }))
  mkdirSync(path.dirname(dbPath), { recursive: true })
  writeFileSync(dbPath, 'legacy chroma database')
  return dbPath
}

describe('memory backend resolution on upgrade', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults to the file backend when nothing configures a backend and no Chroma data exists', () => {
    const config = loadConfig({ COWORKER_DATA_DIR: makeDataDir() })
    dirs.push(config.dataDir)
    expect(resolveMemoryBackend(config, {}, {})).toEqual({ backend: 'file', source: 'default' })
  })

  it('keeps mem0 for an instance that ran on the Python default and wrote Chroma memories', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    expect(resolveMemoryBackend(config, {}, {})).toEqual({
      backend: 'mem0',
      source: 'legacy-upgrade',
    })
  })

  it('never overrides an explicit backend from the environment or the admin configuration', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const configFile = path.join(dataDir, 'admin_config.json')

    const fromEnv = loadConfig({ COWORKER_DATA_DIR: dataDir, MEMORY__BACKEND: 'file' })
    expect(resolveMemoryBackend(fromEnv, {}, { MEMORY__BACKEND: 'file' })).toEqual({
      backend: 'file',
      source: 'env',
    })
    const fromDefaultEnv = loadConfig({ COWORKER_DATA_DIR: dataDir })
    expect(resolveMemoryBackend(fromDefaultEnv, {}, { MEMORY_DEFAULT_BACKEND: 'file' })).toEqual({
      backend: 'file',
      source: 'env',
    })
    const fromAdmin = loadConfig({ COWORKER_DATA_DIR: dataDir })
    fromAdmin.admin.configFile = configFile
    expect(resolveMemoryBackend(fromAdmin, { memory: { backend: 'file' } }, {})).toEqual({
      backend: 'file',
      source: 'admin',
    })
  })

  it('writes mem0 as an explicit admin override once, preserving other overrides', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const configFile = path.join(dataDir, 'admin_config.json')
    writeFileSync(
      configFile,
      JSON.stringify({ api: { port: 9000 }, memory: { tree_enabled: false } }, null, 2),
      'utf8',
    )
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir, ADMIN__CONFIG_FILE: configFile })

    const notices: string[] = []
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m))).toEqual({
      backend: 'mem0',
      source: 'admin',
    })
    const stored = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({
      api: { port: 9000 },
      memory: { tree_enabled: false, backend: 'mem0' },
    })
    expect(notices).toHaveLength(1)

    // Once explicit, the choice no longer depends on the leftover database.
    rmSync(legacyChromaDbPath(config))
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m))).toEqual({
      backend: 'mem0',
      source: 'admin',
    })
    expect(notices).toHaveLength(1)
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual(stored)
  })

  it('leaves the admin configuration untouched for explicit or file-backed instances', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    const notices: string[] = []
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m)).backend).toBe('file')
    expect(existsSync(config.admin.configFile)).toBe(false)

    seedLegacyChroma(dataDir)
    const explicit = loadConfig({ COWORKER_DATA_DIR: dataDir, MEMORY__BACKEND: 'file' })
    expect(
      pinLegacyMemoryBackend(explicit, { MEMORY__BACKEND: 'file' }, (m) => notices.push(m)).backend,
    ).toBe('file')
    expect(existsSync(explicit.admin.configFile)).toBe(false)
    expect(notices).toEqual([])
  })

  it('reports the resolved backend from --check without writing anything', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    config.admin.configFile = path.join(dataDir, 'admin_config.json')
    expect(runConfigCheck(config).storeName).toBe('file')

    seedLegacyChroma(dataDir)
    // The mem0 backend needs the Chroma CLI. With no interpreter reachable,
    // --check explains the absence instead of starting anything, and stays
    // read-only.
    const previousCwd = process.cwd()
    vi.stubEnv('PATH', '')
    // The lookup also accepts /opt/venv, where the container images and the Dev
    // Container keep Chroma. Its absence can only be staged where that copy is
    // not configured.
    const absenceStaged =
      process.platform !== 'win32' &&
      !process.env['COWORKER_CHROMA_BIN'] &&
      !existsSync('/opt/venv/bin/chroma')
    try {
      process.chdir(dataDir)
      if (absenceStaged) expect(() => runConfigCheck(config)).toThrow(/Chroma/i)
    } finally {
      process.chdir(previousCwd)
      vi.unstubAllEnvs()
    }
    expect(existsSync(config.admin.configFile)).toBe(false)
  })

  it('builds the configured embedder without starting a runtime', () => {
    const local = loadConfig({ MEMORY_DEFAULT_BACKEND: 'mem0' })
    expect(createEmbedder(local, {}).name).toBe('local')
    const remote = loadConfig({
      MEMORY__EMBEDDER: 'openai_compat',
      MEMORY__EMBED_BASE_URL: 'http://tei.invalid/v1',
      MEMORY__EMBED_MODEL: 'demo-embedding',
    })
    expect(createEmbedder(remote, {}).name).toBe('openai_compat')
    expect(createEmbedder(loadConfig({}), {}).name).toBe('noop')
    // A pinned legacy instance reports the mem0 backend through the effective
    // configuration, so it also gets the local embedder.
    expect(createEmbedder(loadConfig({}), { backend: 'mem0' }).name).toBe('local')
    expect(resolveEmbedderKind(loadConfig({}), 'mem0')).toBe('local')
    expect(resolveEmbedderKind(loadConfig({ MEMORY__EMBEDDER: 'noop' }), 'mem0')).toBe('noop')
  })

  it('hands the runtime logger to the file store, so a skipped memory file is reported', async () => {
    const config = loadConfig({ COWORKER_DATA_DIR: makeDataDir() })
    dirs.push(config.dataDir)
    // A file in the long-term directory that is not a memory record is skipped on load.
    const longTerm = path.join(config.memory.chromaDataPath, 'long_term')
    mkdirSync(longTerm, { recursive: true })
    writeFileSync(path.join(longTerm, 'broken.json'), '{not json', 'utf8')
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    try {
      const { store } = await createMemoryStore(config, {})
      await store.init()
      // The store reports under the runtime's `memory` scope, as a warning.
      expect(
        consoleLines.filter((line) => line.includes('Skipping unreadable memory file')),
      ).toEqual([
        expect.stringMatching(
          /^(\d{2}:){2}\d{2} \| WARNING +\| \[memory\] Skipping unreadable memory file: .*broken\.json$/,
        ),
      ])
    } finally {
      resetLogging()
    }
  })
})

describe('memory index repair job', () => {
  it('starts without waiting, runs once at a time, and stops a run in flight', async () => {
    let began!: () => void
    let release!: () => void
    const signals: AbortSignal[] = []
    let runs = 0
    const job = new MemoryIndexRepairJob(
      (signal) =>
        new Promise<void>((resolve) => {
          runs += 1
          signals.push(signal)
          began()
          release = resolve
        }),
    )

    expect(job.start()).toBe(true)
    expect(job.running).toBe(true)
    await new Promise<void>((resolve) => (began = resolve))
    // A run already going is not started a second time.
    expect(job.start()).toBe(false)
    expect(runs).toBe(1)

    let stopped = false
    const stopping = job.stop().then(() => (stopped = true))
    await settle(() => signals[0]!.aborted)
    // The run was told to stop, and stopping waits for it to let go.
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(job.running).toBe(false)
    await job.stop()
  })

  it('keeps a failing repair from taking the process down', async () => {
    const job = new MemoryIndexRepairJob(async () => {
      throw new Error('late failure')
    })
    expect(job.start()).toBe(true)
    await settle(() => !job.running)
    await job.stop()
    expect(job.running).toBe(false)
  })

  it('does nothing when the repair is switched off', async () => {
    let runs = 0
    const job = new MemoryIndexRepairJob(async () => void (runs += 1), { enabled: false })
    expect(job.start()).toBe(false)
    expect(job.running).toBe(false)
    await job.stop()
    expect(runs).toBe(0)
  })
})

describe('memory migration coordinator', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function captureLog() {
    const lines: Array<{ level: 'info' | 'warn'; message: string }> = []
    return {
      lines,
      log: {
        info: (message: string) => lines.push({ level: 'info', message }),
        warn: (message: string) => lines.push({ level: 'warn', message }),
      },
    }
  }

  function completedProgress(): MemoryMigrationProgress {
    return {
      ...idleMemoryMigrationProgress(),
      state: 'completed',
      phase: 'completed',
      finishedAt: new Date().toISOString(),
      totalRecords: 3,
      processedRecords: 3,
      memoriesTotal: 2,
      memoriesProcessed: 2,
      graphTotal: 1,
      graphProcessed: 1,
      deltaReconciled: 3,
    }
  }

  function cancelledProgress(): MemoryMigrationProgress {
    return {
      ...idleMemoryMigrationProgress(),
      state: 'cancelled',
      phase: 'cancelled',
      finishedAt: new Date().toISOString(),
      error: 'Memory migration cancelled',
    }
  }

  function coordinator(memory: object, extra: Record<string, unknown> = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-migration-'))
    dirs.push(dataDir)
    return new MemoryMigrationCoordinator({
      // The coordinator only needs the engine surface, not a live store.
      memory: memory as never,
      config: loadConfig({ COWORKER_DATA_DIR: dataDir }),
      memoryDbPath: dataDir,
      managedChromaHolder: { current: null },
      ...extra,
    })
  }

  it('runs beforeStart first, prevents a double start, and reports completion', async () => {
    const order: string[] = []
    const { lines, log } = captureLog()
    let release!: () => void
    let progress = idleMemoryMigrationProgress()
    const memory = {
      storeName: 'chroma',
      embedderName: 'local',
      getEmbedderDescriptor: () => ({
        kind: 'local',
        model: 'model-b',
        dimension: 4,
        fingerprint: 'local:model-b',
      }),
      getMigrationProgress: () => progress,
      migrateOnline: async () => {
        order.push('run')
        await new Promise<void>((resolve) => {
          release = resolve
        })
        progress = completedProgress()
        return progress
      },
    }
    const job = coordinator(memory, {
      beforeStart: async () => {
        order.push('beforeStart')
      },
      logger: log,
    })

    expect(job.start()).toMatchObject({ started: true })
    expect(job.running).toBe(true)
    // A migration already going is not started a second time.
    expect(job.start()).toMatchObject({ started: false, reason: 'running' })
    await settle(() => order.includes('run'))
    expect(order).toEqual(['beforeStart', 'run'])
    expect(lines[0]).toEqual({
      level: 'info',
      message: tr('system.memory_migration_started', {
        source: 'mem0',
        target: 'mem0',
        fingerprint: 'local:model-b',
      }),
    })

    release()
    await job.wait()
    expect(lines.at(-1)).toEqual({
      level: 'info',
      message: tr('system.memory_migration_completed', {
        source: 'mem0',
        target: 'mem0',
        memories: 2,
        graph: 1,
        delta: 3,
        backups: 0,
      }),
    })
    await job.stop()
  })

  it('cancels an in-flight run and stop waits for it', async () => {
    const { lines, log } = captureLog()
    const signals: AbortSignal[] = []
    let began!: () => void
    const memory = {
      storeName: 'chroma',
      embedderName: 'local',
      getEmbedderDescriptor: () => ({
        kind: 'local',
        model: 'model-b',
        dimension: 4,
        fingerprint: 'local:model-b',
      }),
      getMigrationProgress: cancelProgress,
      migrateOnline: async ({ signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        began()
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return cancelledProgress()
      },
    }
    function cancelProgress(): MemoryMigrationProgress {
      return cancelledProgress()
    }
    const job = coordinator(memory, { logger: log })

    expect(job.start()).toMatchObject({ started: true })
    await new Promise<void>((resolve) => {
      began = resolve
    })
    expect(job.cancel()).toBe(true)
    await job.wait()
    expect(signals[0]?.aborted).toBe(true)
    expect(lines.at(-1)).toEqual({
      level: 'info',
      message: tr('system.memory_migration_cancelled'),
    })
    // Nothing is running any more, so there is nothing to cancel.
    expect(job.cancel()).toBe(false)

    let stopBegan!: () => void
    const stopJob = coordinator(
      {
        storeName: 'chroma',
        embedderName: 'local',
        getEmbedderDescriptor: () => ({
          kind: 'local',
          model: 'model-b',
          dimension: 4,
          fingerprint: 'local:model-b',
        }),
        getMigrationProgress: cancelProgress,
        migrateOnline: async ({ signal }: { signal: AbortSignal }) => {
          stopBegan()
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return cancelledProgress()
        },
      },
      { logger: log },
    )
    expect(stopJob.start()).toMatchObject({ started: true })
    await new Promise<void>((resolve) => {
      stopBegan = resolve
    })
    await stopJob.stop()
    expect(stopJob.running).toBe(false)
  })

  it('logs a rejected run instead of letting it become an unhandled rejection', async () => {
    const { lines, log } = captureLog()
    const job = coordinator(
      {
        storeName: 'chroma',
        embedderName: 'local',
        getEmbedderDescriptor: () => ({
          kind: 'local',
          model: 'model-b',
          dimension: 4,
          fingerprint: 'local:model-b',
        }),
        getMigrationProgress: () => idleMemoryMigrationProgress(),
        migrateOnline: async () => {
          throw new Error('embedder endpoint is down')
        },
      },
      { logger: log },
    )

    expect(job.start()).toMatchObject({ started: true })
    await job.wait()
    expect(lines).toEqual([
      {
        level: 'info',
        message: tr('system.memory_migration_started', {
          source: 'mem0',
          target: 'mem0',
          fingerprint: 'local:model-b',
        }),
      },
      {
        level: 'warn',
        message: tr('system.memory_migration_failed', { error: 'embedder endpoint is down' }),
      },
    ])
  })

  it('refuses unsupported and invalid targets without starting a run', () => {
    const unsupportedSame = coordinator({
      storeName: 'file',
      embedderName: 'noop',
      migrateOnline: async () => idleMemoryMigrationProgress(),
    })
    expect(unsupportedSame.start({ targetBackend: 'file' })).toMatchObject({
      started: false,
      reason: 'unsupported',
    })

    const unsupportedCapability = coordinator({ storeName: 'memory', embedderName: 'noop' })
    expect(unsupportedCapability.start({ targetBackend: 'mem0' })).toMatchObject({
      started: false,
      reason: 'unsupported',
    })

    const invalid = coordinator({
      storeName: 'chroma',
      embedderName: 'local',
      migrateOnline: async () => idleMemoryMigrationProgress(),
    })
    expect(invalid.start({ targetBackend: 'disk' as never })).toMatchObject({
      started: false,
      reason: 'invalid_target',
    })
    expect(invalid.start({ embedder: { kind: 'remote' as never } })).toMatchObject({
      started: false,
      reason: 'invalid_target',
    })
    expect(invalid.running).toBe(false)
  })

  it('inspects the store and always lists directory backups beside it', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-migration-inspect-'))
    dirs.push(dataDir)
    mkdirSync(path.join(dataDir, 'long_term__backup_old'))
    mkdirSync(path.join(dataDir, 'chroma__backup_old'))
    let probed = false
    const chroma = await startProbeServer()
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir, MEMORY__EMBEDDER: 'noop' })
    config.memory.chromaUrl = chroma.url
    const job = new MemoryMigrationCoordinator({
      memory: {
        storeName: 'file',
        embedderName: 'noop',
        getEmbedderDescriptor: () => ({
          kind: 'noop',
          model: null,
          dimension: null,
          fingerprint: 'noop',
        }),
        inspectMigrationStatus: async ({ probe }: { probe?: boolean } = {}) => {
          probed = probe === true
          return {
            storeName: 'file',
            currentEmbedder: {
              kind: 'noop',
              model: null,
              dimension: null,
              fingerprint: 'noop',
            },
            needsReembed: false,
            canReembed: false,
            collections: [],
            backups: [],
            stagingLeftovers: ['long_term__migrate_old'],
            job: idleMemoryMigrationProgress(),
          }
        },
        getMigrationProgress: () => idleMemoryMigrationProgress(),
      },
      config,
      memoryDbPath: dataDir,
      managedChromaHolder: { current: null },
    })

    try {
      const staticStatus = await job.inspect()
      expect(staticStatus.chromaAvailable).toBe(true)
      const status = await job.inspect({ probe: true })
      expect(probed).toBe(true)
      expect(status.currentBackend).toBe('file')
      expect(status.chromaAvailable).toBe(true)
      expect(status.stagingLeftovers).toEqual(['long_term__migrate_old'])
      expect(status.backups.map((backup) => backup.name).sort()).toEqual([
        'chroma__backup_old',
        'long_term__backup_old',
      ])
    } finally {
      await chroma.close()
    }
  })

  /** The engine surface a file-backed runtime exposes to the coordinator. */
  function fileMemory(): object {
    return {
      storeName: 'file',
      embedderName: 'noop',
      getEmbedderDescriptor: () => ({
        kind: 'noop',
        model: null,
        dimension: null,
        fingerprint: 'noop',
      }),
      inspectMigrationStatus: async () => ({
        storeName: 'file',
        currentEmbedder: {
          kind: 'noop',
          model: null,
          dimension: null,
          fingerprint: 'noop',
        },
        needsReembed: false,
        canReembed: false,
        collections: [],
        backups: [],
        stagingLeftovers: [],
        job: idleMemoryMigrationProgress(),
      }),
      getMigrationProgress: () => idleMemoryMigrationProgress(),
    }
  }

  it('probes an external Chroma endpoint instead of trusting its URL', async () => {
    const healthy = await startProbeServer()
    try {
      await expect(probeChromaEndpoint(healthy.url)).resolves.toBeNull()
    } finally {
      await healthy.close()
    }

    const unreachable = await probeChromaEndpoint(healthy.url, { timeoutMs: 300 })
    expect(unreachable).toBeTruthy()
    expect(unreachable).toContain(healthy.url)

    const unhealthy = await startProbeServer({ heartbeat: 500 })
    try {
      expect(await probeChromaEndpoint(unhealthy.url)).toBeTruthy()
    } finally {
      await unhealthy.close()
    }
  })

  it('probes the target embedding model through the same path normal use takes', async () => {
    const chroma = await startProbeServer()
    const embed = await startProbeServer({ embedding: [1, 0, 0, 0] })
    const config = loadConfig({
      COWORKER_DATA_DIR: makeDataDir(),
      MEMORY__BACKEND: 'file',
      MEMORY__CHROMA_URL: chroma.url,
      MEMORY__EMBEDDER: 'openai_compat',
      MEMORY__EMBED_BASE_URL: `${embed.url}/v1`,
      MEMORY__EMBED_MODEL: 'probe-model',
    })
    try {
      const job = coordinator(fileMemory(), { config })
      const plain = await job.inspect()
      expect(plain.chromaAvailable).toBe(true)
      expect(embed.calls()).toBe(0)

      const probed = await job.inspect({ probe: true })
      expect(probed.chromaAvailable).toBe(true)
      expect(embed.calls()).toBe(1)
    } finally {
      await embed.close()
      await chroma.close()
    }
  })

  it('reports an unavailable target embedding model as the target reason', async () => {
    const chroma = await startProbeServer()
    const embed = await startProbeServer({ embedding: null })
    const config = loadConfig({
      COWORKER_DATA_DIR: makeDataDir(),
      MEMORY__BACKEND: 'file',
      MEMORY__CHROMA_URL: chroma.url,
      MEMORY__EMBEDDER: 'openai_compat',
      MEMORY__EMBED_BASE_URL: `${embed.url}/v1`,
      MEMORY__EMBED_MODEL: 'probe-model',
    })
    try {
      const job = coordinator(fileMemory(), { config })
      const probed = await job.inspect({ probe: true })
      expect(probed.chromaAvailable).toBe(false)
      expect(probed.chromaUnavailableReason).toBeTruthy()
      // Chroma answered, so the reason must come from the model probe.
      expect(probed.chromaUnavailableReason).not.toContain(chroma.url)
      expect(embed.calls()).toBe(1)
    } finally {
      await embed.close()
      await chroma.close()
    }
  })

  it('cleans directory backups and refuses cleanup while a run is in flight', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-migration-cleanup-'))
    dirs.push(dataDir)
    mkdirSync(path.join(dataDir, 'long_term__backup_a'))
    mkdirSync(path.join(dataDir, 'entities__backup_a'))
    mkdirSync(path.join(dataDir, 'chroma__backup_b'))
    let release!: () => void
    let began!: () => void
    let progress = idleMemoryMigrationProgress()
    const memory = {
      storeName: 'chroma',
      embedderName: 'local',
      getEmbedderDescriptor: () => ({
        kind: 'local',
        model: 'model-b',
        dimension: 4,
        fingerprint: 'local:model-b',
      }),
      getMigrationProgress: () => progress,
      migrateOnline: async () => {
        began()
        await new Promise<void>((resolve) => {
          release = resolve
        })
        progress = completedProgress()
        return progress
      },
      cleanupBackups: async ({ names }: { names?: string[] } = {}) =>
        names && !names.includes('chroma_collection:memories__backup_c')
          ? { deleted: [], failed: [] }
          : { deleted: ['chroma_collection:memories__backup_c'], failed: [] },
    }
    const job = new MemoryMigrationCoordinator({
      memory,
      config: loadConfig({ COWORKER_DATA_DIR: dataDir }),
      memoryDbPath: dataDir,
      managedChromaHolder: { current: null },
    })

    expect(job.start()).toMatchObject({ started: true })
    await new Promise<void>((resolve) => {
      began = resolve
    })
    expect(await job.cleanupBackups()).toMatchObject({ refused: 'running', deleted: [] })
    release()
    await job.wait()

    const result = await job.cleanupBackups({
      names: ['long_term__backup_a', 'chroma__backup_b'],
    })
    expect(result.refused).toBeUndefined()
    expect(result.deleted.sort()).toEqual(['chroma__backup_b', 'long_term__backup_a'])
    expect(result.failed).toEqual([])
    expect(existsSync(path.join(dataDir, 'entities__backup_a'))).toBe(true)
    expect(existsSync(path.join(dataDir, 'long_term__backup_a'))).toBe(false)

    // Without a selection, every known kind is removed once, without duplicates.
    const all = await job.cleanupBackups()
    expect(all.deleted.sort()).toEqual([
      'chroma_collection:memories__backup_c',
      'entities__backup_a',
    ])
    expect(new Set(all.deleted).size).toBe(all.deleted.length)
  })
})

describe('memory index repair reports', () => {
  function capture() {
    const lines: Array<{ level: 'info' | 'warn'; message: string }> = []
    return {
      lines,
      log: {
        info: (message: string) => lines.push({ level: 'info', message }),
        warn: (message: string) => lines.push({ level: 'warn', message }),
      },
    }
  }

  it('reports a repaired collection as news and a healthy one not at all', () => {
    const { lines, log } = capture()
    reportMemoryIndexRepair(log, { collection: 'memories', orphans: 0, repaired: 0 })
    expect(lines).toEqual([])
    reportMemoryIndexRepair(log, { collection: 'memories', orphans: 3, repaired: 3 })
    expect(lines).toEqual([
      {
        level: 'info',
        message: tr('system.chroma_index_repaired', { collection: 'memories', count: 3 }),
      },
    ])
  })

  it('warns in both languages about what could not be repaired, and why', () => {
    const report: MemoryIndexRepairReport = {
      collection: 'memories',
      orphans: 5,
      repaired: 2,
      problem: 'failed',
      detail: 'Chroma HTTP 503 (http://chroma.test/x): busy',
    }
    const english = capture()
    const chinese = capture()
    withLocale('en', () => reportMemoryIndexRepair(english.log, report))
    withLocale('zh-CN', () => reportMemoryIndexRepair(chinese.log, report))
    expect(english.lines).toEqual([
      {
        level: 'warn',
        message:
          'The Chroma vector index is missing 5 memories in collection memories and 2 of them were written again; ' +
          'the rest were left as they are because a request while writing them again failed: Chroma HTTP 503 (http://chroma.test/x): busy',
      },
    ])
    expect(chinese.lines).toEqual([
      {
        level: 'warn',
        message:
          'Chroma 向量索引缺少 memories 集合中的 5 条记忆，已补写 2 条，其余保持原状：补写过程中的请求失败: Chroma HTTP 503 (http://chroma.test/x): busy',
      },
    ])
  })

  it.each(['en', 'zh-CN'] as const)('names every other reason in %s', (locale) => {
    const { lines, log } = capture()
    const reasons = {
      embed_unavailable: 'system.chroma_index_repair_embed_unavailable',
      dimension_mismatch: 'system.chroma_index_repair_dimension_mismatch',
      write_ignored: 'system.chroma_index_repair_write_ignored',
    } as const
    const problems = Object.keys(reasons) as Array<keyof typeof reasons>
    withLocale(locale, () => {
      for (const problem of problems) {
        reportMemoryIndexRepair(log, {
          collection: 'memories',
          orphans: 2,
          repaired: 0,
          problem,
        })
      }
    })
    const reasonTexts = problems.map((problem) => withLocale(locale, () => tr(reasons[problem])))
    expect(lines.map((line) => line.level)).toEqual(['warn', 'warn', 'warn'])
    lines.forEach((line, idx) => {
      expect(line.message).toContain(reasonTexts[idx])
      expect(line.message).not.toContain('{{')
    })
    // The same line says which collection, and how many are still missing.
    expect(lines[0]!.message).toContain('memories')
    expect(lines[0]!.message).toContain('2')
    // Written and still not indexed reads as that, not as a failed request.
    expect(lines[2]!.message).toBe(
      locale === 'en'
        ? 'The Chroma vector index is missing 2 memories in collection memories and 0 of them were written again; the rest were left as they are because the vector index did not take in the records written to it'
        : 'Chroma 向量索引缺少 memories 集合中的 2 条记忆，已补写 0 条，其余保持原状：向量索引没有接收写入的记录',
    )
  })

  it('warns in both languages when the index could not be checked', () => {
    const english = capture()
    const chinese = capture()
    withLocale('en', () => {
      reportMemoryIndexRepair(english.log, {
        collection: 'memories',
        orphans: 0,
        repaired: 0,
        problem: 'scan_failed',
        detail: 'Chroma HTTP 400 (http://chroma.test/x): nope',
      })
      reportMemoryIndexRepair(english.log, {
        collection: 'memories',
        orphans: 0,
        repaired: 0,
        problem: 'unsupported_server',
      })
    })
    withLocale('zh-CN', () => {
      reportMemoryIndexRepair(chinese.log, {
        collection: 'memories',
        orphans: 0,
        repaired: 0,
        problem: 'scan_failed',
        detail: 'Chroma HTTP 400 (http://chroma.test/x): nope',
      })
      reportMemoryIndexRepair(chinese.log, {
        collection: 'memories',
        orphans: 0,
        repaired: 0,
        problem: 'unsupported_server',
      })
    })
    expect(english.lines).toEqual([
      {
        level: 'warn',
        message:
          'The Chroma vector index of collection memories could not be checked: Chroma HTTP 400 (http://chroma.test/x): nope',
      },
      {
        level: 'warn',
        message:
          'The Chroma server is older than version 1.5 and does not report what its collections hold, so their vector indexes were not checked; upgrade the server to have lost memories repaired',
      },
    ])
    expect(chinese.lines).toEqual([
      {
        level: 'warn',
        message:
          '无法检查 Chroma 集合 memories 的向量索引：Chroma HTTP 400 (http://chroma.test/x): nope',
      },
      {
        level: 'warn',
        message:
          'Chroma 服务端版本低于 1.5，不报告集合的内容信息，未检查其向量索引；升级服务端后丢失的记忆会被自动补写',
      },
    ])
  })
})

describe('memory index repair at start-up', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
    resetLogging()
  })

  /** A mem0-backed instance on the given Chroma; closing it twice is harmless. */
  async function boot(chromaUrl: string, env: NodeJS.ProcessEnv = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-index-repair-'))
    cleanups.push(async () => rmSync(dataDir, { recursive: true, force: true }))
    const config = loadConfig({
      COWORKER_DATA_DIR: dataDir,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'mem0',
      // A repair that finds something would need vectors; without any it reports why.
      MEMORY__EMBEDDER: 'noop',
      MEMORY__CHROMA_URL: chromaUrl,
      ...env,
    })
    const booted = await createRuntimeFromConfig(config, { onRestartRequested: () => {} })
    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      await booted.close()
    }
    cleanups.push(close)
    // The runtime configures its own logging, so its lines are read back from the file.
    const logFile = path.join(dataDir, 'logs', 'coworker.log')
    return { ...booted, close, logFile }
  }

  it('runs beside the instance once started, and reports through the memory log', async () => {
    const chroma = await startLosingChroma()
    cleanups.push(chroma.close)
    const booted = await boot(chroma.url)

    // Bringing the instance up neither runs the repair nor waits for it.
    expect(booted.memoryIndexRepair.running).toBe(false)
    expect(booted.memoryIndexRepair.start()).toBe(true)
    await settle(() => !booted.memoryIndexRepair.running)
    // The report is in the language the instance runs in.
    const expected = tr('system.chroma_index_repair_incomplete', {
      collection: 'memories',
      count: 1,
      repaired: 0,
      reason: tr('system.chroma_index_repair_embed_unavailable'),
    })
    await booted.close()
    const logged = readFileSync(booted.logFile, 'utf8')
    expect(logged.split(expected)).toHaveLength(2)
  })

  it('closes without waiting for a repair that is still checking the index', async () => {
    const chroma = await startLosingChroma()
    cleanups.push(chroma.close)
    chroma.hold()
    const booted = await boot(chroma.url)

    expect(booted.memoryIndexRepair.start()).toBe(true)
    await settle(() => chroma.waiting() > 0)
    // The repair is parked inside its first request; closing cancels it.
    const closedAt = Date.now()
    await booted.close()
    expect(Date.now() - closedAt).toBeLessThan(4_000)
    expect(booted.memoryIndexRepair.running).toBe(false)
    await chroma.release()
  })

  it('is switched off by MEMORY__CHROMA_AUTOFIX=false', async () => {
    const chroma = await startLosingChroma()
    cleanups.push(chroma.close)
    const booted = await boot(chroma.url, { MEMORY__CHROMA_AUTOFIX: 'false' })
    expect(booted.memoryIndexRepair.start()).toBe(false)
    expect(booted.memoryIndexRepair.running).toBe(false)
  })
})

describe('memory store warnings', () => {
  function captureLines() {
    const lines: Array<{ level: 'info' | 'warn'; message: string }> = []
    return {
      lines,
      log: {
        info: (message: string) => lines.push({ level: 'info', message }),
        warn: (message: string) => lines.push({ level: 'warn', message }),
      },
    }
  }

  it('names every warning in both languages through one mapping', () => {
    const english = captureLines()
    const chinese = captureLines()
    withLocale('en', () => {
      reportChromaWarning(english.log, { code: 'unsupported_server_version', detail: '0.6.0' })
      reportChromaWarning(english.log, { code: 'embedding_request_failed', detail: 'timeout' })
    })
    withLocale('zh-CN', () => {
      reportChromaWarning(chinese.log, { code: 'unsupported_server_version', detail: '0.6.0' })
    })
    expect(english.lines).toEqual([
      {
        level: 'warn',
        message:
          'The Chroma server reports version 0.6.0, older than the supported 1.5; upgrade it, because its collections cannot be inspected for the memory index repair or the migration checks',
      },
      {
        level: 'warn',
        message:
          'A long-term memory backend request failed; that source was skipped for this search: timeout',
      },
    ])
    expect(chinese.lines).toEqual([
      {
        level: 'warn',
        message:
          'Chroma 服务端报告的版本为 0.6.0，低于支持的 1.5；请升级，否则记忆索引修复与迁移检查无法检查其集合',
      },
    ])
  })
})
