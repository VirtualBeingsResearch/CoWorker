import { createRequire } from 'node:module'
import {
  type ChannelDescriptor,
  CHANNEL_SERVICE,
  type ChannelAdapter,
} from '@coworker/channel-contracts'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import { resolvePluginWebBundle, WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { TELEGRAM_PLUGIN_CONFIG_DEFAULTS, type TelegramPluginRuntimeConfig } from './config.js'
import { TELEGRAM_I18N_NAMESPACE, TELEGRAM_RUNTIME_LOCALES, trTelegram } from './i18n.js'
import { TelegramChannelManager, type TelegramBotEntry } from './telegram/telegramManager.js'

export { TELEGRAM_PLUGIN_CONFIG_DEFAULTS, telegramConfigFromSection } from './config.js'
export type { TelegramPluginRuntimeConfig } from './config.js'

export const TELEGRAM_PLUGIN_ID = 'builtin:channel-telegram'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function telegramPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const telegramConfigSchema: PluginConfigSchema<TelegramPluginRuntimeConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...TELEGRAM_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'telegram plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const bots = rec['bots'] ?? TELEGRAM_PLUGIN_CONFIG_DEFAULTS.bots
    if (typeof bots !== 'object' || bots === null || Array.isArray(bots)) {
      return { ok: false, reason: 'bots must be an object keyed by bot instance id' }
    }
    return { ok: true, value: { bots: bots as Record<string, TelegramBotEntry> } }
  },
}

export interface TelegramPluginOptions {
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

export const telegramDescriptor: ChannelDescriptor = {
  id: 'telegram',
  displayName: { 'zh-CN': 'Telegram', en: 'Telegram' },
  prefixes: ['tg:', 'telegram:'],
  requiresKnownParticipant: true,
  defaultHandoffTransparency: true,
}

/**
 * Telegram channel plugin. Registration into the channel registry is
 * caller-bound: stopping this plugin revokes the adapter and stops its bots.
 */
export function createTelegramChannelPlugin(
  options: TelegramPluginOptions = {},
): CoworkerPlugin<TelegramPluginRuntimeConfig> {
  return {
    manifest: {
      id: TELEGRAM_PLUGIN_ID,
      version: options.version ?? telegramPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Telegram Channel',
      description: 'Telegram bot long-poll channel adapter with multi-bot hot reload',
      category: 'channels',
      localizedDisplayName: { 'zh-CN': 'Telegram 频道', en: 'Telegram Channel' },
      localizedDescription: {
        'zh-CN':
          '托管基于 grammy 的 Telegram 长轮询频道适配器，支持多 Bot 实例并行运行、热重载与管理面板。',
        en: 'Telegram channel adapter with multi-bot long polling, hot reload, and a management panel.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-telegram/README.md',
      requires: [CHANNEL_SERVICE.id],
      optionalRequires: [I18N_SERVICE.id],
      secretConfigPaths: ['bots.*.bot_token'],
      atomicConfigPaths: ['bots'],
      defaultEnabled: true,
    },
    configSchema: telegramConfigSchema,
    async apply(ctx) {
      ctx.i18n?.register(TELEGRAM_I18N_NAMESPACE, TELEGRAM_RUNTIME_LOCALES)
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const live = ctx.config.get()
      const manager: ChannelAdapter & {
        reconfigure(bots: Record<string, TelegramBotEntry>): Promise<void>
      } = new TelegramChannelManager({ bots: live.bots })

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter is revoked (and its bots stopped) with this context.
      await channels.register(telegramDescriptor, manager, {
        // The [CHANNELS] instruction rides the unified prompt rail now.
        promptInstructions: () => trTelegram('prompt.channel.telegram'),
      })
      // The host awaits update handlers, so a PATCH only reports the config as
      // applied once the bots actually reloaded (and reports reconfigure
      // failures as apply_failed instead of swallowing them).
      ctx.config.onUpdate(async (next) => {
        await manager.reconfigure(next.bots)
      })
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/channel-telegram/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'channel',
          surface: 'admin',
          clientBundle,
          channelMeta: {
            channelId: 'telegram',
            labelKey: 'channel.label',
            iconName: 'Send',
          },
          locales: UI_LOCALES,
        },
        { key: 'channel' },
      )
    },
  }
}
