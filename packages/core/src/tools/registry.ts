import type { ContentBlock } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import type { CodeJobDoneSnapshot } from '../triggers/codeJobEvents.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { localizeToolDefinition } from './schema.js'

const log = getLogger('core.tools.registry')

/**
 * Thrown by `restart_self` to abort the current tool loop cleanly before a premature
 * tool result is appended, preserving the dangling `assistant[tool_calls]` tail until
 * the fresh worker process injects the real post-restart result on startup.
 */
export class RestartRequestedError extends Error {
  constructor(message = 'Process restart requested') {
    super(message)
    this.name = 'RestartRequestedError'
  }
}

export type ToolActivityKind = 'explore' | 'communicate' | 'sleep'

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** Optional coarse activity kind consumed by host activity/feed projections. */
  activityKind?: ToolActivityKind
}

export interface ToolExecutionResult {
  tool_call_id: string
  content: string
  content_blocks?: ContentBlock[]
  is_error: boolean
  /** Memories a tool brought into the conversation, so they are not recalled again. */
  recalled_memory_ids?: string[]
}

export interface ToolContext {
  signal?: AbortSignal
  /**
   * The thread the call runs for: a bubble's id inside that bubble, absent in
   * the main loop. Tools that report through the inbox or hold live handles use
   * it to keep threads apart; a bubble has no inbox, so such a tool answers
   * inline instead.
   */
  owner?: string
  /**
   * Whether the caller needs the real result inline instead of a background
   * handoff. Deliberately separate from `owner`, which browser sessions use for
   * their ownership checks: a script run on the main line keeps `owner`
   * undefined while still waiting for web results.
   */
  inline?: boolean
  /** The outer tool call this context belongs to, set by `ToolRegistry.invoke`. */
  toolCallId?: string
}

/** Structured output of a tool; a string is the shorthand for `{ content }`. */
export interface ToolOutputObject {
  content: string
  content_blocks?: ContentBlock[]
  /**
   * `true` returns the content as an error result, for example the partial
   * output of a timed-out job, instead of throwing it away.
   */
  is_error?: boolean
  /** Memories the tool surfaced or stored; the loop records them on the tool message. */
  recalled_memory_ids?: string[]
}

/** What a tool returns. */
export type ToolExecuteOutput = string | ToolOutputObject

/** One call of the batch the agent loop is about to execute. */
export interface BatchToolCall {
  name: string
  arguments?: Record<string, unknown>
}

/**
 * Optional prompt-prefix stability hooks a tool can declare so `PromptPrefixGate`
 * can announce runtime configuration updates or custom disabled notices without
 * invalidating the frozen prompt/tool prefix.
 */
export interface ToolPrefixHooks {
  /**
   * Concise runtime-state summary (in the active locale) for tools whose
   * runtime configuration can change without altering their frozen schema.
   * Return `null` to omit a state summary.
   */
  readonly describeRuntimeState?: () => string | null
  /**
   * Optional error message returned when the model invokes this tool after it
   * has been unregistered while its schema remains in the frozen prefix.
   */
  readonly disabledMessage?: () => string
}

/**
 * Deterministic ordering tier used by `ToolRegistry` to stabilize tool order
 * across async plugin startup, disable/enable cycles, and reloads:
 * - `0`: Core built-in tools (default)
 * - `1`: Built-in plugin tools (`trustTier === 'builtin'`)
 * - `2`: Local / third-party plugin tools (`trustTier === 'local'`)
 */
export type ToolOrderTier = 0 | 1 | 2

export interface ToolRegistrationMetadata {
  readonly tier?: ToolOrderTier
  readonly ownerId?: string
}

export interface Tool {
  readonly definition: ToolDefinition
  readonly visionModelOnly?: boolean
  readonly textModelOnly?: boolean
  /**
   * Marks a purely read-only tool with no shared write side effects. A bubble
   * may run contiguous safe calls from one batch concurrently; results are
   * still logged and appended in the original call order.
   */
  readonly concurrencySafe?: boolean
  /** Optional hooks consumed by `PromptPrefixGate` to stabilize prompt prefixes. */
  readonly prefixHooks?: ToolPrefixHooks
  execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolExecuteOutput>
  /**
   * Told which calls the agent loop will execute in the current batch, before
   * any of them runs (Python `Tool.prepare_batch`). A tool that hands several
   * calls to one waiter flushes only after the last one because of it.
   */
  prepareBatch?(calls: ReadonlyArray<BatchToolCall>): void
}

