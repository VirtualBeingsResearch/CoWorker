import {
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  coworkerVersion,
  type ResolvedPromptInstructionEntry,
} from '@coworker/core'
import path from 'node:path'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import {
  PLUGIN_API_VERSION,
  PluginHostError,
  type CoworkerPlugin,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  HOST_HTTP_SERVICE,
  HOST_UPGRADE_SERVICE,
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  NODE_HOST_ENV_SERVICE,
  PUBLIC_HTTP_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  SERVER_ADMIN_SHORTCUT,
  SERVER_HOST_ENV_SHORTCUT,
  SERVER_HTTP_SHORTCUT,
  SERVER_INFO_SHORTCUT,
  SERVER_RUNTIME_INFO_SERVICE,
  SERVER_UPGRADES_SHORTCUT,
  STATUS_FIELDS_EXTENSION_POINT,
  UPGRADE_ROUTE_SERVICE,
  WEB_UI_EXTENSION_POINT,
  type ServerRuntimeInfo,
} from '@coworker/server-contracts'
import { PluginHttpDispatcher, type ReservedRouteOwnerRule } from './dispatchers/httpDispatcher.js'
import { PluginUpgradeDispatcher } from './dispatchers/upgradeDispatcher.js'
import {
  PluginHostHttpDispatcher,
  PluginHostUpgradeDispatcher,
} from './dispatchers/hostDispatcher.js'
import { isReservedStandaloneSlug, validateWebUiContribution } from './webUiRegistry.js'

export const DEFAULT_PUBLIC_RESERVED_PREFIXES = [
  '/',
  '/index.html',
  '/admin',
  '/favicon.png',
  '/assets',
  '/p',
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
  '/api/plugin-assets',
  '/api/public/plugins',
  '/api/migrate',
  '/api/bootstrap',
  '/api/chat',
  '/api/debug',
  '/api/mailbox',
  '/api/attention',
  '/api/communicate',
  '/api/triggers',
] as const

export const DEFAULT_ADMIN_RESERVED_PREFIXES = [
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
  '/events',
] as const

export interface ServerPluginDispatchersOptions {
  readonly publicReservedPrefixes?: readonly string[]
  readonly publicReservedOwners?: readonly ReservedRouteOwnerRule[]
  readonly adminReservedPrefixes?: readonly string[]
  readonly adminReservedOwners?: readonly ReservedRouteOwnerRule[]
  readonly getReservedPrimaryHosts?: () => readonly string[]
}

export class ServerPluginDispatchers {
  readonly publicHttp: PluginHttpDispatcher
  readonly adminHttp: PluginHttpDispatcher
  readonly upgrades: PluginUpgradeDispatcher
  readonly hostHttp: PluginHostHttpDispatcher
  readonly hostUpgrades: PluginHostUpgradeDispatcher
  private readonly resolveReservedPrimaryHosts: () => readonly string[]

  constructor(options: ServerPluginDispatchersOptions = {}) {
    this.publicHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.publicReservedPrefixes ?? DEFAULT_PUBLIC_RESERVED_PREFIXES,
      ...(options.publicReservedOwners ? { reservedOwners: options.publicReservedOwners } : {}),
    })
    this.adminHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.adminReservedPrefixes ?? DEFAULT_ADMIN_RESERVED_PREFIXES,
      ...(options.adminReservedOwners ? { reservedOwners: options.adminReservedOwners } : {}),
    })
    this.upgrades = new PluginUpgradeDispatcher()
    this.hostHttp = new PluginHostHttpDispatcher()
    this.hostUpgrades = new PluginHostUpgradeDispatcher()
    this.resolveReservedPrimaryHosts =
      options.getReservedPrimaryHosts ?? (() => ['localhost', '127.0.0.1'])
  }

  getReservedPrimaryHosts(): readonly string[] {
    return this.resolveReservedPrimaryHosts()
  }
}

/**
 * Resolves all active `core:prompt.instructions` contributions as structured
 * entries (`pluginId`, `key`, `id`, `label`, `text`, `formatDeltaNotice`) in
 * deterministic order (`priority` desc, `pluginId` asc, `key` asc) for
 * `SystemPromptBuilder` and `PromptPrefixGate`.
 */
