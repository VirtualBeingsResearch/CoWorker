import { CHANNEL_SERVICE, type ChannelService } from '@coworker/channels'
import {
  ATTENTION_SERVICE,
  COMMUNICATE_SERVICE,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  TOOL_SERVICE,
  coworkerVersion,
  type AttentionService,
  type CommunicateService,
  type ToolService,
} from '@coworker/core'
import { I18N_SERVICE, type I18nService } from '@coworker/i18n'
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
 * Assembly plugin mounted alongside business plugins so domain services and
 * `core:prompt.instructions` enter Cordis 4 natively through the exact same
 * service-capability mechanism as every other provider.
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
      description: 'Provides Core, Channels, I18n, and Server domain service contracts to plugins',
      providesServices,
      definesExtensionPoints: [PROMPT_INSTRUCTIONS_EXTENSION_POINT.id],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      ctx.extensionPoints.define(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
        validate: (item) =>
          Boolean(item && typeof item.id === 'string' && typeof item.resolve === 'function'),
      })

      ctx.services.provide(SERVER_RUNTIME_INFO_SERVICE, options.serverInfo)
      ctx.services.provide(PUBLIC_HTTP_SERVICE, {
        registerRoute: (route) => options.dispatchers.publicHttp.register(ctx.pluginId, route),
      })
      ctx.services.provide(ADMIN_HTTP_SERVICE, {
        registerRoute: (route) => options.dispatchers.adminHttp.register(ctx.pluginId, route),
      })
      ctx.services.provide(UPGRADE_ROUTE_SERVICE, {
        registerUpgrade: (route) => options.dispatchers.upgrades.register(ctx.pluginId, route),
      })
      if (options.tools) ctx.services.provide(TOOL_SERVICE, options.tools)
      if (options.communicate) ctx.services.provide(COMMUNICATE_SERVICE, options.communicate)
      if (options.attention) ctx.services.provide(ATTENTION_SERVICE, options.attention)
      if (options.channels) ctx.services.provide(CHANNEL_SERVICE, options.channels)
      if (options.i18n) ctx.services.provide(I18N_SERVICE, options.i18n)
    },
  }
}