/**
 * Raised when one or more tools cannot be registered. Every issue found in the
 * batch is reported and nothing is committed (mirrors Python's `RegistrationError`).
 * The text is developer-facing wiring diagnostics, not model-visible output.
 */
export class ToolRegistrationError extends Error {
  readonly subject: string
  readonly issues: readonly string[]

  constructor(subject: string, issues: readonly string[]) {
    const list = [...issues]
    super(
      `${subject} registration failed with ${list.length} ${
        list.length === 1 ? 'issue' : 'issues'
      }:\n${list.map((issue) => `  - ${issue}`).join('\n')}`,
    )
    this.name = 'ToolRegistrationError'
    this.subject = subject
    this.issues = list
  }
}

function isToolLike(value: unknown): value is Tool {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Tool>
  return (
    typeof candidate.definition === 'object' &&
    candidate.definition !== null &&
    typeof candidate.execute === 'function'
  )
}

interface RegisteredToolEntry {
  readonly tool: Tool
  readonly tier: ToolOrderTier
  readonly ownerId: string
}

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function compareToolEntries(a: RegisteredToolEntry, b: RegisteredToolEntry): number {
  return (
    a.tier - b.tier ||
    compareCodePoint(a.ownerId, b.ownerId) ||
    compareCodePoint(a.tool.definition.name, b.tool.definition.name)
  )
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredToolEntry>()
  private readonly intercepts = new Map<string, string>()
  private readonly parent: ToolRegistry | null
  /**
   * Whether `definitions()` leaves intercepted tools out. Off by default:
   * intercepted tools normally stay visible so a scoped view can stay
   * byte-identical to the registry it was derived from and a fork keeps the
   * parent's prompt prefix cache.
   */
  private hideIntercepted = false

  constructor(intercepts?: Record<string, string>, parent: ToolRegistry | null = null) {
    this.parent = parent
    if (intercepts) {
      for (const [name, reason] of Object.entries(intercepts)) {
        this.intercepts.set(name, reason)
      }
    }
  }

  register(tool: Tool, meta?: ToolRegistrationMetadata): void {
    this.commit(this.validatedEntries([tool], 'tool'), meta)
  }

  /** Registers several tools atomically: a problem in any of them registers none. */
  registerMany(
    tools: Iterable<Tool>,
    options?: { allowParentOverride?: boolean } & ToolRegistrationMetadata,
  ): void {
    this.commit(
      this.validatedEntries(
        [...tools],
        'tool batch',
        options?.allowParentOverride ? 'forbid_local' : 'forbid_all',
      ),
      options,
    )
  }

  /** Removes tools previously registered by name, returning how many existed. */
  unregister(names: string | Iterable<string>): number {
    const list = typeof names === 'string' ? [names] : names
    let removed = 0
    for (const rawName of list) {
      const name = rawName.trim()
      if (!name) continue
      if (this.tools.delete(name)) {
        removed += 1
        log.debug(`Unregistered tool: ${name}`)
      }
    }
    return removed
  }

  get(name: string): Tool | undefined {
    return this.resolveTool(name)
  }

  has(name: string): boolean {
    return this.resolveTool(name) !== undefined
  }

  /** Whether this view refuses to execute `name` at runtime. */
  isIntercepted(name: string): boolean {
    return this.intercepts.has(name)
  }

  /**
   * Offers the batch to every tool in it that defines `prepareBatch`, once per
   * tool and before any call runs (Python `ToolRegistry.prepare_batch`). An
   * intercepted tool never executes, so it is not told about a batch it cannot
   * run: a client tool would otherwise announce calls that are refused later.
   */
  prepareBatch(calls: ReadonlyArray<BatchToolCall>): void {
    const visited = new Set<string>()
    for (const call of calls) {
      if (visited.has(call.name)) continue
      visited.add(call.name)
      if (this.intercepts.has(call.name)) continue
      this.resolveTool(call.name)?.prepareBatch?.(calls)
    }
  }

  /**
   * Schemas offered to the model, with descriptions localized from the
   * `tool_schema` catalog of the active locale.
   *
   * Intercepts do not hide tools by default: like Python's
   * `registry.get_schemas`, an intercepted tool stays visible and only its
   * execution is blocked (with the intercept reason returned to the model).
   * A view built with `scoped({ hideIntercepted: true })` leaves them out
   * instead, which is only safe when the view has no prompt prefix to reuse.
   */
  definitions(options?: { modelHasVision?: boolean }): ToolDefinition[] {
    return this.listTools(options).map((t) => localizeToolDefinition(t.definition))
  }

  /**
   * Live active tools visible under the given capability flags, in
   * deterministic `(tier, ownerId, name)` code-point ascending order.
   */
  listTools(options?: { modelHasVision?: boolean }): Tool[] {
    const modelHasVision = options?.modelHasVision ?? true
    return this.listEffectiveTools().filter((t) => {
      if (t.textModelOnly && modelHasVision) return false
      if (t.visionModelOnly && !modelHasVision) return false
      if (this.hideIntercepted && this.intercepts.has(t.definition.name)) return false
      return true
    })
  }

  /**
   * Returns the raw declared tool with the given name (local or inherited).
   */
  toolDefinition(name: string): ToolDefinition | undefined {
    return this.resolveTool(name)?.definition
  }

  /** Returns the activity metadata declared by a tool, when present. */
  activityKindFor(name: string): ToolActivityKind | undefined {
    return this.resolveTool(name)?.definition.activityKind
  }

  /**
   * Returns a live scoped view that inherits this registry's tools dynamically
   * so parent `register()` / `unregister()` calls take effect immediately
   * without retaining child views in the parent. Same-named `replacements`
   * override inherited tools while preserving their parent slot order; extra
   * replacements append after inherited tools. Intercepts inherit and merge on
   * top.
   */
  scoped(
    options: {
      replacements?: Tool[]
      intercepts?: Record<string, string>
      hideIntercepted?: boolean
    } = {},
  ): ToolRegistry {
    const view = new ToolRegistry(Object.fromEntries(this.intercepts), this)
    view.hideIntercepted = options.hideIntercepted ?? this.hideIntercepted
    for (const [name, reason] of Object.entries(options.intercepts ?? {})) {
      view.intercepts.set(name, reason)
    }
    for (const [name, tool] of this.validatedEntries(
      options.replacements ?? [],
      'tool replacements',
      // Replacing an inherited tool of the same name is the point of `scoped()`.
      'allow_all',
    )) {
      const inherited = this.resolveEntry(name)
      view.tools.set(name, {
        tool,
        tier: inherited?.tier ?? 0,
        ownerId: inherited?.ownerId ?? '',
      })
    }
    return view
  }

  async invoke(
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    context: ToolContext = {},
  ): Promise<ToolExecutionResult> {
    const interceptReason = this.intercepts.get(name)
    if (interceptReason !== undefined) {
      return {
        tool_call_id: toolCallId,
        content: interceptReason,
        is_error: true,
      }
    }
    const tool = this.resolveTool(name)
    if (!tool) {
      return {
        tool_call_id: toolCallId,
        content: tr('tools.framework.unknown', { name }),
        is_error: true,
      }
    }
    const effectiveContext: ToolContext =
      context.toolCallId !== undefined ? context : { ...context, toolCallId }
    try {
      const output = await tool.execute(args, effectiveContext)
      if (typeof output === 'string') {
        return { tool_call_id: toolCallId, content: output, is_error: false }
      }
      return {
        tool_call_id: toolCallId,
        content: output.content,
        ...(output.content_blocks ? { content_blocks: output.content_blocks } : {}),
        is_error: output.is_error === true,
        ...(output.recalled_memory_ids && output.recalled_memory_ids.length > 0
          ? { recalled_memory_ids: output.recalled_memory_ids }
          : {}),
      }
    } catch (err) {
      if (err instanceof RestartRequestedError) {
        throw err
      }
      // Tools also throw to hand the model an error result, as Python's did by
      // returning one, so this is a handled failure rather than always a crash.
      log.warn(`Tool '${name}' raised:`, err)
      return {
        tool_call_id: toolCallId,
        content: tr('tools.framework.execution_error', {
          error: err instanceof Error ? err.message : String(err),
        }),
        is_error: true,
      }
    }
  }

  /**
   * Validates a batch of tools and returns `(name, tool)` pairs without touching
   * the registry: names must be non-empty strings without surrounding whitespace
   * and must be unique within the batch. Unless `allowExisting` is set, a name
   * that is already registered is reported as well.
   */
  private validatedEntries(
    tools: Tool[],
    subject: string,
    existingMode: 'forbid_all' | 'forbid_local' | 'allow_all' = 'forbid_all',
  ): Array<[string, Tool]> {
    const issues: string[] = []
    const entries: Array<[string, Tool]> = []
    const pendingNames = new Map<string, number>()
    tools.forEach((tool, idx) => {
      const index = idx + 1
      const label = `item ${index}`
      if (!isToolLike(tool)) {
        issues.push(`${label} must be a Tool with a definition and an execute() function`)
        return
      }
      const name = tool.definition.name
      if (typeof name !== 'string') {
        issues.push(`${label} name must be a string`)
        return
      }
      if (!name.trim()) {
        issues.push(`${label} name is required`)
        return
      }
      if (name !== name.trim()) {
        issues.push(`${label} name must not have surrounding whitespace`)
        return
      }
      const alreadyRegistered =
        existingMode === 'forbid_all'
          ? this.has(name)
          : existingMode === 'forbid_local'
            ? this.tools.has(name)
            : false
      if (alreadyRegistered) {
        issues.push(`${label} name '${name}' is already registered`)
      }
      const firstIndex = pendingNames.get(name)
      if (firstIndex !== undefined) {
        issues.push(`${label} name '${name}' duplicates item ${firstIndex}`)
      } else {
        pendingNames.set(name, index)
      }
      entries.push([name, tool])
    })
    if (issues.length > 0) {
      throw new ToolRegistrationError(subject, issues)
    }
    return entries
  }

  /**
   * Lists the names of all currently active tools (including `textModelOnly`
   * and `visionModelOnly` tools), excluding intercepted ones.
   */
  toolNames(): Set<string> {
    const names = new Set<string>()
    for (const tool of this.listEffectiveTools()) {
      if (!this.intercepts.has(tool.definition.name)) {
        names.add(tool.definition.name)
      }
    }
    return names
  }

  private resolveEntry(name: string): RegisteredToolEntry | undefined {
    const local = this.tools.get(name)
    if (local !== undefined) return local
    return this.parent?.resolveEntry(name)
  }

  private resolveTool(name: string): Tool | undefined {
    return this.resolveEntry(name)?.tool
  }

  private listEffectiveEntries(): RegisteredToolEntry[] {
    if (!this.parent) {
      return [...this.tools.values()].sort(compareToolEntries)
    }
    const merged = new Map<string, RegisteredToolEntry>()
    for (const entry of this.parent.listEffectiveEntries()) {
      merged.set(entry.tool.definition.name, entry)
    }
    for (const [name, entry] of this.tools.entries()) {
      const inherited = merged.get(name)
      merged.set(
        name,
        inherited ? { tool: entry.tool, tier: inherited.tier, ownerId: inherited.ownerId } : entry,
      )
    }
    return [...merged.values()].sort(compareToolEntries)
  }

  private listEffectiveTools(): Tool[] {
    return this.listEffectiveEntries().map((entry) => entry.tool)
  }

  private commit(entries: Array<[string, Tool]>, meta?: ToolRegistrationMetadata): void {
    const tier: ToolOrderTier = meta?.tier ?? 0
    const ownerId = meta?.ownerId ?? ''
    for (const [name, tool] of entries) {
      const inherited = this.parent?.resolveEntry(name)
      this.tools.set(name, {
        tool,
        tier: inherited ? inherited.tier : tier,
        ownerId: inherited ? inherited.ownerId : ownerId,
      })
      log.debug(`Registered tool: ${name}`)
    }
  }
}

