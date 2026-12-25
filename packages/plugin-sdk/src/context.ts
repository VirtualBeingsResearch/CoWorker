import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ChannelAdapter } from '@coworker/channels'
import type {
  AttentionControl,
  AttentionRouter,
  CommunicateDispatchRequest,
  ConnectionSummary,
  MailboxStore,
  Tool,
} from '@coworker/core'
import type { PluginManifest } from './manifest.js'
import type { EventToken, ExtensionPointToken, ServiceToken } from './tokens.js'

export type Dispose = () => void | Promise<void>

export interface PluginLogger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
  child(name: string): PluginLogger
}

export interface PluginRouteContext {
  readonly request: Request
  readonly params: Readonly<Record<string, string>>
  readonly url: URL
  readonly query: URLSearchParams
  /** Direct peer socket address when available (used for loopback checks). */
  readonly remoteAddress?: string
  /** Available on admin routes to record entries in the server audit log. */
  audit?(action: string, target: string, status?: 'ok' | 'failed', detail?: string): void
}

export type PluginHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'ALL'

export interface PluginHttpRoute {
  readonly method: PluginHttpMethod
  /** Supports static segments, `:param` segments, and trailing `*` prefix wildcards. */
  readonly path: string
  /**
   * Public routes only: whether this route stays accessible while the instance
   * is still in first-run `setup_required` mode (for example `POST /a2a`).
   */
  readonly allowBeforeSetup?: boolean
  handler(ctx: PluginRouteContext): Response | Promise<Response>
}

export interface PluginUpgradeRoute {
  /** Exact path or prefix (such as `/ws/collab` or `/ws/events`). */
  readonly pathPrefix: string
  handle(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): boolean | void | Promise<boolean | void>
}

export interface CommunicateDestinationProvider {
  readonly id: string
  /** Higher priority runs earlier (e.g. IM = 100, platform = 90, fallback = 0). */
  readonly priority?: number
  matches(participantId: string): boolean
  send(actor: string, request: CommunicateDispatchRequest): Promise<string>
  listConnections(actor: string): Promise<ConnectionSummary[]> | ConnectionSummary[]
}

export interface PluginChannelManagementProvider {
  managementSnapshot(): unknown
  executeManagementCommand(command: string, body: Record<string, unknown>): Promise<unknown>
}

export interface PluginCoreServices {
  readonly identityName: () => string
  readonly listActiveSpriteIds: () => string[]
  readonly publicEndpoints: () => string[]
  readonly attention?: {
    readonly router: AttentionRouter
    readonly mailbox: MailboxStore
    readonly control: AttentionControl
  }
  readonly attentionOwnerExists?: (owner: string) => boolean
}

export interface PluginServiceProvideOptions {
  /**
   * `'global'` (default) exposes the service across the whole host.
   * `'subtree'` restricts visibility to this plugin and its nested sub-plugins.
   */
  readonly scope?: 'global' | 'subtree'
}

export interface PluginHostContext {
  readonly pluginId: string
  readonly dataDir: string
  readonly workspaceRoot: string
  readonly logger: PluginLogger

  /** 1. Cross-plugin service provision and reactive consumption. */
  readonly services: {
    provide<T>(
      token: ServiceToken<T>,
      implementation: T,
      options?: PluginServiceProvideOptions,
    ): Dispose
    use<T>(token: ServiceToken<T>): T
    optional<T>(token: ServiceToken<T>): T | undefined
    whenAvailable<T>(token: ServiceToken<T>, effect: (impl: T) => void | Dispose): Dispose
  }

  /** 2. Declarative extension-point bus for multi-level extensibility. */
  readonly extensionPoints: {
    define<T>(token: ExtensionPointToken<T>): Dispose
    contribute<T>(token: ExtensionPointToken<T>, contribution: T): Dispose
    list<T>(token: ExtensionPointToken<T>): readonly T[]
    onChange<T>(token: ExtensionPointToken<T>, listener: (items: readonly T[]) => void): Dispose
  }

  /** 3. Nested sub-plugin mounting scoped to this plugin's lifecycle. */
  readonly plugins: {
    mount(subPlugin: CoworkerPlugin): Promise<Dispose>
  }

  /** 4. Reversible Agent tool registration. */
  readonly tools: {
    register(tools: readonly Tool[]): Dispose
  }

  /** 5. Pluggable `communicate` / `list_connections` destination routing. */
  readonly communicate: {
    registerDestination(provider: CommunicateDestinationProvider): Dispose
  }

  /** 6. Reversible external channel registration and management hooks. */
  readonly channels: {
    register(
      adapter: ChannelAdapter,
      options?: { management?: PluginChannelManagementProvider },
    ): Dispose
  }

  /** 7. Dynamic public/protocol HTTP routes and WebSocket upgrade routes. */
  readonly http: {
    registerRoute(route: PluginHttpRoute): Dispose
    registerUpgrade(route: PluginUpgradeRoute): Dispose
  }

  /** 8. Dynamic admin HTTP routes (always behind admin Bearer auth; relative to `/api/admin`). */
  readonly admin: {
    registerRoute(route: Omit<PluginHttpRoute, 'allowBeforeSetup'>): Dispose
  }

  /** 9. Lifecycle-managed timers cleared automatically on plugin teardown. */
  readonly timers: {
    setTimeout(callback: () => void | Promise<void>, ms: number): Dispose
    setInterval(callback: () => void | Promise<void>, ms: number): Dispose
  }

  /** 10. Strongly-typed event bus and short-circuiting async hooks. */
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

  /** 11. Read-only core runtime accessors, plugin config, scoped i18n, and reversible effects. */
  readonly core: PluginCoreServices
  readonly config: {
    get<T = Record<string, unknown>>(): T
    onChange(listener: (next: Record<string, unknown>) => void | Promise<void>): Dispose
  }
  readonly i18n: {
    register(dictionaries: { 'zh-CN': Record<string, string>; en: Record<string, string> }): Dispose
    /** Scoped translator intentionally named `t()` (not `tr()`) so core static key checks stay clean. */
    t(key: string, params?: Record<string, unknown>): string
  }
  effect(setup: () => void | Dispose | Promise<void | Dispose>, label: string): void
}

export interface CoworkerPlugin {
  readonly manifest: PluginManifest
  apply(ctx: PluginHostContext): void | Promise<void>
}

export class PluginHostError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PluginHostError'
    this.code = code
  }
}
