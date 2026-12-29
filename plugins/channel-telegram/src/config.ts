import type { TelegramBotEntry } from './telegram/telegramManager.js'

export interface TelegramPluginRuntimeConfig {
  readonly bots: Record<string, TelegramBotEntry>
}

export const TELEGRAM_PLUGIN_CONFIG_DEFAULTS: TelegramPluginRuntimeConfig = {
  bots: {},
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Maps the legacy top-level `telegram.*` section (as persisted in
 * `admin_config.json` and surfaced by the Web Hub) onto the plugin's SDK v2
 * configuration. `defaults` seeds values the section omits.
 */
export function telegramConfigFromSection(
  section: unknown,
  defaults: Partial<TelegramPluginRuntimeConfig> = {},
): TelegramPluginRuntimeConfig {
  const rec = asRecord(section)
  const seeded = { ...TELEGRAM_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  if ('bots' in rec && rec['bots'] !== undefined) {
    return { bots: rec['bots'] as Record<string, TelegramBotEntry> }
  }
  return { bots: seeded.bots }
}
