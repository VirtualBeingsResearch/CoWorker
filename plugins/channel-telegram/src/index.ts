export {
  TELEGRAM_PLUGIN_CONFIG_DEFAULTS,
  telegramConfigFromSection,
  telegramInheritedSection,
  type TelegramPluginRuntimeConfig,
} from './config.js'
export { createTelegramLegacyBridge } from './legacyBridge.js'
export {
  TELEGRAM_PLUGIN_ID,
  createTelegramChannelPlugin,
  type TelegramPluginOptions,
} from './plugin.js'
export * from './telegram/telegram.js'
export * from './telegram/telegramAdapter.js'
export * from './telegram/telegramState.js'
export * from './telegram/telegramManager.js'
export { telegramDescriptor } from './plugin.js'
