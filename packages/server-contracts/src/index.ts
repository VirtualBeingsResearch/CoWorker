import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  defineEventToken,
  defineExtensionPoint,
  defineServiceToken,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'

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

export interface PluginHostMatcher {
  /** A DNS suffix beginning with a dot, such as ".apps.example.com". */
  readonly hostSuffix: string
  /** Optional label prefix removed before returning the service subdomain. */
  readonly subdomainPrefix?: string
}

export interface PluginHostRouteContext {
  readonly remoteAddress?: string
  readonly request: Request
  readonly url: URL
  readonly host: string
  readonly subdomain: string
}

export interface PluginHostHttpRoute extends PluginHostMatcher {
  handler(ctx: PluginHostRouteContext): Response | null | Promise<Response | null>
}

export interface PluginHostUpgradeRoute extends PluginHostMatcher {
  handle(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    meta: { readonly host: string; readonly subdomain: string },
  ): boolean | void | Promise<boolean | void>
}

export interface HostHttpRouteRegistry {
  registerHostHandler(route: PluginHostHttpRoute): Dispose
}

export interface HostUpgradeRouteRegistry {
  registerHostUpgrade(route: PluginHostUpgradeRoute): Dispose
}

export const HOST_HTTP_SERVICE = defineServiceToken<HostHttpRouteRegistry>('server:host_http')
export const HOST_UPGRADE_SERVICE =
  defineServiceToken<HostUpgradeRouteRegistry>('server:host_upgrades')
export interface PluginUpgradeRoute {
  /** Exact path or prefix (such as `/ws/collab` or `/ws/events`). */
  readonly pathPrefix: string
  handle(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): boolean | void | Promise<boolean | void>
}

export interface HttpRouteRegistry {
  registerRoute(route: PluginHttpRoute): Dispose
}

export interface AdminRouteRegistry {
  registerRoute(route: Omit<PluginHttpRoute, 'allowBeforeSetup'>): Dispose
}

export interface UpgradeRouteRegistry {
  registerUpgrade(route: PluginUpgradeRoute): Dispose
}

export interface ServerRuntimeInfo {
  identityName(): string
  listActiveSpriteIds(): string[]
  publicEndpoints(): string[]
  /**
   * Whether the instance is still in first-run setup. Public plugin routes
   * marked `allowBeforeSetup` consult this to answer for themselves — e.g. the
   * OpenAI-compatible endpoint returns a `503 setup_required` JSON error
   * instead of the host's console redirect.
   */
  isSetupMode(): boolean
}

export type StatusVisibility = 'public_unauthenticated' | 'public_authenticated' | 'no_token'

export interface StatusFieldContribution {
  readonly key: string
  readonly visibility: readonly StatusVisibility[]
  resolve(): unknown
}

export interface NetworkEndpointCandidate {
  readonly kind: string
  readonly label: string
  readonly url: string
}

/**
 * Contributes public endpoint candidates (Tailscale, tunnel, ...). `resolve`
 * is called on demand and may return several candidates; failures resolve to
 * an empty list.
 */
export interface NetworkEndpointCandidatesContribution {
  readonly id: string
  resolve(): readonly NetworkEndpointCandidate[] | Promise<readonly NetworkEndpointCandidate[]>
}

export interface RuntimeDiagnosticEntry {
  readonly id: string
  readonly category: string
  resolve(): unknown
}

export interface AdminConfigPatchedEvent {
  readonly changedPaths: readonly string[]
  readonly revision: number
  readonly result: 'applied_now' | 'pending_restart' | 'pending_enable' | 'failed'
}

/** Read-only view of the cloudflared tunnel supervisor (provided by builtin:net-tunnel). */
export interface TunnelStatusService {
  snapshot(): {
    mode: 'off' | 'quick' | 'named'
    configured: boolean
    phase: string
    url: string | null
    public_url: string | null
    token_configured: boolean
    protocol: 'auto' | 'http2' | 'quic'
  }
}

/** Read-only view of the outbound E2EE relay client (provided by builtin:net-relay). */
export interface RelayStatusService {
  snapshot(): {
    enabled: boolean
    status: string
    relay_url: string
    public_base_url: string
    connected: boolean
  }
}

/**
 * SDK v2 configuration of the web-search tool plugin (camelCase bridge of the
 * legacy top-level `web_search.*` admin-config section). Lives here so server
 * assembly and admin config bridging never import the concrete plugin package.
 */
