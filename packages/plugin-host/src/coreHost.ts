import { Context, UpdateSupersededError, type Fiber } from 'cordis'

/**
 * Plain runtime mirror of Cordis's ambient `const enum FiberState` so
 * `isolatedModules` builds (Vite/Rolldown/esbuild compiling workspace source)
 * never emit broken `FiberState.*` references.
 */
const FIBER_STATE = {
  PENDING: 'PENDING',
  VALIDATING: 'VALIDATING',
  LOADING: 'LOADING',
  ACTIVE: 'ACTIVE',
  UPDATING: 'UPDATING',
  UNLOADING: 'UNLOADING',
  FAILED: 'FAILED',
  DISPOSED: 'DISPOSED',
} as const

type FiberStateValue = (typeof FIBER_STATE)[keyof typeof FIBER_STATE]
import {
  PluginHostError,
  isSafeDocsUrl,
  validatePluginManifest,
  type ConfigApplyMode,
  type ConfigApplyResult,
  type CoworkerPlugin,
  type Dispose,
  type PluginConfigSchema,
  type PluginConfigUpdateControls,
  type PluginHostContext,
  type PluginLifecycleState,
  type PluginLogger,
  type PluginManifest,
  type PluginScopeHandle,
  type PluginServiceProvideOptions,
  type PluginStatusSnapshot,
  type PluginTarget,
  type PluginTeardownReport,
  type ServiceToken,
} from '@coworker/plugin-sdk'
import { PluginEventBus } from './eventBus.js'
import { ExtensionPointBus } from './extensionPoints.js'

/**
 * Runtime a host is assembled for; the browser entry point defaults to
 * `'browser'`. Plugins declaring an incompatible `manifest.target` are
 * rejected before `apply()` instead of failing mid-startup with
 * environment-specific errors.
 */
export type PluginHostTarget = 'node' | 'browser'

/** Emitted whenever a plugin's lifecycle state transitions on the host. */
export interface PluginGraphChangedEvent {
  readonly pluginId: string
  readonly state: PluginLifecycleState
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_EFFECT_TIMEOUT_MS = 5_000

const RESERVED_SHORTCUT_NAMES = new Set<string>([
  'pluginId',
  'trustTier',
  'instanceId',
  'logger',
  'signal',
  'isLive',
  'services',
  'extensionPoints',
  'plugins',
  'events',
  'config',
  'effect',
  'task',
  'createScope',
  'then',
  'catch',
  'finally',
  'toJSON',
  'constructor',
  '__proto__',
  'prototype',
])

const BOUND_SERVICE_MARKER = Symbol('coworker.plugin.boundService')

interface BoundServiceRecord {
  readonly [BOUND_SERVICE_MARKER]: true
  readonly providerPluginId: string
  readonly providerIsLive: () => boolean
  readonly factory: (callerCtx: PluginHostContext) => unknown
}

function isBoundServiceRecord(value: unknown): value is BoundServiceRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    BOUND_SERVICE_MARKER in value &&
    (value as BoundServiceRecord)[BOUND_SERVICE_MARKER] === true
  )
}

function serviceKey(tokenId: string): string {
  return `cw_svc:${tokenId}`
}

