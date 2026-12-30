import { CHANNEL_SERVICE } from '@coworker/channels'
import { coworkerVersion } from '@coworker/core'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import { resolvePluginWebBundle, WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { WECOM_PLUGIN_CONFIG_DEFAULTS, type WeComPluginRuntimeConfig } from './config.js'
import { WeComChannelManager, type WeComBotEntry } from './wecom/wecomManager.js'
import { createWebSocketAdapter } from './wsAdapter.js'

export { WECOM_PLUGIN_CONFIG_DEFAULTS, wecomConfigFromSection } from './config.js'
export type { WeComPluginRuntimeConfig } from './config.js'

export const WECOM_PLUGIN_ID = 'builtin:channel-wecom'

const wecomConfigSchema: PluginConfigSchema<WeComPluginRuntimeConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...WECOM_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'wecom plugin configuration must be an object' }
    }
    const bots = (raw as Record<string, unknown>)['bots'] ?? WECOM_PLUGIN_CONFIG_DEFAULTS.bots
    if (typeof bots !== 'object' || bots === null || Array.isArray(bots)) {
      return { ok: false, reason: 'bots must be an object keyed by bot instance id' }
    }
    return { ok: true, value: { bots: bots as Record<string, WeComBotEntry> } }
  },
}

export interface WeComPluginOptions {
  readonly dataDir: string
  /** Directory for channel state files; `<dataDir>/memory` unless set. */
  readonly stateDir: string
  readonly workspaceRoot: string
  /** Overrides the manifest version; defaults to the workspace version. */
  readonly version?: string
}

/**
 * WeCom (企业微信) channel plugin. Registration into the channel registry is
 * caller-bound: stopping this plugin revokes the adapter and closes the
 * supervisor sockets.
 */
export function createWeComChannelPlugin(
  options: WeComPluginOptions,
): CoworkerPlugin<WeComPluginRuntimeConfig> {
  return {
    manifest: {
      id: WECOM_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'WeCom Channel',
      description: 'WeCom smart-bot WebSocket channel adapter with multi-bot hot reload',
      requires: [CHANNEL_SERVICE.id],
      secretConfigPaths: ['bots.*.secret'],
      defaultEnabled: true,
    },
    configSchema: wecomConfigSchema,
    async apply(ctx) {
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const live = ctx.config.get()
      const manager = new WeComChannelManager({
        dataDir: options.dataDir,
        stateDir: options.stateDir,
        workspaceRoot: options.workspaceRoot,
        bots: live.bots,
        createWebSocket: (url) => createWebSocketAdapter(url),
      })

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter is revoked with this context.
      await channels.register(manager)
      // The host awaits update handlers, so a PATCH only reports the config as
      // applied once the supervisor sockets actually reloaded (and reports
      // reconfigure failures as apply_failed instead of swallowing them).
      ctx.config.onUpdate(async (next) => {
        await manager.reconfigure(next.bots)
      })
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/channel-wecom/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'channel',
          surface: 'admin',
          clientBundle,
          channelMeta: {
            channelId: 'wecom',
            labelKey: 'channel.label',
            iconName: 'Building2',
          },
          locales: {
            'zh-CN': { 'channel.label': '企业微信' },
            en: { 'channel.label': 'WeCom' },
          },
        },
        { key: 'channel' },
      )
    },
  }
}
