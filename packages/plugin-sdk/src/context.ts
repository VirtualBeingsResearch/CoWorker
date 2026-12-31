import type { PluginManifest, PluginTrustTier } from './manifest.js'
import type { EventToken, ExtensionPointToken, ServiceToken } from './tokens.js'

export type Dispose = () => void | Promise<void>

export interface PluginLogger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
  child(name: string): PluginLogger
}

export type ConfigApplyMode = 'in_place' | 'restart'

export interface ConfigApplyResult {
  readonly accepted: boolean
  readonly applied: boolean
  readonly revision: number
  readonly mode?: ConfigApplyMode
  readonly status:
    'applied_now' | 'pending_enable' | 'validation_failed' | 'apply_failed' | 'superseded'
  readonly reason?: string
}

export interface PluginConfigSchema<T = Record<string, unknown>> {
  validate(
    raw: unknown,
  ):
    | { ok: true; value: T }
    | { ok: false; reason: string }
    | Promise<{ ok: true; value: T } | { ok: false; reason: string }>
}

export interface PluginConfigUpdateControls {
  /** Signal aborted if this update attempt is superseded by a newer update. */
  readonly signal: AbortSignal
  /** Request a full plugin Fiber restart to apply the validated config. */
  requestRestart(): void | Promise<void>
}

export interface PluginServiceProvideOptions {
  /**
   * Optional generic property name exposed on `PluginContext` (for example
   * `'widgets'`). Purely generic string; SDK and Host know zero business names.
   * Respects runtime scope isolation: never stored in a global token map.
   */
  readonly shortcut?: string
}

export interface PluginExtensionPointOptions<T> {
  /**
   * When `true`, every contribution must provide a non-empty stable `key` for
   * deterministic ordering and duplicate detection (e.g. prompt instructions).
   */
  readonly requireKey?: boolean
  /**
   * Validates each contribution on direct registration and deferred attachment.
   * Returning `{ ok: false, reason }` (or throwing) rejects only the faulty
   * contribution and attributes the error to its owning plugin.
   */
  validate?(contribution: T): boolean | { ok: boolean; reason?: string }
}

export interface PluginContributionOptions {
  /** Stable key used for deterministic ordering and duplicate detection per plugin. */
  readonly key?: string
  /** Higher priority appears earlier (default `0`). */
  readonly priority?: number
}

export interface PluginContributionEntry<T> {
  readonly pluginId: string
  readonly key: string
  readonly priority: number
  readonly contribution: T
}

export interface PluginRejectedContributionDiagnostic {
  readonly pluginId: string
  readonly tokenId: string
  readonly key: string
  readonly reason: string
}

export interface PluginExtensionPointSnapshot {
  readonly defined: readonly {
    readonly tokenId: string
    readonly ownerPluginId: string
    readonly count: number
  }[]
  readonly pending: readonly {
    readonly tokenId: string
    readonly count: number
    readonly contributors: readonly string[]
  }[]
  readonly rejected: readonly PluginRejectedContributionDiagnostic[]
}

export interface PluginExtensionPointWatchOptions {
  /** Immediately replay the current snapshot (including empty list) when defined. */
  readonly immediate?: boolean
}

export interface PluginScopeHandle {
  readonly name: string
  readonly ctx: PluginHostContext
  isLive(): boolean
  dispose(): Promise<void>
}

/**
 * Empty declaration-merging seam for business packages to declare optional
 * shortcut properties exposed through `provideBound(..., { shortcut })`
 * without modifying `@coworker/plugin-sdk` or `@coworker/plugin-host`.
 *
 * Every augmented property MUST be declared optional (`?:`) because compile-time
 * declaration merging cannot guarantee runtime service availability.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface BusinessContextExtensions {}

/**
 * Pure, business-agnostic plugin execution context.
 *
 * Domain capabilities (tools, channels, HTTP routes, i18n, communicate, etc.)
 * are owned by their respective packages and accessed via typed service tokens
 * or business-registered shortcuts via `provideBound` + `BusinessContextExtensions`.
 */
export interface PluginHostContext<
  TConfig = Record<string, unknown>,
