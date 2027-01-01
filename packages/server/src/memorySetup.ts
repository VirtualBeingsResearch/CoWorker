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
  archiveChromaDataDirectory,
  ChromaHttpMemoryStore,
  cleanupChromaDirectoryBackups,
  cleanupFileMemoryBackups,
  FileMemoryStore,
  idleMemoryMigrationProgress,
  listChromaDirectoryBackups,
  listFileMemoryBackups,
  LocalSentenceTransformerEmbedder,
  ManagedChromaProcess,
  MIN_CHROMA_VERSION,
  NoopEmbedder,
  OpenAICompatEmbedder,
  type ChromaDirectoryBackupMeta,
  type ChromaStoreWarning,
  type Embedder,
  type EmbedderDescriptor,
  type LocalEmbedderStatus,
  type MemoryBackupCleanupResult,
  type MemoryIndexRepairReport,
  type MemoryMigrationBackup,
  type MemoryMigrationProgress,
  type MemoryMigrationStatusSnapshot,
  type MemoryStore,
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

/** The catalog entry that names one Chroma store warning. */
export function chromaWarningKey(code: ChromaStoreWarning['code']): string {
  switch (code) {
    case 'embedding_dimension_mismatch':
      return 'system.chroma_dimension_mismatch'
    case 'vector_index_incomplete':
      return 'system.chroma_vector_index_incomplete'
    case 'unsupported_server_version':
      return 'system.chroma_unsupported_server_version'
    default:
      return 'system.memory_backend_warning'
  }
}

/**
 * Reports one condition the Chroma store recovered from. Every caller maps the
 * warning through the same catalog entries, so the instance start and the
 * migration command never describe the same condition differently.
 */
export function reportChromaWarning(
  log: Pick<ScopedLogger, 'warn'>,
  warning: ChromaStoreWarning,
): void {
  log.warn(
    tr(chromaWarningKey(warning.code), {
      detail: warning.detail,
      version: MIN_CHROMA_VERSION,
    }),
  )
}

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

/** A cross-backend switch target, optionally with a different embedder. */
export interface MemoryMigrationTargetRequest {
  targetBackend?: MemoryBackend
  embedder?: {
    kind?: EmbedderKind
    model?: string
    baseUrl?: string
    apiKey?: string
  }
}

/**
 * The managed Chroma server currently owned by the process. It is a holder
 * rather than a value so a hot swap can adopt the server it just started, and
 * teardown always stops whichever process is live.
 */
export interface ManagedChromaHolder {
  current: ManagedChromaProcess | null
}

/** The store/engine surface the coordinator needs. */
export interface MemoryMigrationMemory {
  readonly storeName: string
  readonly embedderName: string
  getEmbedderDescriptor?(): EmbedderDescriptor
  inspectMigrationStatus?(options?: {
    probe?: boolean
    extraBackups?: MemoryMigrationBackup[]
    signal?: AbortSignal
  }): Promise<MemoryMigrationStatusSnapshot>
  migrateOnline?(options?: {
    targetBackend?: string
    targetStore?: MemoryStore
    targetEmbedder?: Embedder
    signal?: AbortSignal
    onProgress?: (progress: MemoryMigrationProgress) => void
  }): Promise<MemoryMigrationProgress>
  getMigrationProgress?(): MemoryMigrationProgress
  cleanupBackups?(options?: {
    names?: string[]
    includeStagingLeftovers?: boolean
    signal?: AbortSignal
  }): Promise<MemoryBackupCleanupResult>
}

/**
 * The inspection view adds backend availability to the engine snapshot. The
 * mem0 entry means "the target can actually run": its Chroma server is
 * reachable (or its CLI can execute) and its embedding model can produce a
 * vector, not merely that a binary exists.
 */
export interface MemoryMigrationInspection extends MemoryMigrationStatusSnapshot {
  currentBackend: MemoryBackend
  chromaAvailable: boolean
  chromaUnavailableReason: string | null
}

export type MemoryMigrationStartReason =
  'running' | 'unsupported' | 'unavailable' | 'invalid_target'

export interface MemoryMigrationStartResult {
  started: boolean
  reason?: MemoryMigrationStartReason
  detail?: string
  job: MemoryMigrationProgress
}

export interface MemoryMigrationCleanupResult extends MemoryBackupCleanupResult {
  /** Present when the request was refused because a migration is in flight. */
  refused?: 'running'
}