export function resolvePromptInstructionEntries(
  pluginHost: CoworkerPluginHost,
  logger?: PluginLogger,
): ResolvedPromptInstructionEntry[] {
  const entries = pluginHost.extensionPoints.listEntries(PROMPT_INSTRUCTIONS_EXTENSION_POINT)
  const resolved: ResolvedPromptInstructionEntry[] = []
  for (const entry of entries) {
    try {
      const raw = entry.contribution.resolve()
      const blocks: string[] = []
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (trimmed) blocks.push(trimmed)
      } else if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === 'string') {
            const trimmed = item.trim()
            if (trimmed) blocks.push(trimmed)
          }
        }
      }
      if (blocks.length === 0) continue
      let label = entry.contribution.id || entry.key
      if (typeof entry.contribution.label === 'function') {
        try {
          const computed = entry.contribution.label().trim()
          if (computed) label = computed
        } catch (labelErr) {
          logger?.warn(
            `Prompt instruction label resolver "${entry.pluginId}" (key="${entry.key}") failed:`,
            labelErr,
          )
        }
      } else if (
        typeof entry.contribution.label === 'string' &&
        entry.contribution.label.trim().length > 0
      ) {
        label = entry.contribution.label.trim()
      }
      resolved.push({
        pluginId: entry.pluginId,
        key: entry.key,
        id: entry.contribution.id,
        label,
        text: blocks.join('\n\n'),
        ...(entry.contribution.formatDeltaNotice
          ? { formatDeltaNotice: entry.contribution.formatDeltaNotice.bind(entry.contribution) }
          : {}),
      })
    } catch (error) {
      logger?.warn(
        `Prompt instruction contributor "${entry.pluginId}" (key="${entry.key}") failed:`,
        error,
      )
    }
  }
  return resolved
}

/**
 * Resolves all active `core:prompt.instructions` contributions in deterministic
 * order (`priority` desc, `pluginId` asc, `key` asc) so system-prompt prefixes
 * remain cache-stable across startups and reloads.
 */
export function resolvePromptInstructions(
  pluginHost: CoworkerPluginHost,
  logger?: PluginLogger,
): string[] {
  const entries = pluginHost.extensionPoints.listEntries(PROMPT_INSTRUCTIONS_EXTENSION_POINT)
  const resolved: string[] = []
  for (const entry of entries) {
    try {
      const raw = entry.contribution.resolve()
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
      logger?.warn(
        `Prompt instruction contributor "${entry.pluginId}" (key="${entry.key}") failed:`,
        error,
      )
    }
  }
  return resolved
}

export interface ServerProviderOptions {
  readonly dispatchers: ServerPluginDispatchers
  readonly serverInfo: ServerRuntimeInfo
  /** Global state root directory exposed to plugins as `NODE_HOST_ENV_SERVICE.dataDir`. */
  readonly dataDir: string
  /** Workspace root directory exposed to plugins as `NODE_HOST_ENV_SERVICE.workspaceRoot`. */
  readonly workspaceRoot: string
}

export const SERVER_PROVIDER_PLUGIN_ID = 'builtin:server-provider'

/**
 * Per-plugin data directory under the global state root. Mirrors the historic
 * `ctx.dataDir` layout exactly (`<dataDir>/plugins/<sanitizedPluginId>`) so
 * existing plugin state directories keep their on-disk paths.
 */
export function resolvePluginDataDir(dataDir: string, pluginId: string): string {
  return path.join(dataDir, 'plugins', pluginId.replace(/[^a-zA-Z0-9._-]/g, '_'))
}

/**
 * Server-owned built-in provider plugin exposing caller-bound HTTP, Admin HTTP,
 * WebSocket Upgrade, Node host environment, and runtime metadata services.
 *
 * Route registration executes inside `callerCtx.effect(...)` so inactive caller
 * contexts are rejected before any dispatcher mutation occurs.
 */