function shortcutKey(prop: string): string {
  return `cw_shortcut:${prop}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function manifestStringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function copyLocalizedStrings(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [locale, text] of Object.entries(value as Record<string, unknown>)) {
    if (typeof text === 'string' && text.trim()) out[locale] = text
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Removes an update attempt whose fiber 'update' handler never consumed it
 * (schema validation failed or Cordis superseded the update). Left in place it
 * would be FIFO-shifted by the next update's handler and misattribute state.
 */
function dropPendingUpdateAttempt(record: PluginRecord, attempt: UpdateAttemptState): void {
  const idx = record.pendingUpdateAttempts.indexOf(attempt)
  if (idx >= 0) record.pendingUpdateAttempts.splice(idx, 1)
}

function redactConfigObject(
  source: Record<string, unknown>,
  secretPaths: readonly string[] | undefined,
): Record<string, unknown> {
  const clone = structuredClone(source)
  if (!secretPaths || secretPaths.length === 0) return clone
  for (const relPath of secretPaths) {
    const parts = relPath
      .split('.')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length === 0) continue
    redactAt(clone, parts)
  }
  return clone
}

/**
 * Redacts one secret path. A `*` segment matches every key of the current
 * object (and every element of an array), enabling patterns such as
 * `bots.*.bot_token` for keyed bot instance maps.
 */
function redactAt(cursor: unknown, parts: readonly string[]): void {
  const head = parts[0]
  if (head === undefined) return
  if (head === '*') {
    if (!cursor || typeof cursor !== 'object') return
    for (const key of Object.keys(cursor as Record<string, unknown>)) {
      redactAt((cursor as Record<string, unknown>)[key], parts.slice(1))
    }
    return
  }
  if (!cursor || typeof cursor !== 'object') return
  const rec = cursor as Record<string, unknown>
  if (parts.length === 1) {
    if (Object.prototype.hasOwnProperty.call(rec, head) && rec[head] !== undefined) {
      rec[head] = ''
    }
    return
  }
  redactAt(rec[head], parts.slice(1))
}

/**
 * Minimal console fallback so the isomorphic core never imports
 * `@coworker/logging` (Node-only). The Node and browser entry points inject
 * their own defaults; callers may always pass `options.logger` explicitly.
 */
function createConsoleLogger(scope: string): PluginLogger {
  const wrap = (prefix: string): PluginLogger => ({
    debug: (message, ...args) => console.debug(`[${prefix}]`, message, ...args),
    info: (message, ...args) => console.info(`[${prefix}]`, message, ...args),
    warn: (message, ...args) => console.warn(`[${prefix}]`, message, ...args),
    error: (message, ...args) => console.error(`[${prefix}]`, message, ...args),
    child: (name) => wrap(`${prefix}:${name}`),
  })
  return wrap(scope)
}

/**
 * Yields one macrotask turn so deferred fiber work (inertia, sibling effects)
 * can settle before re-checking. `setImmediate` does not exist in browsers,
 * where `setTimeout(0)` provides the equivalent single-tick yield.
 */
function yieldMacrotask(): Promise<void> {
  const schedule = (globalThis as { setImmediate?: (callback: () => void) => unknown }).setImmediate
  if (typeof schedule === 'function') {
    return new Promise((resolve) => {
      schedule(resolve)
    })
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function runBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    return { timedOut: false, value: await promise }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toStandardSchema(schema?: PluginConfigSchema<unknown>) {
  if (!schema) return undefined
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'coworker-plugin-host',
      async validate(input: unknown) {
        const result = await schema.validate(input)
        return result.ok ? { value: result.value } : { issues: [{ message: result.reason }] }
      },
    },
  }
}

interface SerialCleanupEntry {
  readonly label: string
  readonly fn: Dispose
  done: boolean
}

/**
 * Registers a single Cordis 4 effect that executes all child cleanups strictly
 * serially in reverse (LIFO) order. Cordis 4 runs sibling effects concurrently;
 * errors in any cleanup are logged and recorded without blocking remaining releases.
 */
function createSerialCleanupStack(
  cordisCtx: Context,
  logger: PluginLogger,
  timeoutMs: number,
  errorsOut: string[],
  timedOutLabelsOut: string[],
) {
  const entries: SerialCleanupEntry[] = []

  cordisCtx.effect(
    () => async () => {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!
        if (entry.done) continue
        entry.done = true
        try {
          const res = await runBounded(
            Promise.resolve().then(() => entry.fn()),
            timeoutMs,
          )
          if (res.timedOut) {
            const msg = `Cleanup "${entry.label}" timed out after ${timeoutMs}ms`
            errorsOut.push(msg)
            timedOutLabelsOut.push(entry.label)
            logger.warn(msg)
          }
        } catch (error) {
          const msg = `Cleanup "${entry.label}" failed: ${errorMessage(error)}`
          errorsOut.push(msg)
          logger.warn(msg, error)
        }
      }
      entries.length = 0
    },
    'coworker:serial-lifo-stack',
  )

  return {
    push(label: string, fn: Dispose): Dispose {
      const entry: SerialCleanupEntry = { label, fn, done: false }
      entries.push(entry)
      return async () => {
        if (entry.done) return
        entry.done = true
        const idx = entries.indexOf(entry)
        if (idx >= 0) entries.splice(idx, 1)
        await fn()
      }
    },
  }
}

export interface PluginToggleState {
  readonly disabled: string[]
  readonly enabled: string[]
}

export interface PluginLoadFailureEntry {
  readonly specifier: string
  readonly message: string
}

/**
 * Returns a rejection reason when a plugin's declared `manifest.target` cannot
 * run on a host of `hostTarget`. Omitted plugin targets and `'isomorphic'`
 * always load; this only guards explicit concrete-runtime mismatches.
 */
function targetMismatchReason(
  hostTarget: PluginHostTarget | undefined,
  manifestTarget: PluginTarget | undefined,
): string | undefined {
  if (!hostTarget || !manifestTarget || manifestTarget === 'isomorphic') return undefined
  if (manifestTarget === hostTarget) return undefined
  return `Plugin declares target "${manifestTarget}", which is incompatible with host target "${hostTarget}"`
}

export interface CoworkerPluginHostOptions {
  /**
   * Runtime this host is assembled for (`'node'` on the Node entry point,
   * `'browser'` on the browser entry point). When set, plugins whose
   * `manifest.target` declares a different concrete runtime are rejected
   * before `apply()`; omitted targets keep loading everywhere.
   */
  readonly target?: PluginHostTarget
  readonly disabledPlugins?: readonly string[]
  readonly enabledPlugins?: readonly string[]
  readonly loadFailures?: readonly PluginLoadFailureEntry[]
  readonly pluginConfigs?: Readonly<Record<string, Record<string, unknown>>>
  readonly onDisabledChange?: (disabledIds: string[]) => void | Promise<void>
  readonly onToggleStateChange?: (state: PluginToggleState) => void | Promise<void>
  readonly startupTimeoutMs?: number
  readonly effectTimeoutMs?: number
  readonly logger?: PluginLogger
}

/** Registration-time rejection: invalid manifest or incompatible runtime target. */
interface RegistrationRejection {
  readonly code: 'invalid_manifest' | 'target_mismatch'
  readonly reason: string
}

interface PluginRecord {
  readonly id: string
  readonly plugin: CoworkerPlugin
  readonly parentId: string | null
  readonly parentCordisCtx: Context
  readonly children: Set<string>
  /** Set when the plugin was rejected at registration and may never `apply()`. */
  readonly registrationRejection?: RegistrationRejection
  enabled: boolean
  runtimeFailure?: string
  failureSince?: string
  fiber?: Fiber
  desiredConfig: Record<string, unknown>
  desiredConfigFailed: boolean
  committedConfig?: Record<string, unknown>
  configRevision: number
  /** FIFO queue of in-flight config updates; Cordis runs handlers serially. */
  readonly pendingUpdateAttempts: UpdateAttemptState[]
  /** Abort controller of the currently executing in-place update handler. */
  activeUpdateAbort?: AbortController
  lastTeardown?: PluginTeardownReport
  readonly activeScopes: Map<string, number>
  readonly taskLabels: Map<number, string>
  readonly cleanupErrors: string[]
  readonly timedOutCleanups: string[]
  markExecDead?: () => void
  readonly updateHandlers: Set<
    (
      next: Record<string, unknown>,
      prev: Record<string, unknown>,
      controls: PluginConfigUpdateControls,
    ) => void | Promise<void>
  >
}

/**
 * Per-updateConfig-call state. Kept off the plugin record so concurrent update
 * requests cannot clobber each other's mode/error bookkeeping (the newest
 * request still owns `desiredConfig` via the revision guard below).
 */
interface UpdateAttemptState {
  readonly revision: number
  mode: ConfigApplyMode
  /** Set once the fiber's 'update' handler actually began processing. */
  handlerRan?: boolean
  /** Schema-normalized config observed by the fiber's 'update' handler. */
  normalizedConfig?: Record<string, unknown>
  /** In-place update rejection captured by the fiber's 'update' handler. */
  error?: string
  abort?: AbortController
}

export class CoworkerPluginHost {
  readonly extensionPoints: ExtensionPointBus
  readonly events: PluginEventBus

  private readonly root = new Context()
  private readonly logger: PluginLogger
  private readonly target: PluginHostTarget | undefined
  private readonly onDisabledChange?: (disabledIds: string[]) => void | Promise<void>
  private readonly onToggleStateChange?: (state: PluginToggleState) => void | Promise<void>
  private readonly startupTimeoutMs: number
  private readonly effectTimeoutMs: number

  private readonly records = new Map<string, PluginRecord>()
  private readonly loadFailures = new Map<
    string,
    { readonly id: string; readonly message: string; readonly since: string }
  >()
  private readonly disabledIds: Set<string>
  private readonly explicitlyEnabledIds = new Set<string>()
  private readonly persistedEnabledIds = new Set<string>()
  private readonly savedDesiredConfigs = new Map<string, Record<string, unknown>>()
  private readonly graphChangeListeners = new Set<(event: PluginGraphChangedEvent) => void>()
  private nextInstanceId = 1
  private started = false
  private operationChain: Promise<void> = Promise.resolve()
  private readonly inFlightMutations = new Set<Promise<void>>()

  constructor(options: CoworkerPluginHostOptions = {}) {
    this.target = options.target
    this.logger = options.logger ?? createConsoleLogger('plugin.host')
    this.onDisabledChange = options.onDisabledChange
    this.onToggleStateChange = options.onToggleStateChange
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.effectTimeoutMs = options.effectTimeoutMs ?? DEFAULT_EFFECT_TIMEOUT_MS

    this.disabledIds = new Set(
      (options.disabledPlugins ?? []).map((id) => id.trim()).filter(Boolean),
    )
    // Fail-safe precedence: if a hand-edited config places an ID in both
    // `disabledPlugins` and `enabledPlugins`, `disabled` wins.
    for (const rawId of options.enabledPlugins ?? []) {
      const id = rawId.trim()
      if (!id || this.disabledIds.has(id)) continue
      this.explicitlyEnabledIds.add(id)
      this.persistedEnabledIds.add(id)
    }

    this.extensionPoints = new ExtensionPointBus(this.logger.child('extensionPoints'))
    this.events = new PluginEventBus(this.logger.child('events'))

    const cordisLog = this.logger.child('cordis')
    this.root[Context.components].on('error', (fiber, error) => {
      cordisLog.warn(`Fiber "${fiber.name}" error:`, error)
    })

    // Seed initial desired configs passed at construction.
    this.initialConfigs = options.pluginConfigs ?? {}
    for (const failure of options.loadFailures ?? []) {
      this.recordLoadFailure(failure.specifier, failure.message)
    }
  }

  private readonly initialConfigs: Readonly<Record<string, Record<string, unknown>>>

  register<TConfig = Record<string, unknown>>(plugin: CoworkerPlugin<TConfig>): void {
    const manifestIssues = validatePluginManifest(plugin.manifest)
    const id =
      typeof plugin.manifest?.id === 'string' && plugin.manifest.id.trim()
        ? plugin.manifest.id.trim()
        : `invalid:${this.records.size + 1}`

    if (this.records.has(id)) {
      throw new PluginHostError('duplicate_plugin', `Plugin "${id}" is already registered`)
    }

    const rawPlugin = plugin as unknown as CoworkerPlugin
    const manifest =
      rawPlugin.manifest && typeof rawPlugin.manifest === 'object' ? rawPlugin.manifest : undefined
    const desired = this.initialConfigs[id] ?? rawPlugin.initialConfig ?? {}
    const defaultEnabled = manifest?.defaultEnabled !== false
    const enabled = this.disabledIds.has(id)
      ? false
      : this.explicitlyEnabledIds.has(id)
        ? true
        : defaultEnabled

    const targetIssue = targetMismatchReason(this.target, manifest?.target)
    const registrationRejection: RegistrationRejection | undefined =
      manifestIssues.length > 0
        ? {
            code: 'invalid_manifest',
            reason: `Invalid manifest: ${manifestIssues.join('; ')}`,
          }
        : targetIssue
          ? { code: 'target_mismatch', reason: `Incompatible target: ${targetIssue}` }
          : undefined

    const record: PluginRecord = {
      id,
      plugin: rawPlugin,
      parentId: null,
      parentCordisCtx: this.root,
      children: new Set(),
      registrationRejection,
      enabled,
      desiredConfig: { ...desired },
      desiredConfigFailed: false,
      configRevision: 0,
      pendingUpdateAttempts: [],
      activeScopes: new Map(),
      taskLabels: new Map(),
      cleanupErrors: [],
      timedOutCleanups: [],
      updateHandlers: new Set(),
    }

    if (registrationRejection) {
      record.enabled = false
      record.failureSince = new Date().toISOString()
      this.records.set(id, record)
      this.logger.warn(`Plugin "${id}" rejected before apply(): ${registrationRejection.reason}`)
      if (rawPlugin.manifest?.critical) {
        throw new PluginHostError(registrationRejection.code, registrationRejection.reason)
      }
      return
    }

    this.records.set(id, record)
  }

  /**
   * Subscribes to lifecycle state transitions across registered plugins
   * (start, enable, disable, reload, config-recovery restart, shutdown).
   */
  onGraphChange(listener: (event: PluginGraphChangedEvent) => void): Dispose {
    this.graphChangeListeners.add(listener)
    return () => {
      this.graphChangeListeners.delete(listener)
    }
  }

  private captureStates(): Map<string, PluginLifecycleState> {
    const out = new Map<string, PluginLifecycleState>()
    for (const record of this.records.values()) {
      out.set(record.id, this.deriveState(record))
    }
    return out
  }

  private notifyGraphChanges(
    before: ReadonlyMap<string, PluginLifecycleState>,
    forcePluginId?: string,
  ): void {
    if (this.graphChangeListeners.size === 0) return
    const emitted = new Set<string>()
    for (const record of this.records.values()) {
      const next = this.deriveState(record)
      if (before.get(record.id) !== next || record.id === forcePluginId) {
        emitted.add(record.id)
        const event: PluginGraphChangedEvent = { pluginId: record.id, state: next }
        for (const listener of [...this.graphChangeListeners]) {
          try {
            listener(event)
          } catch (error) {
            this.logger.warn(`Plugin graph-change listener failed for "${record.id}":`, error)
          }
        }
      }
    }
    if (forcePluginId && !emitted.has(forcePluginId)) {
      const record = this.records.get(forcePluginId)
      if (record) {
        const event: PluginGraphChangedEvent = {
          pluginId: forcePluginId,
          state: this.deriveState(record),
        }
        for (const listener of [...this.graphChangeListeners]) {
          try {
            listener(event)
          } catch (error) {
            this.logger.warn(`Plugin graph-change listener failed for "${forcePluginId}":`, error)
          }
        }
      }
    }
  }

  async start(): Promise<void> {
    return this.serialized(async () => {
      if (this.started) return
      const before = this.captureStates()
      this.started = true

      this.warnOnPluginIdHardDependencies()

      const mounted: Array<{ record: PluginRecord; fiber: Fiber }> = []
      for (const record of this.records.values()) {
        if (record.parentId !== null || record.registrationRejection || !record.enabled) continue
        mounted.push({ record, fiber: this.mountFiber(record) })
      }

      await Promise.all(mounted.map(({ record, fiber }) => this.settleStart(record, fiber)))
      await this.awaitConvergence()
      this.warnOnCircularDependencies()
      this.warnOnDanglingExtensions()
      this.notifyGraphChanges(before)

      for (const { record } of mounted) {
        if (record.plugin.manifest.critical && this.deriveState(record) === 'failed') {
          throw new PluginHostError(
            'critical_plugin_failed',
            record.runtimeFailure ?? `Critical plugin "${record.id}" failed to start`,
          )
        }
      }
    })
  }

  async shutdown(): Promise<void> {
    return this.serialized(async () => {
      if (!this.started) return
      const before = this.captureStates()
      // Native Cordis 4 root fiber disposal exits all dependent consumers strictly before providers.
      const res = await runBounded(this.root.fiber.dispose(), this.effectTimeoutMs)
      if (res.timedOut) {
        const lingering = [...this.records.values()].filter((r) => r.fiber && !r.fiber.isDisposed)
        this.logger.warn(
          `Plugin host shutdown timed out after ${this.effectTimeoutMs}ms with lingering fibers: ${lingering.map((r) => r.id).join(', ') || 'none'}`,
        )
      }
      for (const record of this.records.values()) {
        record.fiber = undefined
        record.activeScopes.clear()
      }
      this.started = false
      this.notifyGraphChanges(before)
    })
  }

  has(pluginId: string): boolean {
    return this.records.has(pluginId) || this.loadFailures.has(pluginId)
  }

  /**
   * Surfaces an external plugin specifier that failed pre-registration loading
   * (e.g. rejected v1 manifest, forbidden specifier, or import error) in
   * `listStatuses()` / `getStatus()` with `state: 'rejected'`.
   */
  recordLoadFailure(specifier: string, message: string): void {
    const id = specifier.trim()
    if (!id || this.records.has(id)) return
    this.loadFailures.set(id, {
      id,
      message,
      since: new Date().toISOString(),
    })
  }

  /**
   * Read-only lookup on the root realm (respects service tokens without a global token map).
   */
  getService<T>(token: ServiceToken<T>): T | undefined {
    const raw = this.root.get(serviceKey(token.id))
    if (raw === undefined || isBoundServiceRecord(raw)) return undefined
    return raw as T
  }

  async enable(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const failure = this.loadFailures.get(pluginId)
      if (failure) {
        throw new PluginHostError('invalid_manifest', failure.message)
      }
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      if (record.registrationRejection) {
        throw new PluginHostError(
          record.registrationRejection.code,
          record.registrationRejection.reason,
        )
      }
      const before = this.captureStates()
      record.enabled = true
      this.explicitlyEnabledIds.add(pluginId)
      let changed = this.disabledIds.delete(pluginId)
      if (record.plugin.manifest.defaultEnabled === false) {
        if (!this.persistedEnabledIds.has(pluginId)) {
          this.persistedEnabledIds.add(pluginId)
          changed = true
        }
      } else if (this.persistedEnabledIds.delete(pluginId)) {
        changed = true
      }
      if (changed) {
        await this.persistToggleState()
      }
      record.runtimeFailure = undefined
      record.failureSince = undefined

      if (this.started) {
        if (!record.fiber || record.fiber.isDisposed || record.fiber.state === FIBER_STATE.FAILED) {
          if (record.fiber) await this.disposeFiberBounded(record)
          const launchConfig = this.launchConfigFor(record)
          const fiber = this.mountFiber(record, launchConfig)
          await this.settleStart(record, fiber)
          await this.awaitConvergence()
        }
      }
      this.notifyGraphChanges(before, pluginId)
      return this.snapshotOf(record)
    })
  }

  async disable(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const failure = this.loadFailures.get(pluginId)
      if (failure) {
        throw new PluginHostError('invalid_manifest', failure.message)
      }
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      if (record.plugin.manifest.critical) {
        throw new PluginHostError(
          'critical_plugin_protected',
          `Critical plugin "${pluginId}" cannot be disabled while the host is running`,
        )
      }
      const criticalDependents = this.previewDisable(pluginId).filter(
        (depId) => this.records.get(depId)?.plugin.manifest.critical,
      )
      if (criticalDependents.length > 0) {
        throw new PluginHostError(
          'critical_plugin_protected',
          `Cannot disable "${pluginId}" because critical plugin(s) depend on it: ${criticalDependents.join(', ')}`,
        )
      }
      const before = this.captureStates()
      record.enabled = false
      this.explicitlyEnabledIds.delete(pluginId)
      let changed = this.persistedEnabledIds.delete(pluginId)
      if (!this.disabledIds.has(pluginId)) {
        this.disabledIds.add(pluginId)
        changed = true
      }
      if (changed) {
        await this.persistToggleState()
      }
      if (record.fiber) {
        await this.disposeFiberBounded(record)
        await this.awaitConvergence()
      }
      this.extensionPoints.clearRejectionsForPlugin(pluginId)
      this.notifyGraphChanges(before, pluginId)
      return this.snapshotOf(record)
    })
  }

  async reload(pluginId: string): Promise<PluginStatusSnapshot> {
    return this.serialized(async () => {
      const failure = this.loadFailures.get(pluginId)
      if (failure) {
        throw new PluginHostError('invalid_manifest', failure.message)
      }
      const record = this.records.get(pluginId)
      if (!record) {
        throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
      }
      if (record.registrationRejection) {
        throw new PluginHostError(
          record.registrationRejection.code,
          record.registrationRejection.reason,
        )
      }
      if (!record.enabled || !this.started) {
        return this.snapshotOf(record)
      }
      const before = this.captureStates()
      this.extensionPoints.clearRejectionsForPlugin(pluginId)
      // Recover with the last successfully committed config only when the latest
      // desired config failed to start; otherwise honor the latest valid desiredConfig.
      const launchConfig = this.launchConfigFor(record)
      if (record.fiber && !record.fiber.isDisposed) {
        if (record.fiber.state === FIBER_STATE.FAILED) {
          await this.disposeFiberBounded(record)
          const fiber = this.mountFiber(record, launchConfig)
          await this.settleStart(record, fiber)
        } else {
          record.fiber.config = { ...launchConfig }
          record.fiber.restart()
          await this.settleStart(record, record.fiber)
        }
      } else {
        const fiber = this.mountFiber(record, launchConfig)
        await this.settleStart(record, fiber)
      }
      await this.awaitConvergence()
      this.notifyGraphChanges(before, pluginId)
      return this.snapshotOf(record)
    })
  }

  /**
   * Waits for any in-flight lifecycle mutations (`start`, `shutdown`, `enable`,
   * `disable`, `reload`, `updateConfig`) to settle, bounded by `timeoutMs`
   * (default 5000ms) and an optional `AbortSignal`. Returns immediately when no
   * mutation is in progress.
   */
  async waitForSettled(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (this.inFlightMutations.size === 0) return
    const signal = options.signal
    if (signal?.aborted) return
    const timeoutMs = options.timeoutMs ?? 5_000

    let stopped = false
    const drain = async (): Promise<void> => {
      while (!stopped && this.inFlightMutations.size > 0) {
        await Promise.all([...this.inFlightMutations])
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const racers: Array<Promise<void>> = [drain()]
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      racers.push(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
            ;(timer as { unref?: () => void }).unref?.()
          }
        }),
      )
    }
    if (signal) {
      racers.push(
        new Promise<void>((resolve) => {
          onAbort = () => resolve()
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      )
    }
    try {
      await Promise.race(racers)
    } finally {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async updateConfig(
    pluginId: string,
    nextConfig: Record<string, unknown>,
  ): Promise<ConfigApplyResult> {
    return this.trackMutation(() => this.updateConfigInternal(pluginId, nextConfig))
  }

  private async updateConfigInternal(
    pluginId: string,
    nextConfig: Record<string, unknown>,
  ): Promise<ConfigApplyResult> {
    const failure = this.loadFailures.get(pluginId)
    if (failure) {
      throw new PluginHostError('invalid_manifest', failure.message)
    }
    const record = this.records.get(pluginId)
    if (!record) {
      throw new PluginHostError('unknown_plugin', `Unknown plugin: ${pluginId}`)
    }
    if (record.registrationRejection) {
      throw new PluginHostError(
        record.registrationRejection.code,
        record.registrationRejection.reason,
      )
    }

    // Hot-path eligibility is re-checked inside the operation lock below:
    // start()/enable() may have mounted the fiber while this request was queued.
    if (!this.isUpdateHotEligible(record)) {
      const cold = await this.serialized(async (): Promise<ConfigApplyResult | null> => {
        if (this.isUpdateHotEligible(record)) return null
        if (record.plugin.configSchema) {
          const checked = await record.plugin.configSchema.validate(nextConfig)
          if (!checked.ok) {
            return {
              accepted: false,
              applied: false,
              revision: record.configRevision,
              status: 'validation_failed',
              reason: checked.reason,
            }
          }
          // Adopt the schema-normalized output so remounts launch with the
          // validated config instead of the raw request payload.
          nextConfig = (checked.value ?? nextConfig) as Record<string, unknown>
        }
        const revision = ++record.configRevision
        record.desiredConfig = { ...nextConfig }
        record.desiredConfigFailed = false
        this.savedDesiredConfigs.set(pluginId, { ...nextConfig })

        // If the plugin is disabled or host has not started yet, persist desiredConfig
        // without launching the plugin.
        if (!record.enabled || !this.started) {
          return {
            accepted: true,
            applied: false,
            revision,
            status: 'pending_enable',
          }
        }

        // If the Fiber is mounted in PENDING (waiting_deps), remount it with the latest config
        // because Cordis 4 already cached the initial validated config before entering PENDING.
        if (
          record.fiber &&
          !record.fiber.isDisposed &&
          record.fiber.state === FIBER_STATE.PENDING
        ) {
          await record.fiber.dispose()
          this.mountFiber(record, nextConfig)
          return {
            accepted: true,
            applied: false,
            revision,
            status: 'pending_enable',
          }
        }

        // If an enabled plugin is currently failed/unmounted, attempt recovery immediately
        // using the newly validated config under the unified startupTimeoutMs guard.
        const before = this.captureStates()
        if (record.fiber && !record.fiber.isDisposed) {
          await this.disposeFiberBounded(record)
        }
        const fiber = this.mountFiber(record, nextConfig)
        const outcome = await this.settleStart(record, fiber)
        if (outcome.timedOut || outcome.state === FIBER_STATE.FAILED) {
          record.desiredConfigFailed = true
          this.notifyGraphChanges(before, pluginId)
          return {
            accepted: true,
            applied: false,
            revision,
            mode: 'restart',
            status: 'apply_failed',
            reason: record.runtimeFailure,
          }
        }
        await this.awaitConvergence()
        this.notifyGraphChanges(before, pluginId)
        return {
          accepted: true,
          applied: true,
          revision,
          mode: 'restart',
          status: 'applied_now',
        }
      })
      if (cold !== null) return cold
    }

    const fiber = record.fiber
    if (!fiber || fiber.isDisposed) {
      // Unreachable in practice: eligibility was just re-checked and the cold
      // path either returned or handed back to this in-place update.
      return {
        accepted: true,
        applied: false,
        revision: record.configRevision,
        status: 'superseded',
      }
    }
    const before = this.captureStates()
    const revision = ++record.configRevision
    const attempt: UpdateAttemptState = { revision, mode: 'in_place' as ConfigApplyMode }
    record.pendingUpdateAttempts.push(attempt)
    // Invalidate a still-running in-place update handler right away instead of
    // waiting for Cordis to serialize the next 'update' event up to it.
    record.activeUpdateAbort?.abort()
    try {
      await fiber.update({ ...nextConfig })
    } catch (error) {
      if (UpdateSupersededError.is(error)) {
        dropPendingUpdateAttempt(record, attempt)
        return { accepted: true, applied: false, revision, status: 'superseded' }
      }
      if (record.fiber !== fiber || !record.enabled || fiber.isDisposed) {
        dropPendingUpdateAttempt(record, attempt)
        return { accepted: true, applied: false, revision, status: 'superseded' }
      }
      // Schema validation failures happen inside Cordis before any 'update'
      // handler runs, so an untouched attempt means the config was rejected.
      const isValidation = record.plugin.configSchema !== undefined && !attempt.handlerRan
      if (!attempt.handlerRan) {
        dropPendingUpdateAttempt(record, attempt)
      }
      return {
        accepted: !isValidation,
        applied: false,
        revision,
        ...(attempt.handlerRan ? { mode: attempt.mode } : {}),
        status: isValidation ? 'validation_failed' : 'apply_failed',
        reason: errorMessage(error),
      }
    }

    if (record.fiber !== fiber || !record.enabled || fiber.isDisposed) {
      return {
        accepted: true,
        applied: false,
        revision,
        status: 'superseded',
      }
    }

    const outcome = await this.settleStart(record, fiber)
    if (attempt.error !== undefined) {
      if (record.committedConfig && record.fiber === fiber && !fiber.isDisposed) {
        fiber.config = { ...record.committedConfig }
      }
      return {
        accepted: true,
        applied: false,
        revision,
        mode: attempt.mode,
        status: 'apply_failed',
        reason: attempt.error,
      }
    }

    if (outcome.timedOut || outcome.state === FIBER_STATE.FAILED) {
      // Only the newest request may publish desired state: an older request
      // observing a failure must not overwrite a newer request's config.
      if (record.configRevision === revision) {
        record.desiredConfig = { ...nextConfig }
        this.savedDesiredConfigs.set(pluginId, { ...nextConfig })
      }
      record.desiredConfigFailed = true
      this.notifyGraphChanges(before, pluginId)
      return {
        accepted: true,
        applied: false,
        revision,
        mode: attempt.mode,
        status: 'apply_failed',
        reason: record.runtimeFailure,
      }
    }

    if (record.fiber !== fiber || !record.enabled || fiber.isDisposed) {
      return {
        accepted: true,
        applied: false,
        revision,
        status: 'superseded',
      }
    }
    if (record.configRevision !== revision) {
      // A newer updateConfig request arrived while this one was settling; it
      // owns desiredConfig and reports the applied_now outcome.
      return {
        accepted: true,
        applied: false,
        revision,
        status: 'superseded',
      }
    }

    const effectiveCfg = attempt.normalizedConfig ?? nextConfig
    record.desiredConfig = { ...effectiveCfg }
    this.savedDesiredConfigs.set(pluginId, { ...effectiveCfg })
    record.desiredConfigFailed = false
    await this.awaitConvergence()
    return {
      accepted: true,
      applied: true,
      revision,
      mode: attempt.mode,
      status: 'applied_now',
    }
  }

  /** Whether an in-place config update can run against the mounted fiber. */
  private isUpdateHotEligible(record: PluginRecord): boolean {
    return (
      record.enabled &&
      this.started &&
      record.fiber !== undefined &&
      record.fiber.isReady &&
      !record.fiber.isDisposed
    )
  }

  /**
   * Read-only preview of transitive hard dependents and nested children that
   * will stop when `pluginId` is disabled. Never drives runtime teardown.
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
      const provided = new Set<string>(
        manifestStringList(current.plugin.manifest?.providesServices),
      )
      for (const candidate of this.records.values()) {
        if (candidate.id === pluginId || affected.has(candidate.id)) continue
        const reqs = manifestStringList(candidate.plugin.manifest?.requires)
        if (reqs.some((req) => provided.has(req))) {
          affected.add(candidate.id)
          queue.push(candidate.id)
        }
      }
    }
    return [...affected].sort()
  }

  listSecretConfigDescriptors(): Array<{ pluginId: string; relPath: string }> {
    const out: Array<{ pluginId: string; relPath: string }> = []
    for (const record of this.records.values()) {
      for (const relPath of manifestStringList(record.plugin.manifest?.secretConfigPaths)) {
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

  /** Plugin-declared config map paths replaceable atomically as whole tables. */
  listAtomicConfigDescriptors(): Array<{ pluginId: string; relPath: string }> {
    const out: Array<{ pluginId: string; relPath: string }> = []
    for (const record of this.records.values()) {
      for (const relPath of manifestStringList(record.plugin.manifest?.atomicConfigPaths)) {
        out.push({ pluginId: record.id, relPath })
      }
    }
    return out
  }

  listAtomicConfigPaths(): string[] {
    return this.listAtomicConfigDescriptors().map(
      ({ pluginId, relPath }) => `plugins.config.${pluginId}.${relPath}`,
    )
  }

  getStatus(pluginId: string): PluginStatusSnapshot | undefined {
    const record = this.records.get(pluginId)
    if (record) return this.snapshotOf(record)
    const failure = this.loadFailures.get(pluginId)
    return failure ? this.snapshotOfLoadFailure(failure) : undefined
  }

  listStatuses(): PluginStatusSnapshot[] {
    const registered = [...this.records.values()].map((record) => this.snapshotOf(record))
    const failedLoads = [...this.loadFailures.values()].map((failure) =>
      this.snapshotOfLoadFailure(failure),
    )
    return [...registered, ...failedLoads].sort((a, b) => a.id.localeCompare(b.id))
  }

  getLastTeardownReport(pluginId: string): PluginTeardownReport | undefined {
    return this.records.get(pluginId)?.lastTeardown
  }

  /**
   * Checks whether any plugin's `requires` lists a registered plugin ID instead
   * of a service capability token ID.
   */
  diagnoseDependencyDeclarations(): Array<{ pluginId: string; invalidRequires: string[] }> {
    const providedServices = new Set<string>()
    for (const record of this.records.values()) {
      for (const svc of manifestStringList(record.plugin.manifest?.providesServices)) {
        providedServices.add(svc)
      }
    }
    const issues: Array<{ pluginId: string; invalidRequires: string[] }> = []
    for (const record of this.records.values()) {
      const bad = manifestStringList(record.plugin.manifest?.requires).filter(
        (req) => this.records.has(req) && !providedServices.has(req),
      )
      if (bad.length > 0) {
        issues.push({ pluginId: record.id, invalidRequires: bad })
      }
    }
    return issues
  }

  /**
   * Read-only diagnostic detecting service-capability dependency cycles among
   * enabled plugins (never drives Cordis scheduling).
   */
  diagnoseCircularDependencies(): string[][] {
    const enabledRecords = [...this.records.values()].filter(
      (r) => r.enabled && !r.registrationRejection,
    )
    const serviceProviders = new Map<string, string[]>()
    for (const record of enabledRecords) {
      for (const svc of record.plugin.manifest.providesServices ?? []) {
        const list = serviceProviders.get(svc) ?? []
        list.push(record.id)
        serviceProviders.set(svc, list)
      }
    }
    const depsOf = new Map<string, string[]>()
    for (const record of enabledRecords) {
      const targets = new Set<string>()
      for (const req of record.plugin.manifest.requires ?? []) {
        for (const provId of serviceProviders.get(req) ?? []) {
          if (provId !== record.id) targets.add(provId)
        }
      }
      depsOf.set(record.id, [...targets].sort())
    }

    const state = new Map<string, 'visiting' | 'visited'>()
    const pathStack: string[] = []
    const seenKeys = new Set<string>()
    const cycles: string[][] = []

    const visit = (id: string) => {
      state.set(id, 'visiting')
      pathStack.push(id)
      for (const dep of depsOf.get(id) ?? []) {
        const s = state.get(dep)
        if (s === 'visiting') {
          const idx = pathStack.indexOf(dep)
          const cycle = [...pathStack.slice(idx), dep]
          const canonical = [...cycle.slice(0, -1)].sort().join('|')
          if (!seenKeys.has(canonical)) {
            seenKeys.add(canonical)
            cycles.push(cycle)
          }
        } else if (!s) {
          visit(dep)
        }
      }
      pathStack.pop()
      state.set(id, 'visited')
    }

    for (const record of enabledRecords.sort((a, b) => a.id.localeCompare(b.id))) {
      if (!state.has(record.id)) visit(record.id)
    }
    return cycles
  }

  private warnOnPluginIdHardDependencies(): void {
    for (const issue of this.diagnoseDependencyDeclarations()) {
      this.logger.warn(
        `Plugin "${issue.pluginId}" declares plugin ID(s) in manifest.requires (${issue.invalidRequires.join(', ')}); SDK v2 requires service capability token IDs.`,
      )
    }
  }

  private warnOnCircularDependencies(): void {
    for (const cycle of this.diagnoseCircularDependencies()) {
      this.logger.warn(`Circular plugin dependency detected: ${cycle.join(' -> ')}`)
    }
  }

  private launchConfigFor(record: PluginRecord): Record<string, unknown> {
    if (record.desiredConfigFailed && record.committedConfig) {
      record.desiredConfig = { ...record.committedConfig }
      record.desiredConfigFailed = false
      this.savedDesiredConfigs.set(record.id, { ...record.desiredConfig })
    }
    return record.desiredConfig
  }

  private warnOnDanglingExtensions(): void {
    const snap = this.extensionPoints.snapshot()
    for (const item of snap.pending) {
      this.logger.warn(
        `Extension point "${item.tokenId}" has ${item.count} pending contribution(s) with no active definition (contributors: ${item.contributors.join(', ')})`,
      )
    }
  }

  private trackMutation<T>(task: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(task)
    const settled = pending.then(
      () => undefined,
      () => undefined,
    )
    this.inFlightMutations.add(settled)
    void settled.finally(() => {
      this.inFlightMutations.delete(settled)
    })
    return pending
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    return this.trackMutation(() => {
      const next = this.operationChain.then(task, task)
      this.operationChain = next.then(
        () => undefined,
        () => undefined,
      )
      return next
    })
  }

  private async persistToggleState(): Promise<void> {
    const disabled = [...this.disabledIds].sort()
    const enabled = [...this.persistedEnabledIds].sort()
    if (this.onToggleStateChange) {
      await this.onToggleStateChange({ disabled, enabled })
      return
    }
    if (this.onDisabledChange) {
      await this.onDisabledChange(disabled)
    }
  }

  private mountFiber(record: PluginRecord, configOverride?: Record<string, unknown>): Fiber {
    record.runtimeFailure = undefined
    record.failureSince = undefined
    const deps = (record.plugin.manifest.requires ?? []).map(serviceKey)
    const startConfig = configOverride ?? record.desiredConfig

    const fiber = record.parentCordisCtx.use(
      {
        name: record.id,
        inject: deps,
        Config: toStandardSchema(
          record.plugin.configSchema as PluginConfigSchema<unknown> | undefined,
        ),
        apply: async (cordisCtx: Context, validatedConfig: Record<string, unknown>) => {
          const instanceId = this.nextInstanceId++
          record.cleanupErrors.length = 0
          record.timedOutCleanups.length = 0
          record.updateHandlers.clear()
          record.activeScopes.clear()
          record.taskLabels.clear()
          this.extensionPoints.clearRejectionsForPlugin(record.id)

          const stack = createSerialCleanupStack(
            cordisCtx,
            this.logger.child(record.id),
            this.effectTimeoutMs,
            record.cleanupErrors,
            record.timedOutCleanups,
          )
          const execKillers = new Set<() => void>()
          record.markExecDead = () => {
            for (const kill of [...execKillers]) kill()
          }
          const liveConfigBox = { value: { ...(validatedConfig ?? record.desiredConfig) } }
          const taskCounter = { value: 1 }
          const localShortcuts = Object.create(null) as Record<string, string>
          let activeUpdateAbort: AbortController | undefined

          const pluginCtx = this.createPluginContext(
            record,
            cordisCtx,
            instanceId,
            stack,
            execKillers,
            taskCounter,
            liveConfigBox,
            localShortcuts,
            false,
          )

          cordisCtx.fiber.on(
            'update',
            async (nextCfg: Record<string, unknown>, restart: () => Promise<void> | void) => {
              // Per-attempt state: concurrent updateConfig calls are serialized
              // by Cordis here, so FIFO-shift the attempt this event belongs to.
              const attempt =
                record.pendingUpdateAttempts.shift() ??
                ({ revision: record.configRevision, mode: 'in_place' } as UpdateAttemptState)
              attempt.handlerRan = true
              attempt.normalizedConfig = { ...nextCfg }
              // Plugins that do not register any `ctx.config.onUpdate` handler
              // only read config in `apply()`; restart the Fiber instead of
              // silently claiming an in-place hot apply.
              if (record.updateHandlers.size === 0) {
                attempt.mode = 'restart'
                await restart()
                return
              }
              const abort = new AbortController()
              attempt.abort = abort
              record.activeUpdateAbort = abort
              activeUpdateAbort?.abort()
              activeUpdateAbort = abort
              const prev = { ...liveConfigBox.value }
              try {
                for (const handler of [...record.updateHandlers]) {
                  await handler({ ...nextCfg }, prev, {
                    signal: abort.signal,
                    requestRestart: () => {
                      attempt.mode = 'restart'
                    },
                  })
                }
              } catch (error) {
                if (abort.signal.aborted) return
                if (attempt.mode !== 'restart') {
                  // Keep running Fiber alive on rejected in-place update without advancing liveConfigBox.
                  attempt.error = errorMessage(error)
                  return
                }
                throw error
              } finally {
                if (record.activeUpdateAbort === abort) record.activeUpdateAbort = undefined
              }
              if (abort.signal.aborted) return
              if (attempt.mode === 'restart') {
                await restart()
              } else {
                liveConfigBox.value = { ...nextCfg }
                record.committedConfig = { ...nextCfg }
              }
            },
          )

          const cleanup = await record.plugin.apply(pluginCtx)
          if (typeof cleanup === 'function') {
            if (!pluginCtx.isLive()) {
              await cleanup()
            } else {
              stack.push('apply:return', cleanup)
            }
          }
          if (!pluginCtx.isLive()) return
          record.committedConfig = { ...liveConfigBox.value }
          record.desiredConfigFailed = false
          this.logger.info(`Plugin activated: ${record.id}@${record.plugin.manifest.version}`)
        },
      },
      { ...startConfig },
    )

    record.fiber = fiber
    return fiber
  }

  private createPluginContext(
    record: PluginRecord,
    cordisCtx: Context,
    instanceId: number,
    stack: ReturnType<typeof createSerialCleanupStack>,
    execKillers: Set<() => void>,
    taskCounter: { value: number },
    liveConfigBox: { value: Record<string, unknown> },
    shortcutMap: Record<string, string>,
    isIsolatedScope: boolean,
    scopeName?: string,
    isAliveOverride?: () => boolean,
  ): PluginHostContext {
    // Per-execution liveness flag ensures stale Context references stay permanently dead
    // after fiber.restart() OR startup timeout while an un-abortable apply() is still settling.
    let execAlive = true
    const killExec = () => {
      execAlive = false
      execKillers.delete(killExec)
    }
    execKillers.add(killExec)
    stack.push(`exec-alive#${instanceId}`, killExec)

    const isLive = (): boolean =>
      execAlive && cordisCtx.fiber.isLive && (isAliveOverride ? isAliveOverride() : true)

    const assertLive = (operation: string): void => {
      if (!isLive()) {
        throw new PluginHostError(
          'inactive_context',
          `Cannot call "${operation}" on inactive context "${record.id}#${instanceId}"`,
        )
      }
    }

    const pluginLogger = this.logger.child(scopeName ? `${record.id}:${scopeName}` : record.id)

    const validateShortcut = (prop: string, tokenId: string): void => {
      const trimmed = prop.trim()
      if (
        !trimmed ||
        trimmed !== prop ||
        RESERVED_SHORTCUT_NAMES.has(prop) ||
        prop in Object.prototype
      ) {
        throw new PluginHostError(
          'reserved_shortcut',
          `Shortcut "${prop}" is reserved and cannot be registered on PluginHostContext`,
        )
      }
      const existingLocal = Object.prototype.hasOwnProperty.call(shortcutMap, prop)
        ? shortcutMap[prop]
        : undefined
      if (existingLocal && existingLocal !== tokenId) {
        throw new PluginHostError(
          'duplicate_shortcut',
          `Shortcut "${prop}" is already bound to "${existingLocal}" in this scope`,
        )
      }
      if (!isIsolatedScope) {
        const existingRealm = cordisCtx.get(shortcutKey(prop)) as string | undefined
        if (existingRealm !== undefined && existingRealm !== tokenId) {
          throw new PluginHostError(
            'duplicate_shortcut',
            `Shortcut "${prop}" is already bound to "${existingRealm}" in this realm`,
          )
        }
      }
    }

    const registerShortcut = (prop: string, tokenId: string): Dispose => {
      validateShortcut(prop, tokenId)

      if (isIsolatedScope) {
        shortcutMap[prop] = tokenId
        return stack.push(`shortcut:local:${prop}`, () => {
          if (shortcutMap[prop] === tokenId) {
            delete shortcutMap[prop]
          }
        })
      }

      const key = shortcutKey(prop)
      const existingRealm = cordisCtx.get(key) as string | undefined
      if (existingRealm !== undefined) {
        return () => undefined
      }
      const release = cordisCtx.provide(key as never, tokenId as never)
      return stack.push(`shortcut:realm:${prop}`, () => release())
    }

    const resolveService = <T>(token: ServiceToken<T>): T | undefined => {
      const raw = cordisCtx.get(serviceKey(token.id))
      if (raw === undefined) return undefined
      if (isBoundServiceRecord(raw)) {
        if (!raw.providerIsLive()) return undefined
        const bound = raw.factory(proxiedCtx)
        const assertProviderLive = (member: string) => {
          if (!raw.providerIsLive()) {
            throw new PluginHostError(
              'inactive_provider',
              `Cannot call "${member}" on service "${token.id}" because provider "${raw.providerPluginId}" is no longer active`,
            )
          }
        }
        if (typeof bound === 'function') {
          return ((...args: unknown[]) => {
            assertProviderLive('call')
            return (bound as (...a: unknown[]) => unknown)(...args)
          }) as T
        }
        if (typeof bound === 'object' && bound !== null) {
          return new Proxy(bound as Record<string, unknown>, {
            get(target, prop, receiver) {
              const value = Reflect.get(target, prop, receiver)
              if (typeof value === 'function') {
                return (...args: unknown[]) => {
                  assertProviderLive(String(prop))
                  return (value as (...a: unknown[]) => unknown).apply(target, args)
                }
              }
              return value
            },
          }) as T
        }
        return bound as T
      }
      return raw as T
    }

    const baseCtx: PluginHostContext = {
      pluginId: scopeName ? `${record.id}:${scopeName}` : record.id,
      trustTier: record.plugin.manifest.trustTier,
      instanceId,
      logger: pluginLogger,
      signal: cordisCtx.fiber.signal,
      isLive,

      services: {
        provide: <T>(
          token: ServiceToken<T>,
          implementation: T,
          options?: PluginServiceProvideOptions,
        ): Dispose => {
          assertLive('services.provide')
          if (options?.shortcut !== undefined) {
            validateShortcut(options.shortcut, token.id)
          }
          const release = cordisCtx.provide(serviceKey(token.id) as never, implementation as never)
          let releaseShortcut: Dispose | undefined
          if (options?.shortcut !== undefined) {
            try {
              releaseShortcut = registerShortcut(options.shortcut, token.id)
            } catch (error) {
              void release()
              throw error
            }
          }
          return async () => {
            if (releaseShortcut) await releaseShortcut()
            await release()
          }
        },

        provideBound: <T>(
          token: ServiceToken<T>,
          factory: (callerCtx: PluginHostContext) => T,
          options?: PluginServiceProvideOptions,
        ): Dispose => {
          assertLive('services.provideBound')
          if (options?.shortcut !== undefined) {
            validateShortcut(options.shortcut, token.id)
          }
          let serviceActive = true
          const markRevoked = () => {
            serviceActive = false
          }
          const cancelRevokeTrack = stack.push(`bound-service:${token.id}`, markRevoked)
          const boundRecord: BoundServiceRecord = {
            [BOUND_SERVICE_MARKER]: true,
            providerPluginId: record.id,
            providerIsLive: () => serviceActive && isLive(),
            factory: factory as (callerCtx: PluginHostContext) => unknown,
          }
          // Stored directly inside Cordis 4's isolation realm (zero host-global Token Map!).
          const release = cordisCtx.provide(serviceKey(token.id) as never, boundRecord as never)
          let releaseShortcut: Dispose | undefined
          if (options?.shortcut !== undefined) {
            try {
              releaseShortcut = registerShortcut(options.shortcut, token.id)
            } catch (error) {
              serviceActive = false
              void cancelRevokeTrack()
              void release()
              throw error
            }
          }
          return async () => {
            serviceActive = false
            await cancelRevokeTrack()
            if (releaseShortcut) await releaseShortcut()
            await release()
          }
        },

        get: resolveService,
        optional: resolveService,

        use: <T>(token: ServiceToken<T>): T => {
          const val = resolveService(token)
          if (val === undefined) {
            throw new PluginHostError(
              'missing_service',
              `Plugin "${record.id}" requested unavailable service "${token.id}"`,
            )
          }
          return val
        },

        require: <T>(token: ServiceToken<T>): T => {
          const val = resolveService(token)
          if (val === undefined) {
            throw new PluginHostError(
              'missing_service',
              `Plugin "${record.id}" requested unavailable service "${token.id}"`,
            )
          }
          return val
        },

        inject: (deps, setup) => {
          assertLive('services.inject')
          const depKeys = deps.map((d) => serviceKey(d.id))
          const childFiber = cordisCtx.inject(depKeys, (subCtx) => {
            const subStack = createSerialCleanupStack(
              subCtx,
              pluginLogger,
              this.effectTimeoutMs,
              record.cleanupErrors,
              record.timedOutCleanups,
            )
            const subShortcuts = Object.create(shortcutMap) as Record<string, string>
            const subPluginCtx = this.createPluginContext(
              record,
              subCtx,
              this.nextInstanceId++,
              subStack,
              execKillers,
              taskCounter,
              liveConfigBox,
              subShortcuts,
              isIsolatedScope,
              scopeName,
            )
            const res = setup(subPluginCtx)
            if (typeof res === 'function') {
              subStack.push('inject:return', res)
            } else if (res && typeof (res as Promise<void | Dispose>).then === 'function') {
              return (res as Promise<void | Dispose>).then((cleanup) => {
                if (typeof cleanup !== 'function') return
                if (!subPluginCtx.isLive()) {
                  // The dependency was revoked while the async setup was still
                  // settling; run the late cleanup now instead of pushing it
                  // onto an already-executed stack where it would never run.
                  return cleanup()
                }
                subStack.push('inject:async-return', cleanup)
              })
            }
          })
          return () => childFiber.dispose()
        },
      },

      extensionPoints: {
        define: (token, options) => {
          assertLive('extensionPoints.define')
          const dispose = this.extensionPoints.define(record.id, token, options)
          return stack.push(`ext:define:${token.id}`, dispose)
        },
        contribute: (token, contribution, options) => {
          assertLive('extensionPoints.contribute')
          const dispose = this.extensionPoints.contribute(record.id, token, contribution, options)
          return stack.push(`ext:contribute:${token.id}`, dispose)
        },
        list: (token) => this.extensionPoints.list(token),
        listEntries: (token) => this.extensionPoints.listEntries(token),
        onChange: (token, listener, options) => {
          assertLive('extensionPoints.onChange')
          const dispose = this.extensionPoints.onChange(token, listener, options)
          return stack.push(`ext:watch:${token.id}`, dispose)
        },
        snapshot: () => this.extensionPoints.snapshot(),
      },

      plugins: {
        mount: async (subPlugin: CoworkerPlugin): Promise<Dispose> => {
          assertLive('plugins.mount')
          return await this.mountSubPlugin(record, cordisCtx, subPlugin, stack)
        },
      },

      events: {
        on: (token, listener) => {
          assertLive('events.on')
          const dispose = this.events.on(record.id, token, listener)
          return stack.push(`event:${token.id}`, dispose)
        },
        emit: (token, payload) => {
          assertLive('events.emit')
          this.events.emit(token, payload)
        },
        emitAsync: async (token, payload) => {
          assertLive('events.emitAsync')
          await this.events.emitAsync(token, payload)
        },
        bailAsync: async (token, payload) => {
          assertLive('events.bailAsync')
          return await this.events.bailAsync(token, payload)
        },
      },

      config: {
        get: <T = Record<string, unknown>>(): T => ({ ...liveConfigBox.value }) as T,
        onUpdate: (handler) => {
          assertLive('config.onUpdate')
          const typed = handler as (
            next: Record<string, unknown>,
            prev: Record<string, unknown>,
            controls: PluginConfigUpdateControls,
          ) => void | Promise<void>
          record.updateHandlers.add(typed)
          return stack.push('config:onUpdate', () => {
            record.updateHandlers.delete(typed)
          })
        },
      },

      effect: (setup, label = 'effect') => {
        assertLive('effect')
        const out = setup()
        if (typeof out === 'function') {
          return stack.push(label, out)
        }
        if (out && typeof (out as Promise<void | Dispose>).then === 'function') {
          let innerDispose: Dispose | undefined
          let cancelled = false
          const p = (out as Promise<void | Dispose>)
            .then((cleanup) => {
              if (typeof cleanup === 'function') {
                if (cancelled || !isLive()) return cleanup()
                innerDispose = cleanup
              }
            })
            .catch((error) => {
              const msg = `Async effect "${label}" failed: ${errorMessage(error)}`
              record.cleanupErrors.push(msg)
              pluginLogger.warn(msg, error)
            })
          return stack.push(label, async () => {
            cancelled = true
            await p
            if (innerDispose) {
              const fn = innerDispose
              innerDispose = undefined
              await fn()
            }
          })
        }
        return () => undefined
      },

      task: async <T>(fn: (signal: AbortSignal) => T | Promise<T>, label = 'task'): Promise<T> => {
        assertLive('task')
        const id = taskCounter.value++
        record.taskLabels.set(id, label)
        try {
          return (await cordisCtx.fiber.task(
            async () => (await fn(cordisCtx.fiber.signal)) as Awaited<T>,
          )) as T
        } finally {
          record.taskLabels.delete(id)
        }
      },

      createScope: async (
        name: string,
        isolatedTokens?: readonly ServiceToken<unknown>[],
      ): Promise<PluginScopeHandle> => {
        assertLive('createScope')
        let childBase = cordisCtx
        for (const tok of isolatedTokens ?? []) {
          childBase = childBase.isolate(serviceKey(tok.id))
        }
        let alive = true
        let counted = false
        const releaseScopeCount = () => {
          if (!counted) return
          counted = false
          const next = (record.activeScopes.get(name) ?? 0) - 1
          if (next <= 0) record.activeScopes.delete(name)
          else record.activeScopes.set(name, next)
        }
        let childCtx!: Context
        const childFiber = childBase.use({
          name: `${record.id}:${name}`,
          apply(c) {
            childCtx = c
            counted = true
            record.activeScopes.set(name, (record.activeScopes.get(name) ?? 0) + 1)
            return () => {
              alive = false
              releaseScopeCount()
            }
          },
        })
        await childFiber.settle()
        if (!alive || !isLive() || childFiber.isDisposed) {
          alive = false
          releaseScopeCount()
          if (!childFiber.isDisposed) await childFiber.dispose()
          throw new PluginHostError(
            'inactive_context',
            `Context "${record.id}#${instanceId}" became inactive while creating scope "${name}"`,
          )
        }
        const childStack = createSerialCleanupStack(
          childCtx,
          pluginLogger.child(name),
          this.effectTimeoutMs,
          record.cleanupErrors,
          record.timedOutCleanups,
        )
        const childShortcuts = Object.create(shortcutMap) as Record<string, string>
        return {
          name,
          ctx: this.createPluginContext(
            record,
            childCtx,
            this.nextInstanceId++,
            childStack,
            execKillers,
            taskCounter,
            liveConfigBox,
            childShortcuts,
            true,
            name,
            () => alive,
          ),
          isLive: () => alive && childFiber.isLive && isLive(),
          dispose: async () => {
            alive = false
            releaseScopeCount()
            await childFiber.dispose()
          },
        }
      },
    }

    const proxiedCtx = new Proxy(baseCtx, {
      get: (target, prop, receiver) => {
        if (typeof prop === 'string' && !(prop in target)) {
          const tokenId =
            (shortcutMap[prop] as string | undefined) ??
            (cordisCtx.get(shortcutKey(prop)) as string | undefined)
          if (tokenId) {
            return resolveService({ id: tokenId })
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    return proxiedCtx
  }

  private async mountSubPlugin(
    parentRecord: PluginRecord,
    parentCordisCtx: Context,
    subPlugin: CoworkerPlugin,
    parentStack: ReturnType<typeof createSerialCleanupStack>,
  ): Promise<Dispose> {
    const issues = validatePluginManifest(subPlugin.manifest)
    if (issues.length > 0) {
      throw new PluginHostError(
        'invalid_manifest',
        `Invalid sub-plugin manifest: ${issues.join('; ')}`,
      )
    }
    const targetIssue = targetMismatchReason(this.target, subPlugin.manifest.target)
    if (targetIssue) {
      throw new PluginHostError('target_mismatch', `Incompatible sub-plugin target: ${targetIssue}`)
    }
    const id = subPlugin.manifest.id
    if (this.records.has(id)) {
      throw new PluginHostError('duplicate_plugin', `Sub-plugin "${id}" is already registered`)
    }

    const defaultEnabled = subPlugin.manifest.defaultEnabled !== false
    const enabled = this.disabledIds.has(id)
      ? false
      : this.explicitlyEnabledIds.has(id)
        ? true
        : defaultEnabled

    const childRecord: PluginRecord = {
      id,
      plugin: subPlugin,
      parentId: parentRecord.id,
      parentCordisCtx,
      children: new Set(),
      registrationRejection: undefined,
      enabled,
      desiredConfig: {
        ...(this.savedDesiredConfigs.get(id) ??
          this.initialConfigs[id] ??
          subPlugin.initialConfig ??
          {}),
      },
      desiredConfigFailed: false,
      configRevision: 0,
      pendingUpdateAttempts: [],
      activeScopes: new Map(),
      taskLabels: new Map(),
      cleanupErrors: [],
      timedOutCleanups: [],
      updateHandlers: new Set(),
    }

    this.records.set(id, childRecord)
    parentRecord.children.add(id)

    if (childRecord.enabled) {
      const fiber = this.mountFiber(childRecord)
      await this.settleStart(childRecord, fiber)
    }

    return parentStack.push(`subplugin:${id}`, async () => {
      if (childRecord.fiber) {
        await this.disposeFiberBounded(childRecord)
      }
      parentRecord.children.delete(id)
      this.records.delete(id)
    })
  }

  private async settleStart(
    record: PluginRecord,
    fiber: Fiber,
  ): Promise<{ timedOut: true } | { timedOut: false; state: FiberStateValue; reason?: unknown }> {
    const res = await runBounded(fiber.settle(), this.startupTimeoutMs)
    if (res.timedOut) {
      // Immediately kill execution liveness so late registrations after timeout are rejected!
      record.markExecDead?.()
      record.runtimeFailure = `Plugin step "${record.id}:apply" timed out after ${this.startupTimeoutMs}ms`
      record.failureSince = new Date().toISOString()
      const disp = await runBounded(fiber.dispose(), this.effectTimeoutMs)
      record.lastTeardown = {
        timedOut: disp.timedOut,
        residualTasks: disp.timedOut ? [...record.taskLabels.values(), 'startup'] : [],
        errors: [...record.cleanupErrors],
      }
      record.fiber = undefined
      return { timedOut: true }
    }
    if (res.value.state === FIBER_STATE.FAILED) {
      record.runtimeFailure = errorMessage(res.value.reason)
      record.failureSince = new Date().toISOString()
      return { timedOut: false, state: FIBER_STATE.FAILED, reason: res.value.reason }
    }
    return { timedOut: false, state: res.value.state }
  }

  private async disposeFiberBounded(record: PluginRecord): Promise<PluginTeardownReport> {
    const fiber = record.fiber
    if (!fiber) {
      return { timedOut: false, residualTasks: [], errors: [] }
    }
    const errors: string[] = []
    // When no active ctx.task() is pending, give the outer guard headroom beyond
    // per-entry `effectTimeoutMs` so createSerialCleanupStack's per-entry timer
    // records the exact hanging cleanup label and continues releasing remaining items.
    const outerTimeoutMs =
      record.taskLabels.size > 0
        ? this.effectTimeoutMs
        : Math.max(this.effectTimeoutMs * 2, this.effectTimeoutMs + 50)
    const res = await runBounded(
      fiber.dispose().catch((error) => errors.push(errorMessage(error))),
      outerTimeoutMs,
    )
    const timedOut = res.timedOut || record.timedOutCleanups.length > 0
    const residualTasks = [
      ...(res.timedOut ? [...record.taskLabels.values()] : []),
      ...record.timedOutCleanups,
    ]
    const report: PluginTeardownReport = {
      timedOut,
      residualTasks,
      errors: [...record.cleanupErrors, ...errors],
    }
    record.lastTeardown = report
    record.fiber = undefined
    return report
  }

  private async awaitConvergence(): Promise<void> {
    for (let round = 0; round < 10; round += 1) {
      const inertial = [...this.records.values()].filter(
        (r): r is PluginRecord & { fiber: Fiber } => Boolean(r.fiber && r.fiber.inertia),
      )
      if (inertial.length === 0) {
        await yieldMacrotask()
        const woke = [...this.records.values()].filter((r): r is PluginRecord & { fiber: Fiber } =>
          Boolean(r.fiber && r.fiber.inertia),
        )
        if (woke.length === 0) return
        await Promise.all(woke.map((r) => this.settleStart(r, r.fiber)))
        continue
      }
      await Promise.all(inertial.map((r) => this.settleStart(r, r.fiber)))
    }
  }

  private deriveState(record: PluginRecord): PluginLifecycleState {
    if (record.registrationRejection) return 'rejected'
    if (!record.enabled) return 'disabled'
    if (!record.fiber) {
      if (record.runtimeFailure) return 'failed'
      return this.started ? 'stopped' : 'registered'
    }
    switch (record.fiber.state) {
      case FIBER_STATE.PENDING:
        return 'waiting_deps'
      case FIBER_STATE.VALIDATING:
      case FIBER_STATE.LOADING:
        return 'starting'
      case FIBER_STATE.ACTIVE:
      case FIBER_STATE.UPDATING:
        return 'active'
      case FIBER_STATE.UNLOADING:
        return 'stopping'
      case FIBER_STATE.FAILED:
        return 'failed'
      case FIBER_STATE.DISPOSED:
      default:
        return 'stopped'
    }
  }

  private snapshotOfLoadFailure(failure: {
    readonly id: string
    readonly message: string
    readonly since: string
  }): PluginStatusSnapshot {
    return {
      id: failure.id,
      version: '0.0.0',
      trustTier: 'local',
      displayName: failure.id,
      state: 'rejected',
      enabled: false,
      critical: false,
      parentId: null,
      children: [],
      activeScopes: [],
      requires: [],
      optionalRequires: [],
      cascadeDependents: [],
      providesServices: [],
      definesExtensionPoints: [],
      configRevision: 0,
      residualTasks: [],
      cleanupTimedOut: false,
      error: {
        message: failure.message,
        since: failure.since,
      },
    }
  }

  private snapshotOf(record: PluginRecord): PluginStatusSnapshot {
    const rawManifest = record.plugin.manifest as Partial<PluginManifest> | undefined
    const manifest = rawManifest && typeof rawManifest === 'object' ? rawManifest : undefined
    const failureMessage =
      record.registrationRejection?.reason ??
      (record.fiber?.snapshot.state === FIBER_STATE.FAILED
        ? errorMessage(record.fiber.snapshot.reason)
        : record.runtimeFailure)
    const secretConfigPaths = manifestStringList(manifest?.secretConfigPaths)
    return {
      id: record.id,
      version:
        typeof manifest?.version === 'string' && manifest.version ? manifest.version : '0.0.0',
      trustTier: manifest?.trustTier === 'builtin' ? 'builtin' : 'local',
      displayName:
        typeof manifest?.displayName === 'string' && manifest.displayName
          ? manifest.displayName
          : record.id,
      ...(typeof manifest?.description === 'string' && manifest.description
        ? { description: manifest.description }
        : {}),
      ...(typeof manifest?.category === 'string' && manifest.category
        ? { category: manifest.category }
        : {}),
      ...(copyLocalizedStrings(manifest?.localizedDisplayName)
        ? { localizedDisplayName: copyLocalizedStrings(manifest?.localizedDisplayName)! }
        : {}),
      ...(copyLocalizedStrings(manifest?.localizedDescription)
        ? { localizedDescription: copyLocalizedStrings(manifest?.localizedDescription)! }
        : {}),
      ...(typeof manifest?.docsUrl === 'string' && isSafeDocsUrl(manifest.docsUrl)
        ? { docsUrl: manifest.docsUrl }
        : {}),
      state: this.deriveState(record),
      enabled: record.enabled,
      critical: Boolean(manifest?.critical),
      parentId: record.parentId,
      children: [...record.children].sort(),
      activeScopes: [...record.activeScopes.keys()].sort(),
      requires: [...manifestStringList(manifest?.requires)],
      optionalRequires: [...manifestStringList(manifest?.optionalRequires)],
      cascadeDependents: this.previewDisable(record.id),
      providesServices: [...manifestStringList(manifest?.providesServices)],
      definesExtensionPoints: [...manifestStringList(manifest?.definesExtensionPoints)],
      configRevision: record.configRevision,
      desiredConfig: redactConfigObject(record.desiredConfig, secretConfigPaths),
      ...(record.committedConfig
        ? { appliedConfig: redactConfigObject(record.committedConfig, secretConfigPaths) }
        : {}),
      residualTasks: record.lastTeardown?.residualTasks ?? [],
      cleanupTimedOut: record.lastTeardown?.timedOut ?? false,
      ...(failureMessage
        ? {
            error: {
              message: failureMessage,
              since: record.failureSince ?? new Date().toISOString(),
            },
          }
        : {}),
    }
  }
}
