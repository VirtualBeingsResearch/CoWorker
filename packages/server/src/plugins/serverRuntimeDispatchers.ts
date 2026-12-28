import { PROMPT_INSTRUCTIONS_EXTENSION_POINT, coworkerVersion } from '@coworker/core'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { PLUGIN_API_VERSION, type CoworkerPlugin, type PluginLogger } from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  PUBLIC_HTTP_SERVICE,
  SERVER_RUNTIME_INFO_SERVICE,
  UPGRADE_ROUTE_SERVICE,
  type ServerRuntimeInfo,
} from '@coworker/server-contracts'
import { PluginHttpDispatcher } from './dispatchers/httpDispatcher.js'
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
  readonly adminReservedPrefixes?: readonly string[]
}

export class ServerPluginDispatchers {
  readonly publicHttp: PluginHttpDispatcher
  readonly adminHttp: PluginHttpDispatcher
  readonly upgrades: PluginUpgradeDispatcher

  constructor(options: ServerPluginDispatchersOptions = {}) {
    this.publicHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.publicReservedPrefixes ?? DEFAULT_PUBLIC_RESERVED_PREFIXES,
    })
    this.adminHttp = new PluginHttpDispatcher({
      reservedPrefixes: options.adminReservedPrefixes ?? DEFAULT_ADMIN_RESERVED_PREFIXES,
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
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      ctx.services.provide(SERVER_RUNTIME_INFO_SERVICE, options.serverInfo)
      ctx.services.provideBound(PUBLIC_HTTP_SERVICE, (callerCtx) => ({
        registerRoute: (route) =>
          callerCtx.effect(
            () => options.dispatchers.publicHttp.register(callerCtx.pluginId, route),
            `http:${route.method}:${route.path}`,
          ),
      }))
      ctx.services.provideBound(ADMIN_HTTP_SERVICE, (callerCtx) => ({
        registerRoute: (route) =>
          callerCtx.effect(
            () => options.dispatchers.adminHttp.register(callerCtx.pluginId, route),
            `admin:${route.method}:${route.path}`,
          ),
      }))
      ctx.services.provideBound(UPGRADE_ROUTE_SERVICE, (callerCtx) => ({
        registerUpgrade: (route) =>
          callerCtx.effect(
            () => options.dispatchers.upgrades.register(callerCtx.pluginId, route),
            `upgrade:${route.pathPrefix}`,
          ),
      }))
    },
  }
}
