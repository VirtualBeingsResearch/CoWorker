import { coworkerVersion } from '@coworker/core'
import {
  PLUGIN_API_VERSION,
  PluginHostError,
  defineServiceToken,
  type CoworkerPlugin,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import type { ChannelRegistry } from './shared/registry.js'
import type { ChannelAdapter } from './shared/types.js'

export interface PluginChannelManagementProvider {
  managementSnapshot(): unknown
  executeManagementCommand(command: string, body: Record<string, unknown>): Promise<unknown>
}

export interface ChannelService {
  register(
    adapter: ChannelAdapter,
    options?: { management?: PluginChannelManagementProvider },
  ): Dispose | Promise<Dispose>
}

export const CHANNEL_SERVICE = defineServiceToken<ChannelService>('channels:registry')
export const CHANNEL_SERVICE_SHORTCUT = 'channels' as const
export const CHANNEL_PROVIDER_PLUGIN_ID = 'builtin:channels-provider'

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly channels?: ChannelService
  }
}

export interface ChannelProviderOptions {
  readonly registry?: ChannelRegistry
  readonly service?: ChannelService
  readonly version?: string
}

function createChannelServiceFromRegistry(registry: ChannelRegistry): ChannelService {
  return {
    async register(adapter, opts) {
      registry.register(adapter, opts?.management)
      if (registry.isStarted()) {
        try {
          await registry.startOne(adapter.name)
        } catch (error) {
          if (registry.get(adapter.name) === adapter) {
            registry.unregister(adapter.name)
          }
          throw error
        }
      }
      let disposePromise: Promise<void> | null = null
      return () => {
        if (disposePromise) return disposePromise
        disposePromise = (async () => {
          if (registry.get(adapter.name) !== adapter) return
          try {
            await registry.stopOne(adapter.name)
          } finally {
            // A failed stop must not leave a zombie adapter registered: the
            // caller-bound dispose always revokes the registration if still owned.
            if (registry.get(adapter.name) === adapter) {
              registry.unregister(adapter.name)
            }
          }
        })()
        return disposePromise
      }
    },
  }
}

/**
 * Provides `channels:registry` via `provideBound` so channel registrations are
 * checked against caller liveness before mutating the registry, await channel
 * startup when already running, and automatically revoke with the caller.
 */
export function provideChannelService(ctx: PluginHostContext, service: ChannelService): string {
  ctx.services.provideBound(
    CHANNEL_SERVICE,
    (callerCtx) => ({
      register: async (adapter, options) => {
        if (!callerCtx.isLive()) {
          throw new PluginHostError(
            'inactive_context',
            `Cannot call "channels.register" on inactive context "${callerCtx.pluginId}"`,
          )
        }
        const dispose = await service.register(adapter, options)
        if (!callerCtx.isLive()) {
          await dispose()
          throw new PluginHostError(
            'inactive_context',
            `Context "${callerCtx.pluginId}" became inactive while starting channel "${adapter.name}"`,
          )
        }
        return callerCtx.effect(() => dispose, `channel:${adapter.name}`)
      },
    }),
    { shortcut: CHANNEL_SERVICE_SHORTCUT },
  )
  return CHANNEL_SERVICE.id
}

/**
 * Channels-owned built-in provider plugin exposing caller-bound `channels:registry`.
 */
export function createChannelProvider(options: ChannelProviderOptions): CoworkerPlugin {
  const service =
    options.service ??
    (options.registry ? createChannelServiceFromRegistry(options.registry) : undefined)
  if (!service) {
    throw new Error('createChannelProvider requires either `registry` or `service`')
  }

  return {
    manifest: {
      id: CHANNEL_PROVIDER_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'CoWorker Channel Services',
      description: 'Provides caller-bound channel registration and lifecycle management',
      providesServices: [CHANNEL_SERVICE.id],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      provideChannelService(ctx, service)
    },
  }
}

export function registerChannel(
  ctx: PluginHostContext,
  adapter: ChannelAdapter,
  options?: { management?: PluginChannelManagementProvider },
): Dispose | Promise<Dispose> {
  return ctx.services.require(CHANNEL_SERVICE).register(adapter, options)
}
