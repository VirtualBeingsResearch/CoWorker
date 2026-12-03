import { existsSync } from 'node:fs'
import path from 'node:path'

import {
  getLogger,
  loadAdminOverrides,
  writeAdminOverrides,
  type JsonObject,
  type RuntimeConfig,
  type ScopedLogger,
} from '@coworker/core'
import type { EmbedderKind, MemoryBackend } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  LocalSentenceTransformerEmbedder,
  ManagedChromaProcess,
  MIN_CHROMA_VERSION,
  NoopEmbedder,
  OpenAICompatEmbedder,
  type ChromaStoreWarning,
  type Embedder,
  type LocalEmbedderStatus,
  type MemoryIndexRepairReport,
  type MemoryStore,
  type ReembedProgress,
} from '@coworker/memory'

export type MemoryBackendSource = 'env' | 'admin' | 'legacy-upgrade' | 'default'

export interface MemoryBackendResolution {
  backend: MemoryBackend
  source: MemoryBackendSource
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Path of the Chroma database a Python instance left behind when it ran on
 * its default `mem0` backend.
 */
export function legacyChromaDbPath(config: RuntimeConfig): string {
  return path.join(config.memory.chromaDataPath, 'chroma.sqlite3')
}

/**
 * Resolves the long-term memory backend without touching disk.
 *
 * Python defaulted to `mem0` whenever `MEMORY__BACKEND` and
 * `MEMORY_DEFAULT_BACKEND` were unset. An instance that therefore accumulated
 * Chroma memories, and that configures nothing explicitly, keeps using `mem0`
 * after the upgrade instead of silently dropping to `file`.
 */
export function resolveMemoryBackend(
  config: RuntimeConfig,
  overrides: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): MemoryBackendResolution {
  if (env['MEMORY__BACKEND']?.trim() || env['MEMORY_DEFAULT_BACKEND']?.trim()) {
    return { backend: config.memory.backend, source: 'env' }
  }
  const memory = overrides['memory']
  if (isRecord(memory)) {
    const admin = memory['backend']
    if (typeof admin === 'string' && admin.trim()) {
      return { backend: admin.trim().toLowerCase() === 'file' ? 'file' : 'mem0', source: 'admin' }
    }
  }
  // A configured Chroma URL already implies mem0 in the configuration loader.
  if (config.memory.chromaUrl) return { backend: config.memory.backend, source: 'env' }
  if (existsSync(legacyChromaDbPath(config))) return { backend: 'mem0', source: 'legacy-upgrade' }
  return { backend: config.memory.backend, source: 'default' }
}

/**
 * Upgrade step for instances that ran on Python's default `mem0` backend: the
 * backend is written into the admin configuration as an explicit override, so
 * the choice is visible in the admin console and survives removal of the
 * leftover database. Instances with any explicit backend setting are untouched.
 */
export function pinLegacyMemoryBackend(
  config: RuntimeConfig,
  env: NodeJS.ProcessEnv = process.env,
  notify: (message: string) => void = () => {},
): MemoryBackendResolution {
  const overrides = loadAdminOverrides(config.admin.configFile)
  const resolution = resolveMemoryBackend(config, overrides, env)
  if (resolution.source !== 'legacy-upgrade') return resolution
  const memory = isRecord(overrides['memory']) ? overrides['memory'] : {}
  writeAdminOverrides(config.admin.configFile, {
    ...overrides,
    memory: { ...memory, backend: 'mem0' },
  })
  notify(tr('system.memory_backend_pinned', { file: config.admin.configFile }))
  return { backend: 'mem0', source: 'admin' }
}

export interface MemoryRuntimeHooks {
  onWarning?: (warning: ChromaStoreWarning) => void
  onEmbedderStatus?: (status: LocalEmbedderStatus) => void
  onIndexRepair?: (report: MemoryIndexRepairReport) => void
}

export interface MemoryStoreSetup {
  store: MemoryStore
  /** Present when this process owns the local Chroma server it started. */
  managedChroma: ManagedChromaProcess | null
}

export async function createMemoryStore(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
  hooks: MemoryRuntimeHooks = {},
): Promise<MemoryStoreSetup> {
  const memoryBackend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  const memoryDbPath = String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath

  if (memoryBackend === 'file') {
    return {
      store: new FileMemoryStore(path.join(memoryDbPath, 'long_term'), {
        logger: getLogger('memory'),
      }),
      managedChroma: null,
    }
  }

  let chromaUrl = config.memory.chromaUrl
  let managedChroma: ManagedChromaProcess | null = null
  if (!chromaUrl) {
    managedChroma = new ManagedChromaProcess({ dataPath: memoryDbPath })
    try {
      chromaUrl = await managedChroma.start()
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(tr('system.memory_chroma_unavailable', { error: detail }), { cause: err })
    }
  }
  const store = new ChromaHttpMemoryStore({
    baseUrl: chromaUrl,
    onWarning: hooks.onWarning,
    onIndexRepair: hooks.onIndexRepair,
  })
  return { store, managedChroma }
}

const INDEX_REPAIR_REASONS = {
  embed_unavailable: 'system.chroma_index_repair_embed_unavailable',
  dimension_mismatch: 'system.chroma_index_repair_dimension_mismatch',
  write_ignored: 'system.chroma_index_repair_write_ignored',
  failed: 'system.chroma_index_repair_failed',
} as const

/**
 * One line for a collection the start-up repair looked at. A healthy
 * collection is not news; one that could not be checked, or not repaired in
 * full, is a warning.
 */
export function reportMemoryIndexRepair(
  log: Pick<ScopedLogger, 'info' | 'warn'>,
  report: MemoryIndexRepairReport,
): void {
  const collection = report.collection
  if (report.problem === 'scan_failed') {
    log.warn(tr('system.chroma_index_scan_failed', { collection, detail: report.detail ?? '' }))
    return
  }
  if (report.problem === 'unsupported_server') {
    log.warn(tr('system.chroma_index_unsupported_server', { version: MIN_CHROMA_VERSION }))
    return
  }
  if (report.orphans === 0) return
  if (report.repaired === report.orphans) {
    log.info(tr('system.chroma_index_repaired', { collection, count: report.orphans }))
    return
  }
  const reason = tr(INDEX_REPAIR_REASONS[report.problem ?? 'failed'], {
    // Punctuation around the error is added here, so the text stays the same in both languages.
    detail: report.detail ? `: ${report.detail}` : '',
  })
  log.warn(
    tr('system.chroma_index_repair_incomplete', {
      collection,
      count: report.orphans,
      repaired: report.repaired,
      reason,
    }),
  )
}

/**
 * Runs the start-up repair of the memory index beside the instance instead of
 * before it: `start()` returns before any work happens, and `stop()` cancels
 * a run in flight and waits until it has let go of the memory store.
 */
export class MemoryIndexRepairJob {
  private current: { controller: AbortController; done: Promise<void> } | null = null