export function createServerProvider(options: ServerProviderOptions): CoworkerPlugin {
  return {
    manifest: {
      id: SERVER_PROVIDER_PLUGIN_ID,
      version: coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'CoWorker Server Services',
      description:
        'Provides caller-bound Server HTTP, Admin HTTP, Upgrade, Node host environment, and runtime info services',
      category: 'core',
      localizedDisplayName: { 'zh-CN': 'CoWorker 服务端服务', en: 'CoWorker Server Services' },
      localizedDescription: {
        'zh-CN': '提供按调用方绑定的服务端 HTTP、管理 HTTP、升级、Node 宿主环境与运行时信息服务。',
        en: 'Provides caller-bound Server HTTP, Admin HTTP, Upgrade, Node host environment, and runtime info services.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/docs/development/plugins.md',
      providesServices: [
        SERVER_RUNTIME_INFO_SERVICE.id,
        NODE_HOST_ENV_SERVICE.id,
        PUBLIC_HTTP_SERVICE.id,
        ADMIN_HTTP_SERVICE.id,
        UPGRADE_ROUTE_SERVICE.id,
        HOST_HTTP_SERVICE.id,
        HOST_UPGRADE_SERVICE.id,
      ],
      definesExtensionPoints: [
        STATUS_FIELDS_EXTENSION_POINT.id,
        NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT.id,
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT.id,
        WEB_UI_EXTENSION_POINT.id,
      ],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      ctx.extensionPoints.define(STATUS_FIELDS_EXTENSION_POINT, {
        requireKey: true,
        validate: (item) =>
          Boolean(
            item &&
            typeof item.key === 'string' &&
            item.key.trim().length > 0 &&
            Array.isArray(item.visibility) &&
            typeof item.resolve === 'function',
          ),
      })
      ctx.extensionPoints.define(NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT, {
        requireKey: true,
        validate: (item) =>
          Boolean(
            item &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            typeof item.resolve === 'function',
          ),
      })
      ctx.extensionPoints.define(RUNTIME_DIAGNOSTICS_EXTENSION_POINT, {
        requireKey: true,
        validate: (item) =>
          Boolean(
            item &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            typeof item.resolve === 'function',
          ),
      })
      ctx.extensionPoints.define(WEB_UI_EXTENSION_POINT, {
        requireKey: true,
        validate: (item) => {
          const slug = item?.standalonePage?.slug
          if (typeof slug === 'string' && isReservedStandaloneSlug(slug)) {
            throw new PluginHostError(
              'duplicate_route',
              `Standalone page slug "/p/${slug}" is reserved by the host`,
            )
          }
          const check = validateWebUiContribution(item)
          if (!check.ok) return check
          if (slug) {
            const existing = ctx.extensionPoints
              .listEntries(WEB_UI_EXTENSION_POINT)
              .find((entry) => entry.contribution.standalonePage?.slug === slug)
            if (existing) {
              throw new PluginHostError(
                'duplicate_route',
                `Standalone page slug "/p/${slug}" conflicts with "${existing.pluginId}"`,
              )
            }
          }
          return check
        },
      })

      ctx.services.provide(SERVER_RUNTIME_INFO_SERVICE, options.serverInfo, {
        shortcut: SERVER_INFO_SHORTCUT,
      })
      ctx.services.provideBound(
        NODE_HOST_ENV_SERVICE,
        (callerCtx) => ({
          dataDir: options.dataDir,
          pluginDataDir: resolvePluginDataDir(options.dataDir, callerCtx.pluginId),
          workspaceRoot: options.workspaceRoot,
        }),
        { shortcut: SERVER_HOST_ENV_SHORTCUT },
      )
      ctx.services.provideBound(
        PUBLIC_HTTP_SERVICE,
        (callerCtx) => ({
          registerRoute: (route) =>
            callerCtx.effect(
              () => options.dispatchers.publicHttp.register(callerCtx.pluginId, route),
              `http:${route.method}:${route.path}`,
            ),
        }),
        { shortcut: SERVER_HTTP_SHORTCUT },
      )
      ctx.services.provideBound(
        ADMIN_HTTP_SERVICE,
        (callerCtx) => ({
          registerRoute: (route) =>
            callerCtx.effect(
              () => options.dispatchers.adminHttp.register(callerCtx.pluginId, route),
              `admin:${route.method}:${route.path}`,
            ),
        }),
        { shortcut: SERVER_ADMIN_SHORTCUT },
      )
      ctx.services.provideBound(
        UPGRADE_ROUTE_SERVICE,
        (callerCtx) => ({
          registerUpgrade: (route) =>
            callerCtx.effect(
              () => options.dispatchers.upgrades.register(callerCtx.pluginId, route),
              `upgrade:${route.pathPrefix}`,
            ),
        }),
        { shortcut: SERVER_UPGRADES_SHORTCUT },
      )
      ctx.services.provideBound(HOST_HTTP_SERVICE, (callerCtx) => ({
        registerHostHandler: (route) =>
          callerCtx.effect(
            () => options.dispatchers.hostHttp.register(callerCtx.pluginId, route),
            `host-http:${route.subdomainPrefix ?? ''}*.${route.hostSuffix}`,
          ),
      }))
      ctx.services.provideBound(HOST_UPGRADE_SERVICE, (callerCtx) => ({
        registerHostUpgrade: (route) =>
          callerCtx.effect(
            () => options.dispatchers.hostUpgrades.register(callerCtx.pluginId, route),
            `host-upgrade:${route.subdomainPrefix ?? ''}*.${route.hostSuffix}`,
          ),
      }))
    },
  }
}