export type ToolScopeKind = 'main' | 'sprite' | 'bubble'

/** Read-only discovery and governed invocation of the current scope's tools. */
export interface ScopedToolInvoker {
  names(): string[]
  isAvailable(name: string): boolean
  invoke(
    id: string,
    name: string,
    args: Record<string, unknown>,
    context?: ToolContext,
  ): Promise<ToolExecutionResult>
}

/** Observes nested calls without exposing mutable logging or accounting stores. */
export interface ToolInvocationObserver {
  onCall(
    id: string,
    name: string,
    args: Record<string, unknown>,
    activityKind?: ToolActivityKind,
  ): void
  onResult(
    id: string,
    name: string,
    args: Record<string, unknown>,
    result: ToolExecutionResult,
  ): void
}

export function createScopedToolInvoker(
  target: ToolRegistry,
  observer?: ToolInvocationObserver,
  signal?: AbortSignal,
): ScopedToolInvoker {
  return {
    names: () => (signal?.aborted ? [] : [...target.toolNames()]),
    isAvailable: (name) => !signal?.aborted && target.has(name) && !target.isIntercepted(name),
    async invoke(id, name, args, context = {}) {
      const signals = [signal, context.signal].filter(
        (value): value is AbortSignal => value !== undefined,
      )
      const effectiveSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined
      effectiveSignal?.throwIfAborted()
      observer?.onCall(id, name, args, target.activityKindFor(name))
      const result = await target.invoke(id, name, args, {
        ...context,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      })
      observer?.onResult(id, name, args, result)
      return result
    },
  }
}

