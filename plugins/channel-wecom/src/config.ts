import type { WeComBotEntry } from './wecom/wecomManager.js'

export interface WeComPluginRuntimeConfig {
  readonly bots: Record<string, WeComBotEntry>
}

export const WECOM_PLUGIN_CONFIG_DEFAULTS: WeComPluginRuntimeConfig = {
  bots: {},
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Fold legacy flat WeCom settings (`enabled`, `bot_id`, `secret`, `ws_url`) into
 * `bots.default` when `bots` is empty (matching Python `WeComConfig._fold_legacy_singleton`).
 */
function foldLegacyWeComConfig(wecom: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...wecom }
  const existingBots =
    out['bots'] && typeof out['bots'] === 'object' && !Array.isArray(out['bots'])
      ? ({ ...(out['bots'] as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  const enabled = Boolean(out['enabled'])
  const botId = String(out['bot_id'] ?? '').trim()
  const secret = String(out['secret'] ?? '').trim()
  const wsUrl = String(out['ws_url'] ?? '').trim()

  if (Object.keys(existingBots).length === 0 && (enabled || botId || secret || wsUrl)) {
    existingBots['default'] = {
      enabled,
      bot_id: botId,
      secret,
      ws_url: wsUrl,
      upload_timeout_seconds: 60,
    }
  }
  out['bots'] = existingBots
  return out
}

/**
 * Maps the legacy top-level `wecom.*` section (flat single-bot keys folded
 * into `bots.default`, as persisted in `admin_config.json`) onto the plugin's
 * SDK v2 configuration.
 */
export function wecomConfigFromSection(
  section: unknown,
  defaults: Partial<WeComPluginRuntimeConfig> = {},
): WeComPluginRuntimeConfig {
  const raw = asRecord(section)
  const seeded = { ...WECOM_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  if (
    'bots' in raw &&
    raw['bots'] !== undefined &&
    (typeof raw['bots'] !== 'object' || raw['bots'] === null || Array.isArray(raw['bots']))
  ) {
    return { bots: raw['bots'] as Record<string, WeComBotEntry> }
  }
  const folded = foldLegacyWeComConfig(raw)
  if ('bots' in folded && folded['bots'] !== undefined) {
    return { bots: folded['bots'] as Record<string, WeComBotEntry> }
  }
  return { bots: seeded.bots }
}
