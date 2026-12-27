import path from 'node:path'
import { Context, type ForkScope } from '@cordisjs/core'
import type { ChannelAdapter } from '@coworker/channels'
import type { Tool } from '@coworker/core'
import { getLogger } from '@coworker/logging'
import {
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  PluginHostError,
  validatePluginManifest,
  type CommunicateDestinationProvider,
  type CoworkerPlugin,
  type Dispose,
  type ExtensionPointToken,
  type PluginChannelManagementProvider,
  type PluginCoreServices,
  type PluginHostContext,
  type PluginLifecycleState,
  type PluginLogger,
  type PluginServiceProvideOptions,
  type PluginStatusError,
  type PluginStatusSnapshot,
  type ServiceToken,
} from '@coworker/plugin-sdk'
import { PluginEventBus } from './eventBus.js'
import { ExtensionPointBus } from './extensionPoints.js'
import { PluginHttpDispatcher } from './httpDispatcher.js'
import { PluginUpgradeDispatcher } from './upgradeDispatcher.js'

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_EFFECT_TIMEOUT_MS = 5_000

const DEFAULT_PUBLIC_RESERVED_PREFIXES = [
  '/',
  '/index.html',
  '/admin',
  '/favicon.png',
  '/assets',
  '/health',
  '/status',
  '/profile',
  '/messages',
  '/model_config',
  '/switch_model',
  '/backfill_tree',
  '/backups',
  '/sse',
  '/logs',
  '/v1',
  '/api/admin',
  '/api/migrate',
  '/api/bootstrap',
  '/api/chat',
  '/api/debug',
  '/api/mailbox',
  '/api/attention',
  '/api/communicate',
  '/api/triggers',
] as const

const DEFAULT_ADMIN_RESERVED_PREFIXES = [
  '/session',
  '/bootstrap',
  '/overview',
  '/usage',
  '/status',
  '/channels',
  '/config',
  '/communication-token',
  '/communication-tokens',
  '/model',
  '/restart',
  '/pause',
  '/resume',
  '/memories',
  '/memory',
  '/alarms',
  '/tasks',
  '/bubbles',
  '/sprites',
  '/subconscious',
  '/backups',
  '/diagnostics',
  '/audit',
  '/persons',
  '/content',
  '/identity',
  '/relay',
  '/tunnel',
  '/migrate',
  '/plugins',
] as const

export interface PluginToolAdapter {
  registerMany(tools: Iterable<Tool>): void
  unregister(names: Iterable<string>): void
}

export interface PluginCommunicateAdapter {
  registerDestination(provider: CommunicateDestinationProvider): Dispose
}

export interface PluginChannelAdapter {
  register(adapter: ChannelAdapter, management?: PluginChannelManagementProvider): void
  startOne(name: string): Promise<void>
  stopOne(name: string): Promise<void>
  unregister(name: string): void
  isStarted(): boolean
}

export interface PluginI18nAdapter {
  register(
    namespace: string,
    dictionaries: { 'zh-CN': Record<string, string>; en: Record<string, string> },
  ): Dispose
  t(namespace: string, key: string, params?: Record<string, unknown>): string
}

export interface CoworkerPluginHostOptions {
  readonly dataDir: string
  readonly workspaceRoot: string
  readonly core?: Partial<PluginCoreServices>
  readonly tools?: PluginToolAdapter
  readonly communicate?: PluginCommunicateAdapter
  readonly channels?: PluginChannelAdapter
  readonly i18n?: PluginI18nAdapter
  readonly disabledPlugins?: readonly string[]
  readonly pluginConfigs?: Readonly<Record<string, Record<string, unknown>>>
  readonly onDisabledChange?: (disabledIds: string[]) => void | Promise<void>
  readonly publicReservedPrefixes?: readonly string[]
  readonly adminReservedPrefixes?: readonly string[]
  readonly startupTimeoutMs?: number
  readonly effectTimeoutMs?: number
  readonly logger?: PluginLogger
}

interface CleanupEntry {
  readonly label: string
  readonly fn: Dispose
}

interface ServiceWatcher {
  readonly id: number
  readonly pluginId: string
  readonly tokenId: string
  readonly effect: (impl: unknown) => void | Dispose
  disposeEffect?: Dispose | undefined
}

interface PluginRecord {
  readonly id: string
  readonly plugin: CoworkerPlugin
  readonly parentId: string | null
  readonly parentCordisCtx: Context
  readonly children: Set<string>
  readonly invalidManifest: boolean
  state: PluginLifecycleState
  error?: PluginStatusError | undefined
  fork?: ForkScope | undefined
  cordisCtx?: Context | undefined
  subtreeCordisCtx?: Context | undefined
  cleanups: CleanupEntry[]
  pendingActivations: Array<Promise<void>>
  providedGlobalServices: Set<string>
  subtreeServices: Map<string, unknown>
  configListeners: Set<(next: Record<string, unknown>) => void | Promise<void>>
}

function serviceCordisKey(tokenId: string): string {
  return `cw_svc:${tokenId}`
}

function defaultCoreServices(): PluginCoreServices {
  return {
    identityName: () => 'Coworker',
    listActiveSpriteIds: () => [],
    publicEndpoints: () => [],
  }
}

function createDefaultLogger(): PluginLogger {
  const base = getLogger('plugin.host')
  const wrap = (logger: ReturnType<typeof getLogger>): PluginLogger => ({
    debug: (message, ...args) => logger.debug(message, ...args),
    info: (message, ...args) => logger.info(message, ...args),
    warn: (message, ...args) => logger.warn(message, ...args),
    error: (message, ...args) => logger.error(message, ...args),
    child: (name) => wrap(logger.child(name)),
  })
  return wrap(base)
}

