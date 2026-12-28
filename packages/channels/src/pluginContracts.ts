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

export function registerChannel(
  ctx: PluginHostContext,
  adapter: ChannelAdapter,
  options?: { management?: PluginChannelManagementProvider },
): Dispose {
  return ctx.services.require(CHANNEL_SERVICE).register(adapter, options)
}
