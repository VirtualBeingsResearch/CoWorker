import { PROMPT_INSTRUCTIONS_EXTENSION_POINT, coworkerVersion } from '@coworker/core'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { PLUGIN_API_VERSION, type CoworkerPlugin, type PluginLogger } from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  PUBLIC_HTTP_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  SERVER_ADMIN_SHORTCUT,
  SERVER_HTTP_SHORTCUT,
  SERVER_INFO_SHORTCUT,
  SERVER_RUNTIME_INFO_SERVICE,
  SERVER_UPGRADES_SHORTCUT,
  STATUS_FIELDS_EXTENSION_POINT,
  UPGRADE_ROUTE_SERVICE,
  type ServerRuntimeInfo,
} from '@coworker/server-contracts'
import { PluginHttpDispatcher, type ReservedRouteOwnerRule } from './dispatchers/httpDispatcher.js'
import { PluginUpgradeDispatcher } from './dispatchers/upgradeDispatcher.js'

export const DEFAULT_PUBLIC_RESERVED_PREFIXES = [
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
] as const

export interface ServerPluginDispatchersOptions {
  readonly publicReservedPrefixes?: readonly string[]
  readonly publicReservedOwners?: readonly ReservedRouteOwnerRule[]
  readonly adminReservedPrefixes?: readonly string[]
  readonly adminReservedOwners?: readonly ReservedRouteOwnerRule[]
}

export class ServerPluginDispatchers {
  readonly publicHttp: PluginHttpDispatcher
  readonly adminHttp: PluginHttpDispatcher
  readonly upgrades: PluginUpgradeDispatcher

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
  }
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
}

export const SERVER_PROVIDER_PLUGIN_ID = 'builtin:server-provider'

/**
 * Server-owned built-in provider plugin exposing caller-bound HTTP, Admin HTTP,
 * WebSocket Upgrade, and runtime metadata services.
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
      displayName: 'CoWorker Server Services',
      description:
        'Provides caller-bound Server HTTP, Admin HTTP, Upgrade, and runtime info services',
      providesServices: [
        SERVER_RUNTIME_INFO_SERVICE.id,
        PUBLIC_HTTP_SERVICE.id,
        ADMIN_HTTP_SERVICE.id,
        UPGRADE_ROUTE_SERVICE.id,
      ],
      definesExtensionPoints: [
        STATUS_FIELDS_EXTENSION_POINT.id,
        NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT.id,
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT.id,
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
        validate: (item) =>
          Boolean(
            item &&
            typeof item.kind === 'string' &&
            item.kind.trim().length > 0 &&
            typeof item.url === 'string' &&
            item.url.trim().length > 0,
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

      ctx.services.provide(SERVER_RUNTIME_INFO_SERVICE, options.serverInfo, {
        shortcut: SERVER_INFO_SHORTCUT,
      })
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
    },
  }
}