> extends BusinessContextExtensions {
  readonly pluginId: string
  /** Trust tier of the owning plugin's manifest, enforced by caller-bound providers. */
  readonly trustTier?: PluginTrustTier
  readonly instanceId: number
  readonly logger: PluginLogger
  /** Abort signal fired immediately when this execution begins unloading. */
  readonly signal: AbortSignal
  /** Returns `true` only while this specific execution instance is live. */
  isLive(): boolean

  /** 1. Cross-plugin service provision, caller-bound shortcuts, and reactive injection. */
  readonly services: {
    provide<T>(
      token: ServiceToken<T>,
      implementation: T,
      options?: PluginServiceProvideOptions,
    ): Dispose
    /**
     * Provides a caller-aware service whose public view is constructed for the
     * accessing plugin's own `PluginHostContext` inside the active isolation realm.
     * Supports sync calls, wrappers, async `await`, and detached destructuring
     * without leaking runtime types or breaking multi-scope isolation.
     */
    provideBound<T>(
      token: ServiceToken<T>,
      factory: (callerCtx: PluginHostContext) => T,
      options?: PluginServiceProvideOptions,
    ): Dispose
    get<T>(token: ServiceToken<T>): T | undefined
    optional<T>(token: ServiceToken<T>): T | undefined
    use<T>(token: ServiceToken<T>): T
    require<T>(token: ServiceToken<T>): T
    /**
     * Runs `setup` as a child scope whenever all declared service tokens are
     * available in the current isolation realm, unloading only that child scope
     * when any dependency is withdrawn.
     */
    inject(
      deps: readonly ServiceToken<unknown>[],
      setup: (childCtx: PluginHostContext) => void | Dispose | Promise<void | Dispose>,
    ): Dispose
  }

  /** 2. Declarative extension-point bus with ownership, validation, ordering, and diagnostics. */
  readonly extensionPoints: {
    define<T>(token: ExtensionPointToken<T>, options?: PluginExtensionPointOptions<T>): Dispose
    contribute<T>(
      token: ExtensionPointToken<T>,
      contribution: T,
      options?: PluginContributionOptions,
    ): Dispose
    list<T>(token: ExtensionPointToken<T>): readonly T[]
    listEntries<T>(token: ExtensionPointToken<T>): readonly PluginContributionEntry<T>[]
    onChange<T>(
      token: ExtensionPointToken<T>,
      listener: (items: readonly T[]) => void,
      options?: PluginExtensionPointWatchOptions,
    ): Dispose
    snapshot(): PluginExtensionPointSnapshot
  }

  /** 3. Nested sub-plugin mounting scoped to this execution's lifecycle. */
  readonly plugins: {
    mount(subPlugin: CoworkerPlugin): Promise<Dispose>
  }

  /** 4. Strongly-typed transient event bus and short-circuiting async hooks. */
  readonly events: {
    on<TPayload, TResult>(
      token: EventToken<TPayload, TResult>,
      listener: (payload: TPayload) => TResult | Promise<TResult>,
    ): Dispose
    emit<TPayload>(token: EventToken<TPayload, void>, payload: TPayload): void
    emitAsync<TPayload>(token: EventToken<TPayload, void>, payload: TPayload): Promise<void>
    bailAsync<TPayload, TResult>(
      token: EventToken<TPayload, TResult | undefined>,
      payload: TPayload,
    ): Promise<TResult | undefined>
  }

  /** 5. Validated plugin configuration with live `get()` and in-place/restart updates. */
  readonly config: {
    get<T = TConfig>(): T
    onUpdate(
      handler: (
        next: TConfig,
        prev: TConfig,
        controls: PluginConfigUpdateControls,
      ) => void | Promise<void>,
    ): Dispose
  }

  /**
   * 6. Register a reversible effect whose async disposers run strictly serially
   * in reverse (LIFO) order; errors are logged and never block remaining cleanups.
   */
  effect(setup: () => void | Dispose | Promise<void | Dispose>, label?: string): Dispose

  /**
   * 7. Run an active task tied to this execution's `AbortSignal`, delaying
   * effect disposal during teardown until the task settles or times out.
   */
  task<T>(fn: (signal: AbortSignal) => T | Promise<T>, label?: string): Promise<T>

  /**
   * 8. Create an isolated child scope (e.g. Main / Sprite / Bubble) backed by
   * its own runtime fiber and optional isolated service tokens.
   */
  createScope(
    name: string,
    isolatedTokens?: readonly ServiceToken<unknown>[],
  ): Promise<PluginScopeHandle>
}

export type ExtendedPluginContext<TConfig = Record<string, unknown>> = PluginHostContext<TConfig> &
  BusinessContextExtensions

export interface CoworkerPlugin<TConfig = Record<string, unknown>> {
  readonly manifest: PluginManifest
  readonly configSchema?: PluginConfigSchema<TConfig>
  readonly initialConfig?: TConfig
  apply(ctx: PluginHostContext<TConfig>): void | Dispose | Promise<void | Dispose>
}

export class PluginHostError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PluginHostError'
    this.code = code
  }
}
