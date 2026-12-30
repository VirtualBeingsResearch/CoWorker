import { coworkerVersion, PROMPT_INSTRUCTIONS_EXTENSION_POINT } from '@coworker/core'
import {
  CHANNEL_SERVICE,
  CHANNEL_SERVICE_SHORTCUT,
  type ChannelAdapter,
  type ChannelDescriptor,
  type ChannelService as ChannelServiceContract,
  type ChannelStatusSnapshot,
  type RegisterChannelOptions,
} from '@coworker/channel-contracts'
import {
  PLUGIN_API_VERSION,
  PluginHostError,
  type CoworkerPlugin,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import type { ChannelRegistry } from './shared/registry.js'
import type { ChannelStorageLocations } from './shared/registry.js'

export {
  CHANNEL_SERVICE,
  type ChannelDescriptor,
  type RegisterChannelOptions,
} from '@coworker/channel-contracts'

export const CHANNEL_PROVIDER_PLUGIN_ID = 'builtin:channels-provider'

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly channels?: ChannelServiceContract
  }
}

export interface ChannelProviderOptions {
  readonly registry?: ChannelRegistry
  readonly service?: ChannelServiceContract
  readonly version?: string
  /** Storage locations the runtime contexts are built from (data/state/workspace). */
  readonly storage?: ChannelStorageLocations
  /**
   * Prompt instructions for channels registered directly by the assembly (the
   * interim stream fallback) — contributed once, under the unified
   * `core:prompt.instructions` rail.
   */
  readonly promptInstructions?: readonly {
    readonly id: string
    readonly resolve: () => string | readonly string[] | null | undefined
    readonly priority?: number
  }[]
}

function createChannelServiceFromRegistry(registry: ChannelRegistry): ChannelServiceContract {
  return {
    async register(descriptor, adapter) {
      registry.registerDescriptor(descriptor, adapter, { trustTier: 'builtin' })
      if (registry.isStarted()) {
        try {
          await registry.startOne(descriptor.id)
        } catch (error) {
          if (registry.get(descriptor.id) === adapter) {
            registry.unregister(descriptor.id)
          }
          throw error
        }
      }
      let disposePromise: Promise<void> | null = null
      return () => {
        if (disposePromise) return disposePromise
        disposePromise = (async () => {
          if (registry.get(descriptor.id) !== adapter) return
          try {
            await registry.stopOne(descriptor.id)
          } finally {
            // A failed stop must not leave a zombie adapter registered: the
            // caller-bound dispose always revokes the registration if still owned.
            if (registry.get(descriptor.id) === adapter) {
              registry.unregister(descriptor.id)
            }
          }
        })()
        return disposePromise
      }
    },
    listDescriptors: () => registry.listChannelDescriptors(),
    listStatuses: (): ChannelStatusSnapshot[] => registry.listStatuses(),
  }
}

/**
 * Provides `channels:registry` via `provideBound` so channel registrations are
 * checked against caller liveness before mutating the registry, await channel
 * startup when already running, automatically revoke with the caller, and
 * contribute their prompt instructions under the single prompt rail.
 */
export function provideChannelService(
  ctx: PluginHostContext,
  service: ChannelServiceContract,
): string {
  ctx.services.provideBound(
    CHANNEL_SERVICE,
    (callerCtx) => ({
      register: async (descriptor, adapter, options) => {
        if (!callerCtx.isLive()) {
          throw new PluginHostError(
            'inactive_context',
            `Cannot call "channels.register" on inactive context "${callerCtx.pluginId}"`,
          )
        }
        const dispose = await service.register(descriptor, adapter, options)
        if (!callerCtx.isLive()) {
          await dispose()
          throw new PluginHostError(
            'inactive_context',
            `Context "${callerCtx.pluginId}" became inactive while starting channel "${descriptor.id}"`,
          )
        }
        const prompt = options?.promptInstructions
        if (prompt) {
          callerCtx.extensionPoints.contribute(
            PROMPT_INSTRUCTIONS_EXTENSION_POINT,
            { id: 'channel:' + descriptor.id, resolve: prompt },
            { key: 'channel:' + descriptor.id, priority: options?.promptPriority ?? 0 },
          )
        }
        return callerCtx.effect(() => dispose, `channel:${descriptor.id}`)
      },
    }),
    { shortcut: CHANNEL_SERVICE_SHORTCUT },
  )
  return CHANNEL_SERVICE.id
}

/**
 * Channels-owned built-in provider plugin exposing caller-bound
 * `channels:registry`, building every runtime context from the assembly's
 * storage locations.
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
      const registry = options.registry
      if (registry && options.storage) {
        registry.setContextFactory((channelId) =>
          registry.createContext(channelId, options.storage!),
        )
      }
      for (const instruction of options.promptInstructions ?? []) {
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          { id: instruction.id, resolve: instruction.resolve },
          { key: instruction.id, priority: instruction.priority ?? 0 },
        )
      }
      provideChannelService(ctx, service)
    },
  }
}

export function registerChannel(
  ctx: PluginHostContext,
  descriptor: ChannelDescriptor,
  adapter: ChannelAdapter,
  options?: RegisterChannelOptions,
): Promise<Dispose> {
  return ctx.services.require(CHANNEL_SERVICE).register(descriptor, adapter, options)
}