export interface WebSearchProviderConfig {
  strategy?: 'auto' | 'fixed'
  provider?: string
  providerOrder?: string[]
  disabledProviders?: string[]
  timeoutSeconds?: number
  ddgsBackend?: string
  bochaApiKey?: string
  zhipuApiKey?: string
  zhipuUseLlmKey?: boolean
  zhipuApiBase?: string
  zhipuSearchEngine?: string
  zhipuContentSize?: string
  zhipuPrimeApiKey?: string
  zhipuPrimeUseLlmKey?: boolean
  zhipuPrimeApiBase?: string
  zhipuPrimeContentSize?: string
  zhipuPrimeLocation?: string
  deepseekApiKey?: string
  deepseekUseLlmKey?: boolean
  deepseekApiBase?: string
  qianfanApiKey?: string
  qianfanApiBase?: string
  linkaiApiKey?: string
  linkaiApiBase?: string
  anysearchApiKey?: string
  anysearchAnonymous?: boolean
  anysearchZone?: string
  anysearchLanguage?: string
  serplyApiKey?: string
  tavilyApiKey?: string
  tavilySearchDepth?: string
  searxngBaseUrl?: string
  searxngLanguage?: string
  searxngCategories?: string
  keenableApiKey?: string
  keenableAnonymous?: boolean
  llmZhipuApiKey?: string
  llmDeepseekApiKey?: string
}

/**
 * Node-only host filesystem paths for plugins. Replaces the former
 * `ctx.dataDir` / `ctx.workspaceRoot` SDK-context properties so
 * `@coworker/plugin-sdk` (and `@coworker/plugin-host/browser`) stay free of
 * Node environment coupling. Provided by `builtin:server-provider`; absent in
 * pure unit-test hosts, where plugins fall back to their own defaults.
 */
export interface NodeHostEnvironment {
  /** Global state root directory (the server's `config.dataDir`). */
  readonly dataDir: string
  /** Per-plugin isolated data directory: `<dataDir>/plugins/<sanitizedPluginId>`. */
  readonly pluginDataDir: string
  /** Workspace root directory. */
  readonly workspaceRoot: string
}

export const NODE_HOST_ENV_SERVICE = defineServiceToken<NodeHostEnvironment>('server:host_env')
export const SERVER_HOST_ENV_SHORTCUT = 'hostEnv' as const

export const PUBLIC_HTTP_SERVICE = defineServiceToken<HttpRouteRegistry>('server:http')
export const ADMIN_HTTP_SERVICE = defineServiceToken<AdminRouteRegistry>('server:admin')
export const UPGRADE_ROUTE_SERVICE = defineServiceToken<UpgradeRouteRegistry>('server:upgrades')
export const SERVER_RUNTIME_INFO_SERVICE =
  defineServiceToken<ServerRuntimeInfo>('server:runtime_info')

export const SERVER_HTTP_SHORTCUT = 'http' as const
export const SERVER_ADMIN_SHORTCUT = 'admin' as const
export const SERVER_UPGRADES_SHORTCUT = 'upgrades' as const
export const SERVER_INFO_SHORTCUT = 'serverInfo' as const

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly http?: HttpRouteRegistry
    readonly admin?: AdminRouteRegistry
    readonly upgrades?: UpgradeRouteRegistry
    readonly serverInfo?: ServerRuntimeInfo
    readonly hostEnv?: NodeHostEnvironment
  }
}

export const TUNNEL_STATUS_SERVICE = defineServiceToken<TunnelStatusService>('server:tunnel_status')
export const RELAY_STATUS_SERVICE = defineServiceToken<RelayStatusService>('server:relay_status')

export const STATUS_FIELDS_EXTENSION_POINT =
  defineExtensionPoint<StatusFieldContribution>('server:status.fields')
export const NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT =
  defineExtensionPoint<NetworkEndpointCandidatesContribution>('server:network.endpoint_candidates')
export const RUNTIME_DIAGNOSTICS_EXTENSION_POINT = defineExtensionPoint<RuntimeDiagnosticEntry>(
  'server:runtime.diagnostics',
)

export const ADMIN_CONFIG_PATCHED_EVENT = defineEventToken<AdminConfigPatchedEvent>(
  'server:admin.config_patched',
)

export function registerPublicRoute(ctx: PluginHostContext, route: PluginHttpRoute): Dispose {
  const registry = ctx.services.require(PUBLIC_HTTP_SERVICE)
  return registry.registerRoute(route)
}

export function registerAdminRoute(
  ctx: PluginHostContext,
  route: Omit<PluginHttpRoute, 'allowBeforeSetup'>,
): Dispose {
  const registry = ctx.services.require(ADMIN_HTTP_SERVICE)
  return registry.registerRoute(route)
}

export function registerUpgradeRoute(ctx: PluginHostContext, route: PluginUpgradeRoute): Dispose {
  const registry = ctx.services.require(UPGRADE_ROUTE_SERVICE)
  return registry.registerUpgrade(route)
}

export {
  WEB_CONTRACTS_API_VERSION,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
  type ChannelDisplayMeta,
  type DeclarativeConfigCard,
  type DeclarativeConfigUi,
  type DeclarativeFieldOption,
  type DeclarativeFieldSchema,
  type ResolvePluginWebBundleOptions,
  type StandalonePageDescriptor,
  type WebClientBundleDescriptor,
  type WebPrincipalKind,
  type WebUiContribution,
  type WebUiSurface,
} from './webUi.js'