export interface ToolScopeContext {
  /** Injected by the scope registry and revoked when the factory is unloaded. */
  readonly tools?: ScopedToolInvoker
  /** Supplied by the owning runtime to record nested calls in its own stores. */
  readonly toolObserver?: ToolInvocationObserver
  readonly kind: ToolScopeKind
  readonly scopeId: string
  /**
   * Names of the tools currently defined by this scope's own registry (before
   * factory bundles register). Scoped factories use it to guard tool names
   * that must not be shadowed by client-supplied calls. Injected automatically
   * by `ToolScopeRegistry.openScope`; callers may override it.
   */
  readonly toolNames?: () => ReadonlySet<string>
  readonly workspaceRoot?: string
  readonly dataDir?: string
  readonly signal?: AbortSignal
  /**
   * Inbox of the owning runtime, which long-running tools use to report a
   * late completion. A bubble has none of its own, so bubble scopes omit it.
   */
  readonly inbox?: InboxWatcher
  /** Longest image edge tools may send to the model (screenshots, media). */
  readonly imageMaxDimension?: number
  /** Hard timeout of code jobs started in this scope. */
  readonly codeHardTimeoutMs?: number
  /**
   * Root used to resolve the Python interpreter of code jobs; may differ from
   * `workspaceRoot` when a bubble runs inside a worktree without a venv.
   */
  readonly pythonCwd?: string
  /**
   * Publishes a finished code job of this scope to the owning runtime's
   * `code_job_done` lifecycle source. Absent when nobody observes the scope's
   * jobs (for example a bubble, which runs no trigger engine).
   */
  readonly codeJobDone?: (snapshot: CodeJobDoneSnapshot) => void
}