  constructor(
    private readonly run: (signal: AbortSignal) => Promise<unknown>,
    private readonly options: { enabled?: boolean } = {},
  ) {}

  get running(): boolean {
    return this.current !== null
  }

  /** Starts one run, unless one is going or the repair is switched off. */
  start(): boolean {
    if (this.current || this.options.enabled === false) return false
    const controller = new AbortController()
    const current = { controller, done: Promise.resolve() }
    current.done = Promise.resolve()
      .then(() => this.run(controller.signal))
      .then(
        // The repair reports its own failures; a late rejection must not take the process down.
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.current === current) this.current = null
      })
    this.current = current
    return true
  }

  async stop(): Promise<void> {
    const current = this.current
    if (!current) return
    current.controller.abort()
    await current.done
  }
}

/**
 * Runs one online re-embed beside the instance: `start()` returns before any
 * work happens, the store itself reports progress, and `stop()` cancels a run
 * in flight so teardown never closes the store underneath it. The run is
 * explicit only; nothing here starts a migration on its own.
 */
export class MemoryReembedJob {
  private current: { controller: AbortController; done: Promise<void> } | null = null

  constructor(
    private readonly run: (options: { signal: AbortSignal }) => Promise<ReembedProgress>,
    private readonly options: {
      /** Runs before the migration; used to stop work that competes for the store. */
      beforeStart?: () => Promise<void>
      logger?: Pick<ScopedLogger, 'info' | 'warn'>
      embedderFingerprint?: () => string
    } = {},
  ) {}

