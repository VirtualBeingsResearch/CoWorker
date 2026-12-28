import { CHANNEL_SERVICE, WeixinChannelManager } from '@coworker/channels'
import { coworkerVersion } from '@coworker/core'
import { PLUGIN_API_VERSION, defineServiceToken, type CoworkerPlugin } from '@coworker/plugin-sdk'

export const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'
export const WEIXIN_MANAGER_SERVICE = defineServiceToken<WeixinChannelManager>(
  'builtin:channel-weixin.manager',
)

export interface WeixinPluginRuntimeConfig {
  readonly enabled: boolean
  readonly maxDownloadMb: number
  readonly maxUploadMb: number
  readonly uploadTimeoutSeconds: number
}

export interface WeixinPluginOptions extends WeixinPluginRuntimeConfig {
  readonly dataDir: string
  readonly stateDir: string
  readonly workspaceRoot: string
  /** Optional live config reader so hot reload picks up latest admin overrides. */
  readonly getConfig?: () => WeixinPluginRuntimeConfig
}

export function createWeixinPlugin(options: WeixinPluginOptions): CoworkerPlugin {
  return {
    manifest: {
      id: WEIXIN_PLUGIN_ID,
      version: coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'Weixin Claw Channel',
      description: 'Weixin iLink long-polling channel adapter and QR pairing management',
      requires: [CHANNEL_SERVICE.id],
      providesServices: [WEIXIN_MANAGER_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const live = options.getConfig?.() ?? options
      const manager = new WeixinChannelManager({
        dataDir: options.dataDir,
        stateDir: options.stateDir,
        workspaceRoot: options.workspaceRoot,
        enabled: live.enabled,
        maxDownloadMb: live.maxDownloadMb,
        maxUploadMb: live.maxUploadMb,
        uploadTimeoutSeconds: live.uploadTimeoutSeconds,
      })

      ctx.effect(
        () => channels.register(manager, { management: manager }),
        `channel:${manager.name}`,
      )
      ctx.services.provide(WEIXIN_MANAGER_SERVICE, manager)
    },
  }
}