function defaultScopeToolNames(target: ToolRegistry): () => ReadonlySet<string> {
  return () => target.toolNames()
}

/**
 * Wraps factory-produced tools so `execute` / `prepareBatch` validate both
 * business-scope liveness and factory-binding liveness at call time: a tool
 * captured before the business scope closed OR before its owning plugin
 * unloaded must fail fast instead of running against torn-down resources.
 */
function guardScopeToolLiveness(
  tool: Tool,
  entry: ActiveScopeEntry,
  binding: ActiveFactoryBinding,
): Tool {
  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === 'execute' || prop === 'prepareBatch') {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          if (entry.closed || binding.disposed) {
            if (prop === 'prepareBatch') return undefined
            const reason = entry.closed
              ? 'its tool scope was closed'
              : 'its owning plugin was unloaded'
            return Promise.reject(
              new Error(
                `Tool "${String(target.definition.name)}" is no longer available: ${reason}`,
              ),
            )
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

export interface ScopedToolBundle {
  readonly tools: readonly Tool[]
  dispose?(): void | Promise<void>
}

export type ScopedToolFactory = (scope: ToolScopeContext) => ScopedToolBundle | null | undefined

export interface ToolScopeHandle {
  readonly scope: ToolScopeContext
  dispose(): Promise<void>
}

interface ActiveFactoryBinding {
  readonly controller: AbortController
  readonly factoryId: number
  readonly names: string[]
  readonly target: ToolRegistry
  readonly disposeBundle?: () => void | Promise<void>
  disposed: boolean
  disposePromise?: Promise<void>
}

interface ActiveScopeEntry {
  readonly scope: ToolScopeContext
  readonly target: ToolRegistry
  readonly bindings: Map<number, ActiveFactoryBinding>
  readonly inFlightDisposals: Set<Promise<void>>
  closed: boolean
}

/**
 * Coordinates business-scoped tool factories (`main`, `sprite`, `bubble`) so
 * tools and backing resources (e.g. Chromium sessions, code-job runners) are
 * bound to BOTH the plugin lifecycle and the business scope lifecycle with
 * idempotent teardown regardless of which side closes first.
 */
interface RegisteredScopedFactory {
  readonly factory: ScopedToolFactory
  readonly meta?: ToolRegistrationMetadata
}

export class ToolScopeRegistry {
  private readonly factories = new Map<number, RegisteredScopedFactory>()
  private readonly scopes = new Map<string, ActiveScopeEntry>()
  private readonly inFlightByFactory = new Map<number, Set<Promise<void>>>()
  private nextFactoryId = 1

  registerFactory(
    factory: ScopedToolFactory,
    meta?: ToolRegistrationMetadata,
  ): () => Promise<void> {
    const factoryId = this.nextFactoryId++
    const registered: RegisteredScopedFactory = meta ? { factory, meta } : { factory }
    const attached: Array<{ entry: ActiveScopeEntry; binding: ActiveFactoryBinding }> = []
    try {
      for (const entry of this.scopes.values()) {
        if (!entry.closed) {
          const binding = this.attachFactoryToScope(factoryId, registered, entry)
          if (binding) attached.push({ entry, binding })
        }
      }
    } catch (error) {
      for (let i = attached.length - 1; i >= 0; i -= 1) {
        const { entry, binding } = attached[i]!
        entry.bindings.delete(factoryId)
        void this.teardownBinding(entry, binding).catch((err) => {
          log.warn(`Rollback teardown failed for scoped tool factory #${factoryId}:`, err)
        })
      }
      throw error
    }
    this.factories.set(factoryId, registered)
    let factoryDisposePromise: Promise<void> | null = null
    return () => {
      if (factoryDisposePromise) return factoryDisposePromise
      this.factories.delete(factoryId)
      const disposals: Array<Promise<void>> = []
      for (const entry of this.scopes.values()) {
        const binding = entry.bindings.get(factoryId)
        if (binding) {
          entry.bindings.delete(factoryId)
          disposals.push(this.teardownBinding(entry, binding))
        }
      }
      const inFlight = this.inFlightByFactory.get(factoryId)
      if (inFlight) {
        for (const pending of inFlight) {
          if (!disposals.includes(pending)) disposals.push(pending)
        }
      }
      factoryDisposePromise = Promise.allSettled(disposals).then((results) => {
        const firstRejected = results.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        )
        if (firstRejected) throw firstRejected.reason
      })
      return factoryDisposePromise
    }
  }

  openScope(scope: ToolScopeContext, target: ToolRegistry): ToolScopeHandle {
    const key = `${scope.kind}:${scope.scopeId}`
    if (this.scopes.has(key)) {
      throw new Error(`Tool scope "${key}" is already open`)
    }
    const entry: ActiveScopeEntry = {
      scope,
      target,
      bindings: new Map(),
      inFlightDisposals: new Set(),
      closed: false,
    }
    const attached: ActiveFactoryBinding[] = []
    try {
      for (const [factoryId, factory] of this.factories.entries()) {
        const binding = this.attachFactoryToScope(factoryId, factory, entry)
        if (binding) attached.push(binding)
      }
    } catch (error) {
      entry.closed = true
      entry.bindings.clear()
      for (let i = attached.length - 1; i >= 0; i -= 1) {
        void this.teardownBinding(entry, attached[i]!).catch((err) => {
          log.warn(`Rollback teardown failed while opening tool scope "${key}":`, err)
        })
      }
      throw error
    }
    this.scopes.set(key, entry)
    let scopeDisposePromise: Promise<void> | null = null
    return {
      scope,
      dispose: () => {
        if (scopeDisposePromise) return scopeDisposePromise
        entry.closed = true
        this.scopes.delete(key)
        const bindings = [...entry.bindings.values()]
        entry.bindings.clear()
        const disposals = bindings.map((b) => this.teardownBinding(entry, b))
        for (const pending of entry.inFlightDisposals) {
          if (!disposals.includes(pending)) disposals.push(pending)
        }
        scopeDisposePromise = Promise.allSettled(disposals).then((results) => {
          const firstRejected = results.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
          )
          if (firstRejected) throw firstRejected.reason
        })
        return scopeDisposePromise
      },
    }
  }

  private attachFactoryToScope(
    factoryId: number,
    registered: RegisteredScopedFactory,
    entry: ActiveScopeEntry,
  ): ActiveFactoryBinding | undefined {
    const controller = new AbortController()
    const signal = entry.scope.signal
      ? AbortSignal.any([entry.scope.signal, controller.signal])
      : controller.signal
    let bundle: ScopedToolBundle | null | undefined
    try {
      bundle = registered.factory({
        ...entry.scope,
        signal,
        tools: createScopedToolInvoker(entry.target, entry.scope.toolObserver, signal),
        toolNames: entry.scope.toolNames ?? defaultScopeToolNames(entry.target),
      })
    } catch (error) {
      controller.abort()
      throw error
    }
    if (!bundle) {
      controller.abort()
      return undefined
    }
    const names = bundle.tools.map((t) => t.definition.name)
    const binding: ActiveFactoryBinding = {
      controller,
      factoryId,
      names,
      target: entry.target,
      ...(bundle.dispose ? { disposeBundle: bundle.dispose } : {}),
      disposed: false,
    }
    const guardedTools = bundle.tools.map((tool) => guardScopeToolLiveness(tool, entry, binding))
    if (names.length > 0) {
      try {
        entry.target.registerMany(guardedTools, {
          allowParentOverride: true,
          ...registered.meta,
        })
      } catch (error) {
        binding.disposed = true
        controller.abort()
        if (bundle.dispose) {
          void Promise.resolve(bundle.dispose()).catch((err) => {
            log.warn(`Scoped tool bundle rollback dispose failed:`, err)
          })
        }
        throw error
      }
    }
    entry.bindings.set(factoryId, binding)
    return binding
  }

  private teardownBinding(entry: ActiveScopeEntry, binding: ActiveFactoryBinding): Promise<void> {
    if (binding.disposePromise) return binding.disposePromise
    binding.disposed = true
    if (binding.names.length > 0) {
      binding.target.unregister(binding.names)
    }
    binding.controller.abort()
    const task = (async () => {
      if (binding.disposeBundle) {
        await binding.disposeBundle()
      }
    })()
    binding.disposePromise = task
    entry.inFlightDisposals.add(task)
    let factorySet = this.inFlightByFactory.get(binding.factoryId)
    if (!factorySet) {
      factorySet = new Set()
      this.inFlightByFactory.set(binding.factoryId, factorySet)
    }
    factorySet.add(task)
    void task
      .finally(() => {
        entry.inFlightDisposals.delete(task)
        factorySet.delete(task)
        if (factorySet.size === 0) {
          this.inFlightByFactory.delete(binding.factoryId)
        }
      })
      .catch(() => undefined)
    return task
  }
}
