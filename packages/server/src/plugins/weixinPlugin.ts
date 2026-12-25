import { WeixinChannelManager } from '@coworker/channels'
import { coworkerVersion } from '@coworker/core'
import { PLUGIN_API_VERSION, defineServiceToken, type CoworkerPlugin } from '@coworker/plugin-sdk'

export const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'
export const WEIXIN_MANAGER_SERVICE = defineServiceToken<WeixinChannelManager>(
  'builtin:channel-weixin.manager',
)

export interface WeixinPluginOptions {
  readonly dataDir: string
  readonly stateDir: string
  readonly workspaceRoot: string
  readonly enabled: boolean
  readonly maxDownloadMb: number
  readonly maxUploadMb: number
  readonly uploadTimeoutSeconds: number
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
      providesServices: [WEIXIN_MANAGER_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const manager = new WeixinChannelManager({
        dataDir: options.dataDir,
        stateDir: options.stateDir,
        workspaceRoot: options.workspaceRoot,
        enabled: options.enabled,
        maxDownloadMb: options.maxDownloadMb,
        maxUploadMb: options.maxUploadMb,
        uploadTimeoutSeconds: options.uploadTimeoutSeconds,
      })

      ctx.channels.register(manager, { management: manager })
      ctx.services.provide(WEIXIN_MANAGER_SERVICE, manager)
    },
  }
}