export interface MemoryMigrationCoordinatorOptions {
  memory: MemoryMigrationMemory
  config: RuntimeConfig
  /** Root holding the Markdown trees and Chroma files a switch archives. */
  memoryDbPath: string
  managedChromaHolder: ManagedChromaHolder
  /** Effective `memory` section, including admin overrides. */
  effMemory?: Record<string, unknown>
  /** Runs before the migration; used to stop work competing for the store. */
  beforeStart?: () => Promise<void> | void
  logger?: Pick<ScopedLogger, 'info' | 'warn'>
  /** Builds the target Chroma store; tests point it at an in-process fake. */
  createChromaStore?: (options: { baseUrl: string }) => MemoryStore
  /** Starts the local Chroma server for a `file -> mem0` switch. */
  startManagedChroma?: (dataPath: string) => ManagedChromaProcess
}

interface EmbedderPlan {
  kind: EmbedderKind
  /** Absent when the current embedder is reused as-is. */
  embedder: Embedder | null
  descriptor: EmbedderDescriptor
  /** A local model the caller selected, to persist after a completed run. */
  persistModel: string | null
  /** Why the embedder last reported itself unavailable, for a failed probe. */
  statusReason: string | null
}

/** Optional status sink for an embedder built as a migration target. */
interface EmbedderPlanHooks {
  onStatus?: (status: LocalEmbedderStatus) => void
}

type EmbedderPlanResult =
  | { ok: true; plan: EmbedderPlan }
  | { ok: false; reason: MemoryMigrationStartReason; detail: string }

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isEmbedderKind(value: unknown): value is EmbedderKind {
  return value === 'local' || value === 'openai_compat' || value === 'noop'
}

/**
 * Probes an external Chroma endpoint the way the client will use it: a
 * heartbeat on the versioned API, with a short timeout. Returns the localized
 * reason, or null when the server answers. The probe never writes.
 */
export async function probeChromaEndpoint(
  url: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  const base = url.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 1_500
  let detail = ''
  for (const endpoint of ['/api/v2/heartbeat', '/api/v1/heartbeat']) {
    try {
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs)
      const response = await fetch(`${base}${endpoint}`, { signal })
      if (response.ok) return null
      detail = `HTTP ${response.status}`
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err)
    }
  }
  return tr('system.chroma_endpoint_unreachable', { url: base, detail })
}

/**
 * One online memory migration at a time: a same-backend re-embed or a
 * cross-backend hot swap. The store itself reports progress, the coordinator
 * owns the target store/embedder and the config changes that make a switch
 * survive a restart, and `stop()` cancels a run in flight so teardown never
 * closes the store underneath it. The run is explicit only.
 */
export class MemoryMigrationCoordinator {
  private current: { controller: AbortController; done: Promise<void> } | null = null
  /**
   * A run that failed before the engine entered its own migration. The engine
   * never saw it, so the coordinator has to report the failure itself.
   */
  private lastFailure: MemoryMigrationProgress | null = null

  constructor(private readonly options: MemoryMigrationCoordinatorOptions) {}

  get running(): boolean {
    return this.current !== null
  }

  /** The latest migration progress, including a run in flight. */
  get job(): MemoryMigrationProgress {
    return (
      this.lastFailure ??
      this.options.memory.getMigrationProgress?.() ??
      idleMemoryMigrationProgress()
    )
  }

  private get effMemory(): Record<string, unknown> {
    return this.options.effMemory ?? {}
  }

  private currentBackend(): MemoryBackend {
    return this.options.memory.storeName === 'file' ? 'file' : 'mem0'
  }

  /**
   * Backups of earlier migrations are listed beside the live directories, so
   * they stay visible after a restart even when the current store knows
   * nothing about them.
   */
  private directoryBackups(): MemoryMigrationBackup[] {
    return [
      ...listFileMemoryBackups(this.options.memoryDbPath).backups,
      ...listChromaDirectoryBackups(this.options.memoryDbPath),
    ]
  }

  private mergeBackups(
    ...groups: Array<readonly MemoryMigrationBackup[]>
  ): MemoryMigrationBackup[] {
    const merged = new Map<string, MemoryMigrationBackup>()
    for (const group of groups) {
      for (const backup of group) if (!merged.has(backup.id)) merged.set(backup.id, backup)
    }
    return [...merged.values()]
  }

