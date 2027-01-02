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

function parseOptionalJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return asRecord(parsed)
  } catch {
    return {}
  }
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

/** The legacy `telegram` bots section folded from `TELEGRAM__*` env variables. */
export function telegramInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const telegramBots: Record<string, unknown> = {
    ...parseOptionalJsonObject(env['TELEGRAM__BOTS']),
  }
  if (env['TELEGRAM__BOT_TOKEN']?.trim() && !telegramBots['default']) {
    telegramBots['default'] = {
      enabled: true,
      display_name: 'Telegram Bot (default)',
      bot_token: env['TELEGRAM__BOT_TOKEN'].trim(),
      api_base_url: 'https://api.telegram.org',
      local_mode: false,
      max_download_mb: 20,
      max_upload_mb: 50,
      upload_timeout_seconds: 60,
      poll_timeout_seconds: 30,
    }
  }
  return { bots: telegramBots }
}