  get running(): boolean {
    return this.current !== null
  }

  /** Starts one migration unless one is already running. */
  start(): { started: boolean } {
    if (this.current) return { started: false }
    const fingerprint = this.options.embedderFingerprint?.() ?? ''
    const controller = new AbortController()
    const current = { controller, done: Promise.resolve() }
    this.current = current
    this.options.logger?.info(tr('system.chroma_reembed_started', { fingerprint }))
    current.done = Promise.resolve()
      .then(() => this.options.beforeStart?.())
      .then(() => this.run({ signal: controller.signal }))
      .then((progress) => {
        if (progress.state === 'completed') {
          this.options.logger?.info(
            tr('system.chroma_reembed_completed', {
              memories: progress.memoriesProcessed,
              graph: progress.graphProcessed,
              delta: progress.deltaReconciled,
              backups: progress.backupsCreated.length,
            }),
          )
        } else if (progress.state === 'cancelled') {
          this.options.logger?.info(tr('system.chroma_reembed_cancelled'))
        } else if (progress.state === 'failed') {
          this.options.logger?.warn(
            tr('system.chroma_reembed_failed', {
              error: progress.error ?? progress.state,
            }),
          )
        }
      })
      .catch((err: unknown) => {
        // A rejected run must not become an unhandled rejection.
        this.options.logger?.warn(
          tr('system.chroma_reembed_failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      })
      .finally(() => {
        if (this.current === current) this.current = null
      })
    return { started: true }
  }

  /** Cancels a running migration; the run itself settles through `done`. */
  cancel(): boolean {
    const current = this.current
    if (!current) return false
    current.controller.abort()
    return true
  }

  async stop(): Promise<void> {
    const current = this.current
    if (!current) return
    current.controller.abort()
    await current.done
  }
}

/**
 * The embedder follows the effective backend unless MEMORY__EMBEDDER says
 * otherwise: an embedding API when one is configured, the local runtime for the
 * Chroma backend, and nothing for file-backed memory.
 */
export function resolveEmbedderKind(config: RuntimeConfig, backend: MemoryBackend): EmbedderKind {
  if (config.memory.embedderExplicit) return config.memory.embedder
  if (config.memory.embedBaseUrl) return 'openai_compat'
  return backend === 'mem0' ? 'local' : 'noop'
}

/**
 * Builds the configured embedder. `local` reuses the sentence-transformers
 * runtime of the optional Python memory stack, which produces the same vectors
 * as Python's mem0 embedder; whenever that runtime is missing the embedder
 * yields no vectors and stores rank lexically.
 */
export function createEmbedder(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
  hooks: MemoryRuntimeHooks = {},
): Embedder {
  const backend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  const kind = resolveEmbedderKind(config, backend === 'file' ? 'file' : 'mem0')
  const localModel =
    String(effMemory['mem0_embedder_model'] || '').trim() || config.memory.localEmbedModel
  if (kind === 'openai_compat' && config.memory.embedBaseUrl) {
    return new OpenAICompatEmbedder({
      baseUrl: config.memory.embedBaseUrl,
      apiKey: config.memory.embedApiKey,
      model: config.memory.embedModel,
    })
  }
  if (kind === 'local') {
    return new LocalSentenceTransformerEmbedder({
      model: localModel,
      python: config.memory.embedPython || undefined,
      onStatus: hooks.onEmbedderStatus,
    })
  }
  return new NoopEmbedder()
}

/**
 * Read-only availability check used by `--check`: reports why the configured
 * backend could not start, without starting it.
 */
export function describeMemorySetupIssue(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
): string | null {
  const memoryBackend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  if (memoryBackend === 'file' || config.memory.chromaUrl) {
    return null
  }
  // Delegates to the same lookup the managed process performs on start.
  const managed = new ManagedChromaProcess({
    dataPath: String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath,
  })
  return managed.describeAvailability()
}
