import { createRequire } from 'node:module'
import {
  type ChannelAdapter,
  type ChannelDescriptor,
  CHANNEL_SERVICE,
} from '@coworker/channel-contracts'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import { resolvePluginWebBundle, WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { WECOM_PLUGIN_CONFIG_DEFAULTS, type WeComPluginRuntimeConfig } from './config.js'
import { WECOM_I18N_NAMESPACE, WECOM_RUNTIME_LOCALES, trWeCom } from './i18n.js'
import { WeComChannelManager, type WeComBotEntry } from './wecom/wecomManager.js'
import { createWebSocketAdapter } from './wsAdapter.js'

export { WECOM_PLUGIN_CONFIG_DEFAULTS, wecomConfigFromSection } from './config.js'
export type { WeComPluginRuntimeConfig } from './config.js'

export const WECOM_PLUGIN_ID = 'builtin:channel-wecom'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function wecomPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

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
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

export const wecomDescriptor: ChannelDescriptor = {
  id: 'wecom',
  displayName: { 'zh-CN': '企业微信', en: 'WeCom' },
  prefixes: ['wecom:'],
  requiresKnownParticipant: true,
  defaultHandoffTransparency: true,
}

/**
 * WeCom (企业微信) channel plugin. Registration into the channel registry is
 * caller-bound: stopping this plugin revokes the adapter and closes the
 * supervisor sockets.
 */
export function createWeComChannelPlugin(
  options: WeComPluginOptions = {},
): CoworkerPlugin<WeComPluginRuntimeConfig> {
  return {
    manifest: {
      id: WECOM_PLUGIN_ID,
      version: options.version ?? wecomPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'WeCom Channel',
      description: 'WeCom smart-bot WebSocket channel adapter with multi-bot hot reload',
      category: 'channels',
      localizedDisplayName: { 'zh-CN': '企业微信频道', en: 'WeCom Channel' },
      localizedDescription: {
        'zh-CN':
          '托管企业微信智能机器人 WebSocket 长连接频道适配器，支持多 Bot 管理、断线重连与热重载。',
        en: 'WeCom smart-bot WebSocket channel adapter with multi-bot management, reconnects, and hot reload.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-wecom/README.md',
      requires: [CHANNEL_SERVICE.id],
      optionalRequires: [I18N_SERVICE.id],
      secretConfigPaths: ['bots.*.secret'],
      atomicConfigPaths: ['bots'],
      defaultEnabled: true,
    },
    configSchema: wecomConfigSchema,
    async apply(ctx) {
      ctx.i18n?.register(WECOM_I18N_NAMESPACE, WECOM_RUNTIME_LOCALES)
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const live = ctx.config.get()
      const manager: ChannelAdapter & {
        reconfigure(bots: Record<string, WeComBotEntry>): Promise<void>
        drainUploads(): Promise<void>
      } = new WeComChannelManager({
        bots: live.bots,
        createWebSocket: (url) => createWebSocketAdapter(url),
      })

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter is revoked with this context.
      await channels.register(wecomDescriptor, manager, {
        // The [CHANNELS] instruction rides the unified prompt rail now.
        promptInstructions: () => trWeCom('prompt.channel.wecom'),
      })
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
          locales: UI_LOCALES,
        },
        { key: 'channel' },
      )
    },
  }
}
