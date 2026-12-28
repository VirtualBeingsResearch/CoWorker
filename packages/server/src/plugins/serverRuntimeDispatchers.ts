import { CHANNEL_SERVICE, provideChannelService, type ChannelService } from '@coworker/channels'
import {
  ATTENTION_SERVICE,
  COMMUNICATE_SERVICE,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  TOOL_SERVICE,
  coworkerVersion,
  provideCoreServices,
  type AttentionService,
  type CommunicateService,
  type ToolService,
} from '@coworker/core'
import { I18N_SERVICE, provideI18nService, type I18nService } from '@coworker/i18n'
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

export interface CoreAssemblyPluginOptions {
  readonly dispatchers: ServerPluginDispatchers
  readonly serverInfo: ServerRuntimeInfo
  readonly tools?: ToolService
  readonly communicate?: CommunicateService
  readonly attention?: AttentionService
  readonly channels?: ChannelService
  readonly i18n?: I18nService
}

export const ASSEMBLY_PLUGIN_ID = 'builtin:runtime-assembly'

/**
 * Thin assembly plugin composing Server-owned caller-bound route services with
 * Core-, Channels-, and I18n-owned provider helpers.
 */
export function createRuntimeAssemblyPlugin(options: CoreAssemblyPluginOptions): CoworkerPlugin {
  const providesServices: string[] = [
    SERVER_RUNTIME_INFO_SERVICE.id,
    PUBLIC_HTTP_SERVICE.id,
    ADMIN_HTTP_SERVICE.id,
    UPGRADE_ROUTE_SERVICE.id,
  ]
  if (options.tools) providesServices.push(TOOL_SERVICE.id)
  if (options.communicate) providesServices.push(COMMUNICATE_SERVICE.id)
  if (options.attention) providesServices.push(ATTENTION_SERVICE.id)
  if (options.channels) providesServices.push(CHANNEL_SERVICE.id)
  if (options.i18n) providesServices.push(I18N_SERVICE.id)

  return {
    manifest: {
      id: ASSEMBLY_PLUGIN_ID,
      version: coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'CoWorker Runtime Services',
      description:
        'Assembles Core, Channels, I18n, and Server domain service contracts for plugins',
      providesServices,
      definesExtensionPoints: [PROMPT_INSTRUCTIONS_EXTENSION_POINT.id],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      // Server owns HTTP, Admin HTTP, Upgrade, and runtime metadata services.
      // Every route registry uses provideBound so ownership & teardown belong to the caller plugin!
      ctx.services.provide(SERVER_RUNTIME_INFO_SERVICE, options.serverInfo)
      ctx.services.provideBound(PUBLIC_HTTP_SERVICE, (callerCtx) => ({
        registerRoute: (route) => {
          const dispose = options.dispatchers.publicHttp.register(callerCtx.pluginId, route)
          return callerCtx.effect(() => dispose, `http:${route.method}:${route.path}`)
        },
      }))
      ctx.services.provideBound(ADMIN_HTTP_SERVICE, (callerCtx) => ({
        registerRoute: (route) => {
          const dispose = options.dispatchers.adminHttp.register(callerCtx.pluginId, route)
          return callerCtx.effect(() => dispose, `admin:${route.method}:${route.path}`)
        },
      }))
      ctx.services.provideBound(UPGRADE_ROUTE_SERVICE, (callerCtx) => ({
        registerUpgrade: (route) => {
          const dispose = options.dispatchers.upgrades.register(callerCtx.pluginId, route)
          return callerCtx.effect(() => dispose, `upgrade:${route.pathPrefix}`)
        },
      }))

      // Delegate Core, Channels, and I18n provider registration back to their owning packages.
      provideCoreServices(ctx, {
        ...(options.tools ? { tools: options.tools } : {}),
        ...(options.communicate ? { communicate: options.communicate } : {}),
        ...(options.attention ? { attention: options.attention } : {}),
      })
      if (options.channels) provideChannelService(ctx, options.channels)
      if (options.i18n) provideI18nService(ctx, options.i18n)
    },
  }
}