  private mergeStagingLeftovers(...groups: Array<readonly string[]>): string[] {
    return [...new Set(groups.flat())]
  }

  /**
   * A static check that never executes anything. `start()` uses it to reject a
   * plainly missing CLI or file backend instantly; `inspect()` uses it when the
   * caller did not ask for a real probe. `--check` keeps this fast path.
   */
  private staticChromaUnavailableReason(): string | null {
    if (this.options.config.memory.chromaUrl) return null
    if (this.options.managedChromaHolder.current?.isRunning) return null
    return describeMemorySetupIssue(this.options.config, {
      ...this.effMemory,
      backend: 'mem0',
    })
  }

  /**
   * A real probe of the mem0 target: its Chroma server must be reachable (or
   * its CLI executable) and its embedding model must produce a vector. This is
   * the same work normal use performs, so a check cannot report a target that
   * the migration would immediately fail on.
   */
  private async probeMem0Target(
    options: { embedder?: MemoryMigrationTargetRequest['embedder']; signal?: AbortSignal } = {},
  ): Promise<string | null> {
    const chroma = await this.probeChromaTarget(options.signal)
    if (chroma) return chroma
    return await this.probeTargetEmbedder(options.embedder, options.signal)
  }

  /** A read-only probe of the Chroma server the target would use. */
  private async probeChromaTarget(signal?: AbortSignal): Promise<string | null> {
    const url = this.options.config.memory.chromaUrl
    if (url) return await probeChromaEndpoint(url, signal ? { signal } : {})
    if (this.options.managedChromaHolder.current?.isRunning) return null
    // The CLI is a console script; running it once is what proves its
    // interpreter and package still exist. The server itself is not started.
    const managed = new ManagedChromaProcess({ dataPath: this.options.memoryDbPath })
    const detail = await managed.probeAvailability()
    return detail === null ? null : tr('system.chroma_probe_failed', { detail })
  }

  /** Embeds one probe text with the embedder a `file -> mem0` switch would use. */
  private async probeTargetEmbedder(
    overrides: MemoryMigrationTargetRequest['embedder'] | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const status = { reason: '' }
    const built = this.buildEmbedderPlan(
      resolveEmbedderKind(this.options.config, 'mem0'),
      overrides,
      {
        onStatus: (next) => {
          if (next.state === 'unavailable') status.reason = next.reason
        },
      },
    )
    if (!built.ok) {
      return tr('system.memory_migration_target_embedder_unavailable', { reason: built.detail })
    }
    const embedder = built.plan.embedder
    if (!embedder || embedder.name === 'noop') return null
    try {
      const vector = await embedder.embed('coworker embedder probe', signal)
      if (vector && vector.length > 0) return null
      return tr('system.memory_migration_target_embedder_unavailable', {
        reason: status.reason || 'The embedder returned no vector',
      })
    } catch (err) {
      return tr('system.memory_migration_target_embedder_unavailable', {
        reason: errorText(err),
      })
    } finally {
      // A probe embedder owns a Python sidecar; it must not outlive the probe.
      try {
        await embedder.close?.()
      } catch {
        // Closing a diagnostic embedder never changes the probe's answer.
      }
    }
  }

  /**
   * Probes the embedder a real `file -> mem0` run will use, before that run
   * starts a Chroma server for it. Unlike normal memory use, a migration
   * cannot fall back to lexical vectors: every record needs a real one.
   */
  private async probePlanEmbedder(plan: EmbedderPlan, signal?: AbortSignal): Promise<void> {
    const embedder = plan.embedder
    if (!embedder || embedder.name === 'noop') return
    let vector: number[] | null
    try {
      vector = await embedder.embed('coworker embedder probe', signal)
    } catch (err) {
      throw new Error(
        tr('system.memory_migration_target_embedder_unavailable', {
          reason: errorText(err),
        }),
        { cause: err },
      )
    }
    if (!vector || vector.length === 0) {
      throw new Error(
        tr('system.memory_migration_target_embedder_unavailable', {
          reason: plan.statusReason || 'The embedder returned no vector',
        }),
      )
    }
  }