function createFallbackI18n(): PluginI18nAdapter {
  const store = new Map<string, { 'zh-CN': Record<string, string>; en: Record<string, string> }>()
  return {
    register(namespace, dictionaries) {
      store.set(namespace, dictionaries)
      return () => {
        store.delete(namespace)
      }
    },
    t(namespace, key, params = {}) {
      const entry = store.get(namespace)
      const template = entry?.['zh-CN'][key] ?? entry?.en[key] ?? key
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        Object.prototype.hasOwnProperty.call(params, name)
          ? String(params[name] ?? '')
          : `{{${name}}}`,
      )
    },
  }
}

async function runBounded<T>(
  fn: () => T | Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    return await fn()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new PluginHostError('timeout', `Plugin step "${label}" timed out after ${timeoutMs}ms`),
          )
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class CoworkerPluginHost {
  readonly publicHttp: PluginHttpDispatcher
  readonly adminHttp: PluginHttpDispatcher
  readonly upgrades: PluginUpgradeDispatcher
  readonly extensionPoints: ExtensionPointBus
  readonly events: PluginEventBus

  private readonly cordis: Context
  private readonly logger: PluginLogger
  private readonly dataDir: string
  private readonly workspaceRoot: string
  private readonly core: PluginCoreServices
  private readonly tools?: PluginToolAdapter
  private readonly communicate?: PluginCommunicateAdapter
  private readonly channels?: PluginChannelAdapter
  private readonly i18n: PluginI18nAdapter
  private readonly onDisabledChange?: (disabledIds: string[]) => void | Promise<void>
  private readonly startupTimeoutMs: number
  private readonly effectTimeoutMs: number

  private readonly records = new Map<string, PluginRecord>()
  private readonly disabledIds: Set<string>
  private readonly explicitlyEnabledIds = new Set<string>()
  private readonly pluginConfigs = new Map<string, Record<string, unknown>>()
  private readonly globalServices = new Map<string, { pluginId: string; value: unknown }>()
  private readonly serviceWatchers = new Map<string, Set<ServiceWatcher>>()
  private nextWatcherId = 1
  private started = false
  private shuttingDown = false
  private operationChain: Promise<void> = Promise.resolve()

  constructor(options: CoworkerPluginHostOptions) {
    this.dataDir = options.dataDir
    this.workspaceRoot = options.workspaceRoot
    this.logger = options.logger ?? createDefaultLogger()
    this.core = { ...defaultCoreServices(), ...options.core }
    this.tools = options.tools
    this.communicate = options.communicate
    this.channels = options.channels
    this.i18n = options.i18n ?? createFallbackI18n()
    this.onDisabledChange = options.onDisabledChange
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.effectTimeoutMs = options.effectTimeoutMs ?? DEFAULT_EFFECT_TIMEOUT_MS

    this.disabledIds = new Set(
      (options.disabledPlugins ?? []).map((id) => id.trim()).filter(Boolean),
    )
    for (const [id, cfg] of Object.entries(options.pluginConfigs ?? {})) {
      this.pluginConfigs.set(id, { ...cfg })
    }

    this.publicHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.publicReservedPrefixes ?? DEFAULT_PUBLIC_RESERVED_PREFIXES,
    })
    this.adminHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.adminReservedPrefixes ?? DEFAULT_ADMIN_RESERVED_PREFIXES,
    })
    this.upgrades = new PluginUpgradeDispatcher()
    this.extensionPoints = new ExtensionPointBus(this.logger.child('extensionPoints'))
    this.extensionPoints.define('host', PROMPT_INSTRUCTIONS_EXTENSION_POINT)
    this.events = new PluginEventBus(this.logger.child('events'))

    // Encapsulate Cordis completely and route all internal notices to @coworker/logging.
    this.cordis = new Context()
    const cordisLog = this.logger.child('cordis')
    this.cordis.on('internal/error', (err) => {
      cordisLog.warn('Cordis internal error:', err)
    })
    this.cordis.on('internal/warning', (warn) => {
      cordisLog.debug('Cordis internal warning:', warn)
    })
    this.cordis.on('internal/info', (info) => {
      cordisLog.debug('Cordis internal info:', info)
    })
  }

  /**
   * Registers a top-level plugin with the host. Registered plugins are
   * activated on `start()`, or via `enable(id)` when registered after start.
   */
  register(plugin: CoworkerPlugin): void {
    const manifestIssues = validatePluginManifest(plugin.manifest)
    const id =
      typeof plugin.manifest?.id === 'string' && plugin.manifest.id.trim()
        ? plugin.manifest.id.trim()
        : `invalid:${this.records.size + 1}`

    if (this.records.has(id)) {
      throw new PluginHostError('duplicate_plugin', `Plugin "${id}" is already registered`)
    }

    const record: PluginRecord = {
      id,
      plugin,
      parentId: null,
      parentCordisCtx: this.cordis,
      children: new Set(),
      invalidManifest: manifestIssues.length > 0,
      state: 'registered',
      cleanups: [],
      pendingActivations: [],
      providedGlobalServices: new Set(),
      subtreeServices: new Map(),
      configListeners: new Set(),
    }

    if (manifestIssues.length > 0) {
      record.state = 'degraded'
      record.error = {
        message: `Invalid manifest: ${manifestIssues.join('; ')}`,
        since: new Date().toISOString(),
      }
      this.records.set(id, record)
      this.logger.warn(`Plugin "${id}" rejected due to invalid manifest: ${record.error.message}`)
      if (plugin.manifest?.critical) {
        throw new PluginHostError('invalid_manifest', record.error.message)
      }
      return
    }

    if (plugin.manifest.defaultEnabled === false && !this.disabledIds.has(id)) {
      this.disabledIds.add(id)
    }

    this.records.set(id, record)
  }

  /**
   * Starts all registered top-level plugins in topological dependency order.
   * Non-critical plugin failures are isolated into `degraded` state.
   */
  async start(): Promise<void> {
    return this.serialized(async () => {
      if (this.started) return
      this.shuttingDown = false
      await this.cordis.start()
      this.started = true

      this.detectAndMarkCycles()

      const ordered = this.topologicalOrder(
        [...this.records.values()].filter((r) => r.parentId === null),
      )
      for (const record of ordered) {
        if (record.state === 'degraded') continue
        if (!this.isEnabled(record.id)) {
          record.state = 'disabled'
          continue
        }
        await this.tryActivateRecord(record)
      }
      await this.reconcileWaitingPlugins()
    })
  }

  /**
   * Gracefully shuts down all active plugins (children and dependents first)
   * with per-effect timeout protection, then stops the internal Cordis runtime.
   */
  async shutdown(): Promise<void> {
    return this.serialized(async () => {
      if (this.shuttingDown) return
      this.shuttingDown = true
      const activeTopOrder = this.topologicalOrder([...this.records.values()]).reverse()
      for (const record of activeTopOrder) {
        if (record.state === 'active' || record.state === 'starting') {
          await this.teardownRecord(record, 'stopped')
        } else if (record.state !== 'degraded' && record.state !== 'disabled') {
          record.state = 'stopped'
        }
      }
      this.started = false
      await runBounded(() => this.cordis.stop(), this.effectTimeoutMs, 'cordis.stop').catch(
        (err) => {
          this.logger.warn('Cordis stop timed out or failed:', err)
        },
      )
    })
  }

  has(pluginId: string): boolean {
    return this.records.has(pluginId)
  }

  getService<T>(token: ServiceToken<T>): T | undefined {
    return this.globalServices.get(token.id)?.value as T | undefined
  }

  /**
   * Resolves all active `prompt.instructions` contributions in deterministic
   * priority/id order so system-prompt prefixes stay cache-stable. Faulty
   * contributors are isolated and logged rather than aborting prompt assembly.
   */
  resolvePromptInstructions(): string[] {
    const contributions = [...this.extensionPoints.list(PROMPT_INSTRUCTIONS_EXTENSION_POINT)]
    contributions.sort((a, b) => {
      const priorityDiff = (b.priority ?? 0) - (a.priority ?? 0)
      if (priorityDiff !== 0) return priorityDiff
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    const resolved: string[] = []
    for (const contribution of contributions) {
      try {
        const raw = contribution.resolve()
        if (typeof raw === 'string') {
          const trimmed = raw.trim()
          if (trimmed) resolved.push(trimmed)
        } else if (Array.isArray(raw)) {
          for (const item of raw) {
            if (typeof item === 'string') {
              const trimmed = item.trim()
              if (trimmed) resolved.push(trimmed)
            }
          }
        }
      } catch (error) {
        this.logger.warn(`Prompt instruction contributor "${contribution.id}" failed:`, error)
      }
    }
    return resolved
  }

  /**
   * Returns all nested children and transitive hard dependents that will be
   * stopped if `pluginId` is disabled, ordered in reverse teardown order.
   */
  previewDisable(pluginId: string): string[] {
    const target = this.records.get(pluginId)
    if (!target) return []
    const affected = new Set<string>()
    const queue: string[] = [pluginId]
    while (queue.length > 0) {
      const currentId = queue.shift()!
      const current = this.records.get(currentId)
      if (!current) continue

      for (const childId of current.children) {
        if (!affected.has(childId) && childId !== pluginId) {
          affected.add(childId)
          queue.push(childId)
        }
      }

      const provided = new Set<string>([
        ...current.providedGlobalServices,
        ...(current.plugin.manifest.providesServices ?? []),
      ])

      for (const candidate of this.records.values()) {
        if (candidate.id === pluginId || affected.has(candidate.id)) continue
        const reqs = candidate.plugin.manifest.requires ?? []
        const dependsOnCurrent = reqs.some((req) => req === currentId || provided.has(req))
        if (dependsOnCurrent) {
          affected.add(candidate.id)
          queue.push(candidate.id)
        }
      }
    }

    const affectedRecords = [...affected]
      .map((id) => this.records.get(id))
      .filter((r): r is PluginRecord => Boolean(r))
    return this.topologicalOrder(affectedRecords)
      .reverse()
      .map((r) => r.id)
  }

  async enable(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      if (record.invalidManifest) {
        throw new PluginHostError(
          'invalid_manifest',
          record.error?.message ?? `Plugin "${pluginId}" has an invalid manifest`,
        )
      }
      this.explicitlyEnabledIds.add(pluginId)
      const wasDisabled = this.disabledIds.delete(pluginId)
      if (wasDisabled) {
        await this.persistDisabled()
      }
      record.error = undefined

      // Re-check cycles before activating.
      const cycle = this.findCycleFor(pluginId)
      if (cycle) {
        record.state = 'degraded'
        record.error = {
          message: `Circular plugin dependency detected: ${cycle.join(' -> ')}`,
          since: new Date().toISOString(),
        }
        return this.snapshotOf(record)
      }

      if (record.parentId) {
        const parent = this.records.get(record.parentId)
        if (!parent || parent.state !== 'active') {
          record.state = 'waiting_deps'
          return this.snapshotOf(record)
        }
      }

      if (!this.started) {
        record.state = 'registered'
        return this.snapshotOf(record)
      }

      await this.tryActivateRecord(record)
      await this.reconcileWaitingPlugins()
      return this.snapshotOf(record)
    })
  }

  async disable(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      this.explicitlyEnabledIds.delete(pluginId)
      if (!this.disabledIds.has(pluginId)) {
        this.disabledIds.add(pluginId)
        await this.persistDisabled()
      }

      await this.cascadeStopDependents(pluginId)
      if (record.state === 'active' || record.state === 'starting') {
        await this.teardownRecord(record, 'disabled')
      } else {
        record.state = 'disabled'
        record.error = undefined
      }
      return this.snapshotOf(record)
    })
  }

  async reload(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      if (record.invalidManifest) {
        throw new PluginHostError(
          'invalid_manifest',
          record.error?.message ?? `Plugin "${pluginId}" has an invalid manifest`,
        )
      }
      await this.cascadeStopDependents(pluginId)
      if (record.state === 'active' || record.state === 'starting') {
        await this.teardownRecord(record, 'registered')
      }
      record.error = undefined

      if (!this.isEnabled(pluginId)) {
        record.state = 'disabled'
        return this.snapshotOf(record)
      }
      const cycle = this.findCycleFor(pluginId)
      if (cycle) {
        record.state = 'degraded'
        record.error = {
          message: `Circular plugin dependency detected: ${cycle.join(' -> ')}`,
          since: new Date().toISOString(),
        }
        return this.snapshotOf(record)
      }
      if (!this.started) {
        record.state = 'registered'
        return this.snapshotOf(record)
      }
      await this.tryActivateRecord(record)
      await this.reconcileWaitingPlugins()
      return this.snapshotOf(record)
    })
  }

  async updatePluginConfig(pluginId: string, nextConfig: Record<string, unknown>): Promise<void> {
    return this.serialized(async () => {
      const copy = { ...nextConfig }
      this.pluginConfigs.set(pluginId, copy)
      const record = this.records.get(pluginId)
      if (!record || record.state !== 'active') return
      for (const listener of [...record.configListeners]) {
        try {
          await listener({ ...copy })
        } catch (error) {
          this.logger.warn(`Config listener for plugin "${pluginId}" failed:`, error)
        }
      }
    })
  }

  listSecretConfigDescriptors(): Array<{ pluginId: string; relPath: string }> {
    const out: Array<{ pluginId: string; relPath: string }> = []
    for (const record of this.records.values()) {
      for (const relPath of record.plugin.manifest.secretConfigPaths ?? []) {
        out.push({ pluginId: record.id, relPath })
      }
    }
    return out
  }

  listSecretConfigPaths(): string[] {
    return this.listSecretConfigDescriptors().map(
      ({ pluginId, relPath }) => `plugins.config.${pluginId}.${relPath}`,
    )
  }

  getStatus(pluginId: string): PluginStatusSnapshot | undefined {
    const record = this.records.get(pluginId)
    return record ? this.snapshotOf(record) : undefined
  }

  listStatuses(): PluginStatusSnapshot[] {
    return [...this.records.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((record) => this.snapshotOf(record))
  }

  private snapshotOf(record: PluginRecord): PluginStatusSnapshot {
    const manifest = record.plugin.manifest
    return {
      id: record.id,
      version: manifest.version,
      trustTier: manifest.trustTier,
      displayName: manifest.displayName,
      ...(manifest.description ? { description: manifest.description } : {}),
      state: record.state,
      enabled: this.isEnabled(record.id),
      critical: Boolean(manifest.critical),
      parentId: record.parentId,
      children: [...record.children].sort(),
      requires: [...(manifest.requires ?? [])],
      optionalRequires: [...(manifest.optionalRequires ?? [])],
      cascadeDependents: this.previewDisable(record.id),
      providesServices: [...(manifest.providesServices ?? [])],
      definesExtensionPoints: [...(manifest.definesExtensionPoints ?? [])],
      ...(record.error ? { error: record.error } : {}),
    }
  }

  private isEnabled(pluginId: string): boolean {
    return !this.disabledIds.has(pluginId)
  }

  private async persistDisabled(): Promise<void> {
    if (!this.onDisabledChange) return
    await this.onDisabledChange([...this.disabledIds].sort())
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operationChain.then(task, task)
    this.operationChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private isRequirementSatisfied(record: PluginRecord, req: string): boolean {
    const targetPlugin = this.records.get(req)
    if (targetPlugin) {
      return targetPlugin.state === 'active'
    }
    if (this.globalServices.has(req)) return true
    return this.resolveSubtreeService(record, req) !== undefined
  }

  private areAllRequirementsSatisfied(record: PluginRecord): boolean {
    if (record.parentId) {
      const parent = this.records.get(record.parentId)
      if (!parent || parent.state !== 'active') return false
    }
    const reqs = record.plugin.manifest.requires ?? []
    return reqs.every((req) => this.isRequirementSatisfied(record, req))
  }

  private resolveSubtreeService(record: PluginRecord, tokenId: string): unknown {
    let cursor: PluginRecord | undefined = record
    while (cursor) {
      if (cursor.subtreeServices.has(tokenId)) {
        return cursor.subtreeServices.get(tokenId)
      }
      cursor = cursor.parentId ? this.records.get(cursor.parentId) : undefined
    }
    return undefined
  }

  private async tryActivateRecord(record: PluginRecord): Promise<void> {
    if (record.state === 'active' || record.state === 'starting') return
    if (!this.isEnabled(record.id)) {
      record.state = 'disabled'
      return
    }
    if (!this.areAllRequirementsSatisfied(record)) {
      record.state = 'waiting_deps'
      return
    }

    record.state = 'starting'
    record.error = undefined
    record.cleanups = []
    record.pendingActivations = []
    record.providedGlobalServices.clear()
    record.subtreeServices.clear()
    record.configListeners.clear()

    let capturedCordisCtx: Context | undefined
    const fork = record.parentCordisCtx.plugin({
      name: record.id,
      reusable: true,
      apply(ctx) {
        capturedCordisCtx = ctx
      },
    })
    record.fork = fork
    record.cordisCtx = capturedCordisCtx ?? record.parentCordisCtx
    record.subtreeCordisCtx = record.cordisCtx

    const hostCtx = this.createPluginContext(record)

    try {
      await runBounded(
        async () => {
          await record.plugin.apply(hostCtx)
          if (record.pendingActivations.length > 0) {
            await Promise.all(record.pendingActivations.splice(0))
          }
        },
        this.startupTimeoutMs,
        `${record.id}:apply`,
      )
      record.state = 'active'
      this.logger.info(`Plugin activated: ${record.id}@${record.plugin.manifest.version}`)
    } catch (error) {
      record.pendingActivations.splice(0)
      const message = errorMessage(error)
      this.logger.error(`Plugin "${record.id}" failed to start: ${message}`, error)
      await this.teardownRecord(record, 'degraded')
      record.error = { message, since: new Date().toISOString() }
      if (record.plugin.manifest.critical) {
        throw error
      }
    }
  }

  private async reconcileWaitingPlugins(): Promise<void> {
    let progressed = true
    while (progressed) {
      progressed = false
      const waiting = this.topologicalOrder(
        [...this.records.values()].filter(
          (r) => r.state === 'waiting_deps' || (r.state === 'registered' && this.isEnabled(r.id)),
        ),
      )
      for (const record of waiting) {
        if (!this.isEnabled(record.id)) {
          record.state = 'disabled'
          continue
        }
        if (!this.areAllRequirementsSatisfied(record)) {
          record.state = 'waiting_deps'
          continue
        }
        await this.tryActivateRecord(record)
        if (record.state === 'active') {
          progressed = true
        }
      }
    }
  }

  private async cascadeStopDependents(pluginId: string): Promise<void> {
    const dependents = this.previewDisable(pluginId)
    for (const depId of dependents) {
      const dep = this.records.get(depId)
      if (!dep) continue
      const isNestedUnderStopped = this.isDescendantOf(dep, pluginId)
      if (dep.state === 'active' || dep.state === 'starting') {
        await this.teardownRecord(dep, isNestedUnderStopped ? 'stopped' : 'waiting_deps')
      } else if (!isNestedUnderStopped && this.isEnabled(dep.id) && dep.state !== 'degraded') {
        dep.state = 'waiting_deps'
      }
      if (isNestedUnderStopped) {
        this.detachNestedRecord(dep)
      }
    }
  }

  private isDescendantOf(record: PluginRecord, ancestorId: string): boolean {
    let parentId = record.parentId
    while (parentId) {
      if (parentId === ancestorId) return true
      parentId = this.records.get(parentId)?.parentId ?? null
    }
    return false
  }

  private detachNestedRecord(record: PluginRecord): void {
    if (record.parentId) {
      this.records.get(record.parentId)?.children.delete(record.id)
    }
    this.records.delete(record.id)
  }

  private async teardownRecord(
    record: PluginRecord,
    targetState: PluginLifecycleState,
  ): Promise<void> {
    record.state = 'stopping'

    // Detach any remaining active nested children first (LIFO).
    for (const childId of [...record.children].reverse()) {
      const child = this.records.get(childId)
      if (!child) continue
      if (child.state === 'active' || child.state === 'starting') {
        await this.teardownRecord(child, 'stopped')
      }
      this.detachNestedRecord(child)
    }

    const cleanups = record.cleanups.splice(0).reverse()
    for (const entry of cleanups) {
      try {
        await runBounded(() => entry.fn(), this.effectTimeoutMs, `${record.id}:${entry.label}`)
      } catch (error) {
        this.logger.warn(`Cleanup "${entry.label}" for plugin "${record.id}" failed:`, error)
      }
    }

    // Ensure every global and subtree service owned by this plugin is removed
    // even if a custom cleanup threw.
    for (const serviceId of [...record.providedGlobalServices]) {
      this.removeGlobalService(record, serviceId)
    }
    for (const serviceId of [...record.subtreeServices.keys()]) {
      this.removeSubtreeService(record, serviceId)
    }
    record.configListeners.clear()

    if (record.fork) {
      try {
        record.fork.dispose()
      } catch (error) {
        this.logger.warn(`Cordis fork dispose for plugin "${record.id}" failed:`, error)
      }
      record.fork = undefined
    }
    record.cordisCtx = undefined
    record.subtreeCordisCtx = undefined
    record.state = targetState
  }

  private createPluginContext(record: PluginRecord): PluginHostContext {
    const pluginLogger = this.logger.child(record.id)

    const track = (label: string, fn: Dispose): Dispose => {
      let called = false
      const wrapped: Dispose = async () => {
        if (called) return
        called = true
        const idx = record.cleanups.findIndex((item) => item.fn === wrapped)
        if (idx >= 0) record.cleanups.splice(idx, 1)
        await fn()
      }
      record.cleanups.push({ label, fn: wrapped })
      return wrapped
    }

    const pluginDataDir = path.join(
      this.dataDir,
      'plugins',
      record.id.replace(/[^a-zA-Z0-9._-]/g, '_'),
    )

    return {
      pluginId: record.id,
      dataDir: pluginDataDir,
      workspaceRoot: this.workspaceRoot,
      logger: pluginLogger,

      services: {
        provide: <T>(
          token: ServiceToken<T>,
          implementation: T,
          options?: PluginServiceProvideOptions,
        ): Dispose => {
          const scope = options?.scope ?? 'global'
          const cordisKey = serviceCordisKey(token.id)
          if (scope === 'subtree') {
            if (record.subtreeServices.has(token.id)) {
              throw new PluginHostError(
                'duplicate_service',
                `Subtree service "${token.id}" is already provided by "${record.id}"`,
              )
            }
            record.subtreeServices.set(token.id, implementation)
            const isolated = (record.subtreeCordisCtx ?? this.cordis).isolate(cordisKey)
            record.subtreeCordisCtx = isolated
            const cordisDispose = isolated.set(cordisKey, implementation)
            this.notifySubtreeServiceAvailable(record, token.id, implementation)
            return track(`service:subtree:${token.id}`, () => {
              cordisDispose()
              this.removeSubtreeService(record, token.id)
            })
          }

          const existing = this.globalServices.get(token.id)
          if (existing) {
            throw new PluginHostError(
              'duplicate_service',
              `Global service "${token.id}" is already provided by "${existing.pluginId}"`,
            )
          }
          this.globalServices.set(token.id, { pluginId: record.id, value: implementation })
          record.providedGlobalServices.add(token.id)
          const cordisDispose = (record.cordisCtx ?? this.cordis).set(cordisKey, implementation)
          this.notifyServiceAvailable(token.id, implementation)
          return track(`service:global:${token.id}`, () => {
            cordisDispose()
            this.removeGlobalService(record, token.id)
          })
        },

        use: <T>(token: ServiceToken<T>): T => {
          const value = this.lookupService<T>(record, token)
          if (value === undefined) {
            throw new PluginHostError(
              'missing_service',
              `Plugin "${record.id}" requested unavailable service "${token.id}"`,
            )
          }
          return value
        },

        optional: <T>(token: ServiceToken<T>): T | undefined => {
          return this.lookupService<T>(record, token)
        },

        whenAvailable: <T>(
          token: ServiceToken<T>,
          effect: (impl: T) => void | Dispose,
        ): Dispose => {
          const watcher: ServiceWatcher = {
            id: this.nextWatcherId++,
            pluginId: record.id,
            tokenId: token.id,
            effect: effect as (impl: unknown) => void | Dispose,
          }
          const set = this.serviceWatchers.get(token.id) ?? new Set()
          set.add(watcher)
          this.serviceWatchers.set(token.id, set)

          const current = this.lookupService<T>(record, token)
          if (current !== undefined) {
            this.invokeWatcher(watcher, current)
          }

          return track(`service:watch:${token.id}`, async () => {
            this.serviceWatchers.get(token.id)?.delete(watcher)
            if (watcher.disposeEffect) {
              const fn = watcher.disposeEffect
              watcher.disposeEffect = undefined
              await fn()
            }
          })
        },
      },

      extensionPoints: {
        define: <T>(token: ExtensionPointToken<T>): Dispose => {
          const dispose = this.extensionPoints.define(record.id, token)
          return track(`ext:define:${token.id}`, dispose)
        },
        contribute: <T>(token: ExtensionPointToken<T>, contribution: T): Dispose => {
          const dispose = this.extensionPoints.contribute(record.id, token, contribution)
          return track(`ext:contribute:${token.id}`, dispose)
        },
        list: <T>(token: ExtensionPointToken<T>): readonly T[] => {
          return this.extensionPoints.list(token)
        },
        onChange: <T>(
          token: ExtensionPointToken<T>,
          listener: (items: readonly T[]) => void,
        ): Dispose => {
          const dispose = this.extensionPoints.onChange(token, listener)
          return track(`ext:watch:${token.id}`, dispose)
        },
      },

      plugins: {
        mount: async (subPlugin: CoworkerPlugin): Promise<Dispose> => {
          return await this.mountSubPlugin(record, subPlugin, track)
        },
      },

      tools: {
        register: (tools: readonly Tool[]): Dispose => {
          if (!this.tools) {
            throw new PluginHostError(
              'tools_unavailable',
              'Tool registry is not configured on host',
            )
          }
          const names = tools.map((tool) => tool.definition.name)
          this.tools.registerMany(tools)
          return track(`tools:${names.join(',')}`, () => {
            this.tools?.unregister(names)
          })
        },
      },

      communicate: {
        registerDestination: (provider: CommunicateDestinationProvider): Dispose => {
          if (!this.communicate) {
            throw new PluginHostError(
              'communicate_unavailable',
              'Communicate dispatcher is not configured on host',
            )
          }
          const dispose = this.communicate.registerDestination(provider)
          return track(`communicate:${provider.id}`, dispose)
        },
      },

      channels: {
        register: (
          adapter: ChannelAdapter,
          options?: { management?: PluginChannelManagementProvider },
        ): Dispose => {
          if (!this.channels) {
            throw new PluginHostError(
              'channels_unavailable',
              'Channel registry is not configured on host',
            )
          }
          this.channels.register(adapter, options?.management)
          if (this.channels.isStarted()) {
            const startPromise = this.channels.startOne(adapter.name)
            if (record.state === 'starting') {
              record.pendingActivations.push(startPromise)
            } else {
              void startPromise.catch((error) => {
                pluginLogger.error(`Channel "${adapter.name}" start failed:`, error)
              })
            }
          }
          return track(`channel:${adapter.name}`, async () => {
            await this.channels?.stopOne(adapter.name)
            this.channels?.unregister(adapter.name)
          })
        },
      },

      http: {
        registerRoute: (route) => {
          const dispose = this.publicHttp.register(record.id, route)
          return track(`http:${route.method}:${route.path}`, dispose)
        },
        registerUpgrade: (route) => {
          const dispose = this.upgrades.register(record.id, route)
          return track(`ws:${route.pathPrefix}`, dispose)
        },
      },

      admin: {
        registerRoute: (route) => {
          const dispose = this.adminHttp.register(record.id, { ...route, allowBeforeSetup: false })
          return track(`admin:${route.method}:${route.path}`, dispose)
        },
      },

      timers: {
        setTimeout: (callback, ms) => {
          let active = true
          const handle = setTimeout(() => {
            active = false
            void Promise.resolve()
              .then(callback)
              .catch((error) => {
                pluginLogger.warn('Plugin setTimeout callback failed:', error)
              })
          }, ms)
          handle.unref?.()
          return track(`timer:timeout:${ms}`, () => {
            if (!active) return
            active = false
            clearTimeout(handle)
          })
        },
        setInterval: (callback, ms) => {
          let active = true
          const handle = setInterval(() => {
            if (!active) return
            void Promise.resolve()
              .then(callback)
              .catch((error) => {
                pluginLogger.warn('Plugin setInterval callback failed:', error)
              })
          }, ms)
          handle.unref?.()
          return track(`timer:interval:${ms}`, () => {
            if (!active) return
            active = false
            clearInterval(handle)
          })
        },
      },

      events: {
        on: (token, listener) => {
          const dispose = this.events.on(record.id, token, listener)
          return track(`event:${token.id}`, dispose)
        },
        emit: (token, payload) => {
          this.events.emit(token, payload)
        },
        emitAsync: (token, payload) => {
          return this.events.emitAsync(token, payload)
        },
        bailAsync: (token, payload) => {
          return this.events.bailAsync(token, payload)
        },
      },

      core: this.core,

      config: {
        get: <T = Record<string, unknown>>(): T => {
          return { ...(this.pluginConfigs.get(record.id) ?? {}) } as T
        },
        onChange: (listener) => {
          record.configListeners.add(listener)
          return track('config:onChange', () => {
            record.configListeners.delete(listener)
          })
        },
      },

      i18n: {
        register: (dictionaries) => {
          const dispose = this.i18n.register(record.id, dictionaries)
          return track('i18n:register', dispose)
        },
        t: (key, params) => {
          return this.i18n.t(record.id, key, params)
        },
      },

      effect: (setup, label) => {
        const result = setup()
        if (result && typeof (result as Promise<void | Dispose>).then === 'function') {
          void (result as Promise<void | Dispose>)
            .then((cleanup) => {
              if (typeof cleanup === 'function') {
                if (record.state !== 'starting' && record.state !== 'active') {
                  void Promise.resolve(cleanup()).catch((err) => {
                    pluginLogger.warn(`Late effect cleanup "${label}" failed:`, err)
                  })
                } else {
                  track(`effect:${label}`, cleanup)
                }
              }
            })
            .catch((error) => {
              pluginLogger.warn(`Async effect "${label}" failed:`, error)
            })
        } else if (typeof result === 'function') {
          track(`effect:${label}`, result)
        }
      },
    }
  }

  private async mountSubPlugin(
    parentRecord: PluginRecord,
    subPlugin: CoworkerPlugin,
    trackParent: (label: string, fn: Dispose) => Dispose,
  ): Promise<Dispose> {
    const issues = validatePluginManifest(subPlugin.manifest)
    if (issues.length > 0) {
      throw new PluginHostError(
        'invalid_manifest',
        `Invalid sub-plugin manifest: ${issues.join('; ')}`,
      )
    }
    const id = subPlugin.manifest.id
    if (this.records.has(id)) {
      throw new PluginHostError('duplicate_plugin', `Sub-plugin "${id}" is already registered`)
    }

    const childRecord: PluginRecord = {
      id,
      plugin: subPlugin,
      parentId: parentRecord.id,
      parentCordisCtx: parentRecord.subtreeCordisCtx ?? parentRecord.cordisCtx ?? this.cordis,
      children: new Set(),
      invalidManifest: false,
      state: 'registered',
      cleanups: [],
      pendingActivations: [],
      providedGlobalServices: new Set(),
      subtreeServices: new Map(),
      configListeners: new Set(),
    }

    if (
      subPlugin.manifest.defaultEnabled === false &&
      !this.disabledIds.has(id) &&
      !this.explicitlyEnabledIds.has(id)
    ) {
      this.disabledIds.add(id)
    }

    this.records.set(id, childRecord)
    parentRecord.children.add(id)

    const cycle = this.findCycleFor(id)
    if (cycle) {
      childRecord.state = 'degraded'
      childRecord.error = {
        message: `Circular plugin dependency detected: ${cycle.join(' -> ')}`,
        since: new Date().toISOString(),
      }
      if (subPlugin.manifest.critical) {
        this.detachNestedRecord(childRecord)
        throw new PluginHostError('circular_dependency', childRecord.error.message)
      }
    } else if (!this.isEnabled(id)) {
      childRecord.state = 'disabled'
    } else {
      // Allow child activation even while parent is in `starting` state because
      // `mount()` is commonly called inside parent `apply()`.
      const prevParentState = parentRecord.state
      if (prevParentState === 'starting') {
        parentRecord.state = 'active'
      }
      try {
        await this.tryActivateRecord(childRecord)
      } finally {
        if (prevParentState === 'starting') {
          parentRecord.state = 'starting'
        }
      }
    }

    return trackParent(`subplugin:${id}`, async () => {
      const existing = this.records.get(id)
      if (!existing) return
      await this.cascadeStopDependents(id)
      if (existing.state === 'active' || existing.state === 'starting') {
        await this.teardownRecord(existing, 'stopped')
      }
      this.detachNestedRecord(existing)
    })
  }

  private lookupService<T>(record: PluginRecord, token: ServiceToken<T>): T | undefined {
    const subtree = this.resolveSubtreeService(record, token.id)
    if (subtree !== undefined) return subtree as T
    const global = this.globalServices.get(token.id)
    if (global !== undefined) return global.value as T
    const fromCordis = (record.subtreeCordisCtx ?? record.cordisCtx ?? this.cordis).get(
      serviceCordisKey(token.id),
    )
    return fromCordis as T | undefined
  }

  private notifyServiceAvailable(tokenId: string, impl: unknown): void {
    const watchers = this.serviceWatchers.get(tokenId)
    if (!watchers) return
    for (const watcher of [...watchers]) {
      const watcherRecord = this.records.get(watcher.pluginId)
      if (watcherRecord && this.resolveSubtreeService(watcherRecord, tokenId) !== undefined) {
        continue
      }
      this.invokeWatcher(watcher, impl)
    }
  }

  private notifySubtreeServiceAvailable(owner: PluginRecord, tokenId: string, impl: unknown): void {
    const watchers = this.serviceWatchers.get(tokenId)
    if (!watchers) return
    for (const watcher of [...watchers]) {
      const watcherRecord = this.records.get(watcher.pluginId)
      if (!watcherRecord) continue
      if (watcherRecord.id !== owner.id && !this.isDescendantOf(watcherRecord, owner.id)) continue
      if (watcher.disposeEffect) {
        const prev = watcher.disposeEffect
        watcher.disposeEffect = undefined
        void Promise.resolve(prev()).catch((error) => {
          this.logger.warn(
            `Service watcher cleanup for "${tokenId}" in plugin "${watcher.pluginId}" failed:`,
            error,
          )
        })
      }
      this.invokeWatcher(watcher, impl)
    }
  }

  private removeSubtreeService(owner: PluginRecord, tokenId: string): void {
    if (!owner.subtreeServices.delete(tokenId)) return
    const watchers = this.serviceWatchers.get(tokenId)
    if (!watchers) return
    for (const watcher of [...watchers]) {
      const watcherRecord = this.records.get(watcher.pluginId)
      if (!watcherRecord) continue
      if (watcherRecord.id !== owner.id && !this.isDescendantOf(watcherRecord, owner.id)) continue
      if (watcher.disposeEffect) {
        const fn = watcher.disposeEffect
        watcher.disposeEffect = undefined
        void Promise.resolve(fn()).catch((error) => {
          this.logger.warn(
            `Service watcher cleanup for "${tokenId}" in plugin "${watcher.pluginId}" failed:`,
            error,
          )
        })
      }
      const fallback = this.lookupService(watcherRecord, { id: tokenId })
      if (fallback !== undefined) {
        this.invokeWatcher(watcher, fallback)
      }
    }
  }

  private invokeWatcher(watcher: ServiceWatcher, impl: unknown): void {
    try {
      const cleanup = watcher.effect(impl)
      if (typeof cleanup === 'function') {
        watcher.disposeEffect = cleanup
      }
    } catch (error) {
      this.logger.warn(
        `Service watcher for "${watcher.tokenId}" in plugin "${watcher.pluginId}" failed:`,
        error,
      )
    }
  }

  private removeGlobalService(owner: PluginRecord, tokenId: string): void {
    const current = this.globalServices.get(tokenId)
    if (current?.pluginId !== owner.id) return
    this.globalServices.delete(tokenId)
    owner.providedGlobalServices.delete(tokenId)

    const watchers = this.serviceWatchers.get(tokenId)
    if (!watchers) return
    for (const watcher of [...watchers]) {
      if (watcher.disposeEffect) {
        const fn = watcher.disposeEffect
        watcher.disposeEffect = undefined
        void Promise.resolve(fn()).catch((error) => {
          this.logger.warn(
            `Service watcher cleanup for "${tokenId}" in plugin "${watcher.pluginId}" failed:`,
            error,
          )
        })
      }
    }
  }

  private dependencyEdges(records: readonly PluginRecord[]): Map<string, Set<string>> {
    const serviceProviders = new Map<string, string[]>()
    for (const record of records) {
      const provided = new Set<string>([
        ...(record.plugin.manifest.providesServices ?? []),
        ...record.providedGlobalServices,
      ])
      for (const svc of provided) {
        const list = serviceProviders.get(svc) ?? []
        list.push(record.id)
        serviceProviders.set(svc, list)
      }
    }

    const edges = new Map<string, Set<string>>()
    for (const record of records) {
      const deps = new Set<string>()
      if (record.parentId && this.records.has(record.parentId)) {
        deps.add(record.parentId)
      }
      for (const req of record.plugin.manifest.requires ?? []) {
        if (this.records.has(req)) {
          deps.add(req)
        } else {
          for (const providerId of serviceProviders.get(req) ?? []) {
            if (providerId !== record.id) deps.add(providerId)
          }
        }
      }
      edges.set(record.id, deps)
    }
    return edges
  }

  private findCycleFor(startId: string): string[] | null {
    const edges = this.dependencyEdges([...this.records.values()])
    const state = new Map<string, 'visiting' | 'visited'>()
    const pathStack: string[] = []

    const dfs = (node: string): string[] | null => {
      state.set(node, 'visiting')
      pathStack.push(node)
      for (const dep of edges.get(node) ?? []) {
        if (state.get(dep) === 'visiting') {
          const idx = pathStack.indexOf(dep)
          return [...pathStack.slice(idx), dep]
        }
        if (!state.has(dep)) {
          const found = dfs(dep)
          if (found) return found
        }
      }
      pathStack.pop()
      state.set(node, 'visited')
      return null
    }

    return dfs(startId)
  }

  private detectAndMarkCycles(): void {
    for (const record of this.records.values()) {
      if (record.state === 'degraded') continue
      const cycle = this.findCycleFor(record.id)
      if (!cycle) continue
      const msg = `Circular plugin dependency detected: ${cycle.join(' -> ')}`
      record.state = 'degraded'
      record.error = { message: msg, since: new Date().toISOString() }
      this.logger.error(msg)
      if (record.plugin.manifest.critical) {
        throw new PluginHostError('circular_dependency', msg)
      }
    }
  }

  private topologicalOrder(subset: readonly PluginRecord[]): PluginRecord[] {
    const byId = new Map(subset.map((r) => [r.id, r]))
    const allEdges = this.dependencyEdges([...this.records.values()])
    const visited = new Set<string>()
    const visiting = new Set<string>()
    const result: PluginRecord[] = []

    const visit = (record: PluginRecord): void => {
      if (visited.has(record.id) || visiting.has(record.id)) return
      visiting.add(record.id)
      for (const depId of allEdges.get(record.id) ?? []) {
        const dep = byId.get(depId)
        if (dep) visit(dep)
      }
      visiting.delete(record.id)
      visited.add(record.id)
      result.push(record)
    }

    for (const record of [...subset].sort((a, b) => a.id.localeCompare(b.id))) {
      visit(record)
    }
    return result
  }
}
