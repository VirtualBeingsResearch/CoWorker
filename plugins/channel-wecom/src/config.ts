import { foldLegacyWeComConfig } from '@coworker/core'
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