  /** The progress a run that never reached the engine reports. */
  private failureProgress(options: {
    runKind: 'reembed' | 'to_mem0' | 'to_file'
    source: MemoryBackend
    target: MemoryBackend
    plan: EmbedderPlan
    cancelled: boolean
    error: unknown
  }): MemoryMigrationProgress {
    const now = new Date().toISOString()
    return {
      ...idleMemoryMigrationProgress(),
      state: options.cancelled ? 'cancelled' : 'failed',
      mode: options.runKind === 'reembed' ? 'reembed' : 'backend_switch',
      sourceBackend: options.source,
      targetBackend: options.target,
      targetEmbedder: options.plan.descriptor,
      phase: options.cancelled ? 'cancelled' : 'failed',
      startedAt: now,
      finishedAt: now,
      error: options.cancelled ? 'Memory migration cancelled' : errorText(options.error),
    }
  }

  async inspect(
    options: { probe?: boolean; signal?: AbortSignal } = {},
  ): Promise<MemoryMigrationInspection> {
    const extraBackups = this.directoryBackups()
    const inspect = this.options.memory.inspectMigrationStatus
    let status: MemoryMigrationStatusSnapshot
    if (typeof inspect === 'function') {
      status = await inspect.call(this.options.memory, {
        probe: options.probe === true,
        extraBackups,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } else {
      status = {
        storeName: this.options.memory.storeName,
        currentEmbedder: this.describeCurrentEmbedder(),
        needsReembed: false,
        canReembed: false,
        collections: [],
        backups: extraBackups,
        stagingLeftovers: [],
        job: this.job,
      }
    }
    // The coordinator is running while `beforeStart` or the target store setup
    // awaits, before the engine has entered its own `probing` phase.
    const latest = this.lastFailure ?? status.job
    const job =
      this.running && latest.state !== 'running' ? { ...latest, state: 'running' as const } : latest
    const currentBackend = this.currentBackend()
    let chromaAvailable = true
    let chromaUnavailableReason: string | null = null
    if (currentBackend !== 'mem0') {
      // `probe` asks for the real thing: a Chroma server that answers (or a CLI
      // that executes) and an embedding model that returns a vector. The fast
      // path stays a static lookup so a plain refresh never loads a model.
      chromaUnavailableReason =
        options.probe === true
          ? await this.probeMem0Target({ signal: options.signal })
          : this.staticChromaUnavailableReason()
      chromaAvailable = chromaUnavailableReason === null
    }
    return {
      ...status,
      backups: this.mergeBackups(status.backups, extraBackups),
      stagingLeftovers: this.mergeStagingLeftovers(status.stagingLeftovers),
      job,
      currentBackend,
      chromaAvailable,
      chromaUnavailableReason,
    }
  }

  private describeCurrentEmbedder(): EmbedderDescriptor {
    const descriptor = this.options.memory.getEmbedderDescriptor?.()
    if (descriptor) return { ...descriptor }
    return {
      kind: this.options.memory.embedderName,
      model: null,
      dimension: null,
      fingerprint: this.options.memory.embedderName,
    }
  }

  private buildEmbedderPlan(
    fallbackKind: EmbedderKind,
    overrides: MemoryMigrationTargetRequest['embedder'] | undefined,
    hooks: EmbedderPlanHooks = {},
  ): EmbedderPlanResult {
    const config = this.options.config
    const kind = overrides?.kind ?? fallbackKind
    if (!isEmbedderKind(kind)) {
      return { ok: false, reason: 'invalid_target', detail: `embedder.kind=${String(kind)}` }
    }
    if (kind === 'noop') {
      return {
        ok: true,
        plan: {
          kind,
          embedder: new NoopEmbedder(),
          descriptor: { kind, model: null, dimension: null, fingerprint: 'noop' },
          persistModel: null,
          statusReason: null,
        },
      }
    }
    if (kind === 'openai_compat') {
      const baseUrl = overrides?.baseUrl?.trim() || config.memory.embedBaseUrl
      if (!baseUrl) {
        return {
          ok: false,
          reason: 'unavailable',
          detail: 'The OpenAI-compatible embedder requires a base URL',
        }
      }
      const model = overrides?.model?.trim() || config.memory.embedModel
      const apiKey = overrides?.apiKey?.trim() || config.memory.embedApiKey
      return {
        ok: true,
        plan: {
          kind,
          embedder: new OpenAICompatEmbedder({ baseUrl, apiKey, model }),
          descriptor: {
            kind,
            model,
            dimension: null,
            fingerprint: `${kind}:${model}`,
          },
          persistModel: null,
          statusReason: null,
        },
      }
    }
    const configuredModel =
      String(this.effMemory['mem0_embedder_model'] ?? '').trim() || config.memory.localEmbedModel
    const model = overrides?.model?.trim() || configuredModel
    const plan: EmbedderPlan = {
      kind,
      embedder: null,
      descriptor: {
        kind,
        model,
        dimension: null,
        fingerprint: `${kind}:${model}`,
      },
      persistModel: overrides?.model?.trim() && model !== configuredModel ? model : null,
      statusReason: null,
    }
    plan.embedder = new LocalSentenceTransformerEmbedder({
      model,
      python: config.memory.embedPython || undefined,
      ...(hooks.onStatus
        ? {
            onStatus: (status: LocalEmbedderStatus) => {
              if (status.state === 'unavailable') plan.statusReason = status.reason
              hooks.onStatus?.(status)
            },
          }
        : {}),
    })
    return { ok: true, plan }
  }

  /**
   * Builds the embedder a switch or re-embed will use and reports its readiness
   * through the runtime log, so a hot-swapped embedder behaves like the one the
   * runtime started with.
   */
  private buildPlannedEmbedder(
    overrides: MemoryMigrationTargetRequest['embedder'] | undefined,
  ): EmbedderPlanResult {
    let model: string | null = null
    const built = this.buildEmbedderPlan(
      resolveEmbedderKind(this.options.config, 'mem0'),
      overrides,
      {
        onStatus: (status) => {
          if (status.state === 'unavailable') {
            this.options.logger?.warn(tr('system.embedder_unavailable', { reason: status.reason }))
          } else if (status.state === 'ready') {
            this.options.logger?.info(
              tr('system.embedder_ready', {
                model: model ?? 'local',
                dimension: status.dimension,
              }),
            )
          }
        },
      },
    )
    if (built.ok) model = built.plan.descriptor.model
    return built
  }

  /**
   * Starts one migration unless one is already running. Validation and target
   * embedder construction happen synchronously; the target store setup and the
   * migration itself continue in the background.
   */
  start(request: MemoryMigrationTargetRequest = {}): MemoryMigrationStartResult {
    const job = this.job
    if (this.current) return { started: false, reason: 'running', job }

    const requested = request as { targetBackend?: unknown; embedder?: unknown }
    const rawTarget = requested.targetBackend
    if (rawTarget !== undefined && rawTarget !== 'file' && rawTarget !== 'mem0') {
      return {
        started: false,
        reason: 'invalid_target',
        detail: `target_backend=${String(rawTarget)}`,
        job,
      }
    }
    let embedderRequest: MemoryMigrationTargetRequest['embedder'] | undefined
    if (requested.embedder !== undefined && requested.embedder !== null) {
      if (!isRecord(requested.embedder)) {
        return {
          started: false,
          reason: 'invalid_target',
          detail: 'embedder must be an object',
          job,
        }
      }
      const embedder = requested.embedder
      if (embedder['kind'] !== undefined && !isEmbedderKind(embedder['kind'])) {
        return {
          started: false,
          reason: 'invalid_target',
          detail: `embedder.kind=${String(embedder['kind'])}`,
          job,
        }
      }
      for (const field of ['model', 'baseUrl', 'apiKey'] as const) {
        const value = embedder[field]
        if (value !== undefined && typeof value !== 'string') {
          return {
            started: false,
            reason: 'invalid_target',
            detail: `embedder.${field} must be a string`,
            job,
          }
        }
      }
      embedderRequest = {
        ...(embedder['kind'] !== undefined ? { kind: embedder['kind'] as EmbedderKind } : {}),
        ...(embedder['model'] !== undefined ? { model: embedder['model'] as string } : {}),
        ...(embedder['baseUrl'] !== undefined ? { baseUrl: embedder['baseUrl'] as string } : {}),
        ...(embedder['apiKey'] !== undefined ? { apiKey: embedder['apiKey'] as string } : {}),
      }
    }

    const targetBackend: MemoryBackend =
      (rawTarget as MemoryBackend | undefined) ?? this.currentBackend()
    const currentBackend = this.currentBackend()
    if (!this.options.memory.migrateOnline) {
      return { started: false, reason: 'unsupported', job }
    }
    if (targetBackend === 'file' && currentBackend === 'file') {
      return { started: false, reason: 'unsupported', job }
    }
    if (targetBackend === 'mem0' && currentBackend === 'file') {
      const reason = this.staticChromaUnavailableReason()
      if (reason) return { started: false, reason: 'unavailable', detail: reason, job }
    }

    let plan: EmbedderPlan
    if (targetBackend === 'file') {
      // File-backed memory ranks lexically; the embedder it should carry is
      // always the no-op one, whatever the request asked for.
      plan = {
        kind: 'noop',
        embedder: new NoopEmbedder(),
        descriptor: { kind: 'noop', model: null, dimension: null, fingerprint: 'noop' },
        persistModel: null,
        statusReason: null,
      }
    } else if (currentBackend === 'mem0' && !embedderRequest) {
      // Reusing the live embedder keeps an in-flight embedder status and its
      // already-discovered dimension.
      const descriptor = this.describeCurrentEmbedder()
      const kind = isEmbedderKind(descriptor.kind)
        ? descriptor.kind
        : resolveEmbedderKind(this.options.config, 'mem0')
      plan = { kind, embedder: null, descriptor, persistModel: null, statusReason: null }
    } else {
      const built = this.buildPlannedEmbedder(embedderRequest)
      if (!built.ok) return { started: false, reason: built.reason, detail: built.detail, job }
      plan = built.plan
    }

    const controller = new AbortController()
    const current = { controller, done: Promise.resolve() }
    this.current = current
    this.lastFailure = null
    const runKind =
      targetBackend === 'file' ? 'to_file' : currentBackend === 'file' ? 'to_mem0' : 'reembed'
    current.done = Promise.resolve()
      .then(() => this.run(runKind, plan, controller.signal))
      .catch((err: unknown) => {
        // A preflight failure happens before the engine records any progress;
        // the coordinator reports it so the status does not stay `idle`.
        const engineState = this.options.memory.getMigrationProgress?.().state ?? 'idle'
        if (engineState === 'idle') {
          this.lastFailure = this.failureProgress({
            runKind,
            source: currentBackend,
            target: targetBackend,
            plan,
            cancelled: controller.signal.aborted,
            error: err,
          })
        }
        if (controller.signal.aborted) {
          this.options.logger?.info(tr('system.memory_migration_cancelled'))
        } else {
          this.options.logger?.warn(tr('system.memory_migration_failed', { error: errorText(err) }))
        }
      })
      .finally(() => {
        if (this.current === current) this.current = null
      })
    // The run begins on the next microtask; report it as running right away.
    return { started: true, job: { ...this.job, state: 'running' } }
  }

  private async run(
    kind: 'reembed' | 'to_mem0' | 'to_file',
    plan: EmbedderPlan,
    signal: AbortSignal,
  ): Promise<void> {
    const source = this.currentBackend()
    if (kind === 'reembed') {
      await this.options.beforeStart?.()
      if (signal.aborted) throw new Error('Memory migration cancelled')
      this.logStart(source, 'mem0', plan.descriptor.fingerprint)
      const progress = await this.migrate({
        targetBackend: 'mem0',
        ...(plan.embedder ? { targetEmbedder: plan.embedder } : {}),
        signal,
      })
      if (progress.state === 'completed') {
        this.persistOverrides({
          ...(plan.persistModel ? { mem0_embedder_model: plan.persistModel } : {}),
        })
      }
      this.logOutcome(progress, source, 'mem0')
      return
    }
    if (kind === 'to_mem0') {
      await this.runToMem0(plan, signal)
      return
    }
    await this.runToFile(plan, signal)
  }

  private async migrate(options: {
    targetBackend: MemoryBackend
    targetStore?: MemoryStore
    targetEmbedder?: Embedder
    signal: AbortSignal
  }): Promise<MemoryMigrationProgress> {
    const migrate = this.options.memory.migrateOnline
    if (!migrate) throw new Error(tr('api.admin.memory_migration_unsupported'))
    return await migrate.call(this.options.memory, options)
  }

  private async runToMem0(plan: EmbedderPlan, signal: AbortSignal): Promise<void> {
    let managed: ManagedChromaProcess | null = null
    let adopted = false
    try {
      // Prove both halves of the target before starting anything: the embedder
      // must return a vector, and Chroma must answer (or its CLI execute).
      await this.probePlanEmbedder(plan, signal)
      const chromaReason = await this.probeChromaTarget(signal)
      if (chromaReason) throw new Error(chromaReason)
      let baseUrl = this.options.config.memory.chromaUrl
      if (!baseUrl) {
        const startManaged = this.options.startManagedChroma
        managed = startManaged
          ? startManaged(this.options.memoryDbPath)
          : new ManagedChromaProcess({ dataPath: this.options.memoryDbPath })
        baseUrl = await managed.start()
      }
      if (signal.aborted) throw new Error('Memory migration cancelled')
      const targetStore = this.options.createChromaStore
        ? this.options.createChromaStore({ baseUrl })
        : new ChromaHttpMemoryStore({
            baseUrl,
            ...(this.options.logger
              ? {
                  onWarning: (warning: ChromaStoreWarning) =>
                    this.loggerWarn('system.memory_backend_warning', warning.detail),
                  onIndexRepair: (report: MemoryIndexRepairReport) =>
                    reportMemoryIndexRepair(this.options.logger!, report),
                }
              : {}),
          })
      await targetStore.init()
      if (signal.aborted) throw new Error('Memory migration cancelled')
      await this.options.beforeStart?.()
      if (signal.aborted) throw new Error('Memory migration cancelled')
      this.logStart('file', 'mem0', plan.descriptor.fingerprint)
      const progress = await this.migrate({
        targetBackend: 'mem0',
        targetStore,
        ...(plan.embedder ? { targetEmbedder: plan.embedder } : {}),
        signal,
      })
      if (progress.state === 'completed' && progress.hotSwapped) {
        if (managed) {
          const previous = this.options.managedChromaHolder.current
          if (previous && previous !== managed) {
            try {
              await previous.stop()
            } catch {
              // Adopting the new server must not fail because an old one did not stop.
            }
          }
          this.options.managedChromaHolder.current = managed
          adopted = true
        }
        this.persistOverrides({
          backend: 'mem0',
          ...(plan.persistModel ? { mem0_embedder_model: plan.persistModel } : {}),
        })
      } else if (managed) {
        await managed.stop()
        managed = null
      }
      this.logOutcome(progress, 'file', 'mem0')
    } finally {
      if (!adopted && managed) {
        try {
          await managed.stop()
        } catch {
          // The failure that matters is reported by the run itself.
        }
      }
    }
  }

  private async runToFile(plan: EmbedderPlan, signal: AbortSignal): Promise<void> {
    const targetStore = new FileMemoryStore(path.join(this.options.memoryDbPath, 'long_term'), {
      logger: getLogger('memory'),
    })
    await targetStore.init()
    if (signal.aborted) {
      await targetStore.close()
      throw new Error('Memory migration cancelled')
    }
    const backupMeta = await this.captureChromaBackupMeta(signal)
    await this.options.beforeStart?.()
    if (signal.aborted) throw new Error('Memory migration cancelled')
    this.logStart('mem0', 'file', plan.descriptor.fingerprint)
    const progress = await this.migrate({
      targetBackend: 'file',
      targetStore,
      targetEmbedder: plan.embedder ?? new NoopEmbedder(),
      signal,
    })
    let archivedBackups = 0
    if (progress.state === 'completed' && progress.hotSwapped) {
      this.persistOverrides({ backend: 'file' })
      const oldChroma = this.options.managedChromaHolder.current
      if (oldChroma) {
        try {
          await oldChroma.stop()
        } catch {
          // The old server is no longer live; a stop failure is diagnostic only.
        }
        this.options.managedChromaHolder.current = null
      }
      if (progress.runId) {
        try {
          if (archiveChromaDataDirectory(this.options.memoryDbPath, progress.runId, backupMeta)) {
            archivedBackups = 1
          }
        } catch (err) {
          this.options.logger?.warn(tr('system.memory_migration_failed', { error: errorText(err) }))
        }
      }
    }
    this.logOutcome(progress, 'mem0', 'file', archivedBackups)
  }

  private async captureChromaBackupMeta(signal: AbortSignal): Promise<ChromaDirectoryBackupMeta> {
    const inspect = this.options.memory.inspectMigrationStatus
    if (typeof inspect !== 'function') return {}
    try {
      const status = await inspect.call(this.options.memory, { probe: false, signal })
      const memories = status.collections.find((collection) => collection.name === 'memories')
      const graph = status.collections.find((collection) => collection.name === 'graph_edges')
      return {
        recordCount: (memories?.recordCount ?? 0) + (memories?.stagedLexicalCount ?? 0),
        graphEdgeCount: (graph?.recordCount ?? 0) + (graph?.stagedLexicalCount ?? 0),
        dimension: status.currentEmbedder.dimension,
        embedderModel: status.currentEmbedder.model,
      }
    } catch {
      // Backup metadata is diagnostic; the archive itself still matters.
      return {}
    }
  }

  private logStart(source: string, target: string, fingerprint: string): void {
    this.options.logger?.info(
      tr('system.memory_migration_started', { source, target, fingerprint }),
    )
  }

  private logOutcome(
    progress: MemoryMigrationProgress,
    source: string,
    target: string,
    extraBackups = 0,
  ): void {
    if (progress.state === 'completed') {
      this.options.logger?.info(
        tr('system.memory_migration_completed', {
          source,
          target,
          memories: progress.memoriesProcessed,
          graph: progress.graphProcessed,
          delta: progress.deltaReconciled,
          backups: progress.backupsCreated.length + extraBackups,
        }),
      )
    } else if (progress.state === 'cancelled') {
      this.options.logger?.info(tr('system.memory_migration_cancelled'))
    } else if (progress.state === 'failed') {
      this.options.logger?.warn(
        tr('system.memory_migration_failed', { error: progress.error ?? progress.state }),
      )
    }
  }

  private loggerWarn(key: string, detail: string): void {
    this.options.logger?.warn(tr(key, { detail }))
  }

  /** Writes the switch (and any selected local model) into the admin configuration. */
  private persistOverrides(patch: Record<string, unknown>): void {
    if (Object.keys(patch).length === 0) return
    const file = this.options.config.admin.configFile
    if (!file) return
    try {
      const overrides = loadAdminOverrides(file)
      const memory = isRecord(overrides['memory']) ? overrides['memory'] : {}
      writeAdminOverrides(file, { ...overrides, memory: { ...memory, ...patch } })
    } catch (err) {
      this.options.logger?.warn(tr('system.memory_migration_failed', { error: errorText(err) }))
    }
  }

  /** Cancels a running migration; the run itself settles through `done`. */
  cancel(): boolean {
    const current = this.current
    if (!current) return false
    current.controller.abort()
    return true
  }

  /** Waits for the run in flight, including its post-swap bookkeeping. */
  async wait(): Promise<void> {
    await this.current?.done
  }

  async stop(): Promise<void> {
    const current = this.current
    if (!current) return
    current.controller.abort()
    await current.done
  }

  /**
   * Deletes backups the user confirmed: collection backups through the engine,
   * and file/Chroma directory backups beside the memory root. A migration in
   * flight refuses the request instead of racing it.
   */
  async cleanupBackups(
    options: { names?: string[]; includeStagingLeftovers?: boolean; signal?: AbortSignal } = {},
  ): Promise<MemoryMigrationCleanupResult> {
    if (this.current) return { deleted: [], failed: [], refused: 'running' }
    const deleted = new Set<string>()
    const failed = new Map<string, string>()
    const absorb = (result: MemoryBackupCleanupResult): void => {
      for (const name of result.deleted) {
        deleted.add(name)
        failed.delete(name)
      }
      for (const failure of result.failed) {
        if (!deleted.has(failure.name) && !failed.has(failure.name)) {
          failed.set(failure.name, failure.error)
        }
      }
    }

    if (typeof this.options.memory.cleanupBackups === 'function') {
      absorb(await this.options.memory.cleanupBackups(options))
    }
    const requested = options.names
    const directoryName = (name: string): string =>
      name.replace(/^(?:file_directory|chroma_directory):/, '')
    const fileNames = requested?.filter((name) => {
      const bare = directoryName(name)
      return /^(long_term|entities)__(?:backup|migrate)_/.test(bare)
    })
    const chromaNames = requested?.filter((name) =>
      directoryName(name).startsWith('chroma__backup_'),
    )
    if (requested === undefined || (fileNames && fileNames.length > 0)) {
      absorb(
        cleanupFileMemoryBackups(this.options.memoryDbPath, {
          ...(fileNames ? { names: fileNames } : {}),
          ...(options.includeStagingLeftovers === true ? { includeStagingLeftovers: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      )
    }
    if (requested === undefined || (chromaNames && chromaNames.length > 0)) {
      absorb(cleanupChromaDirectoryBackups(this.options.memoryDbPath, chromaNames))
    }
    return {
      deleted: [...deleted],
      failed: [...failed.entries()].map(([name, error]) => ({ name, error })),
    }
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
