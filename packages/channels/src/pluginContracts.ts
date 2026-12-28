import { defineServiceToken, type Dispose, type PluginHostContext } from '@coworker/plugin-sdk'
import type { ChannelAdapter } from './shared/types.js'

export interface PluginChannelManagementProvider {
  managementSnapshot(): unknown
  executeManagementCommand(command: string, body: Record<string, unknown>): Promise<unknown>
}

export interface ChannelService {
  register(
    adapter: ChannelAdapter,
    options?: { management?: PluginChannelManagementProvider },
  ): Dispose
}

export const CHANNEL_SERVICE = defineServiceToken<ChannelService>('channels:registry')

/**
 * Provides `channels:registry` via `provideBound` so channel registrations are
 * automatically attributed to and revoked with the calling plugin.
 */
export function provideChannelService(ctx: PluginHostContext, service: ChannelService): string {
  ctx.services.provideBound(CHANNEL_SERVICE, (callerCtx) => ({
    register: (adapter, options) => {
      const dispose = service.register(adapter, options)
      return callerCtx.effect(() => dispose, `channel:${adapter.name}`)
    },
  }))
  return CHANNEL_SERVICE.id
}

export function registerChannel(
  ctx: PluginHostContext,
  adapter: ChannelAdapter,
  options?: { management?: PluginChannelManagementProvider },
): Dispose {
  return ctx.services.require(CHANNEL_SERVICE).register(adapter, options)
}
