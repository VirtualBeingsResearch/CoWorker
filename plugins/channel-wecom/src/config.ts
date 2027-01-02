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

function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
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
 * Fold legacy flat WeCom settings (`enabled`, `bot_id`, `secret`, `ws_url`) into
 * `bots.default` when `bots` is empty (matching Python `WeComConfig._fold_legacy_singleton`).
 */
export function foldLegacyWeComConfig(wecom: Record<string, unknown>): Record<string, unknown> {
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

/** The legacy `wecom` section as folded from `WECOM__*` environment variables. */
export function wecomInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  return foldLegacyWeComConfig({
    enabled: parseBoolEnv(env['WECOM__ENABLED'], false),
    bot_id: env['WECOM__BOT_ID']?.trim() || '',
    secret: env['WECOM__SECRET']?.trim() || '',
    ws_url: env['WECOM__WS_URL']?.trim() || '',
    bots: parseOptionalJsonObject(env['WECOM__BOTS']),
  })
}

// ---------------------------------------------------------------------------
// Legacy WeCom layer reconciler (moved out of core `runtime/overrides.ts`).
// ---------------------------------------------------------------------------

const LEGACY_WECOM_FLAT_FIELDS = ['enabled', 'bot_id', 'secret', 'ws_url'] as const

function mergeLegacyDefaultWecom(
  flat: Record<string, unknown>,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...flat }
  for (const [k, v] of Object.entries(entry)) {
    if (
      (LEGACY_WECOM_FLAT_FIELDS as readonly string[]).includes(k) &&
      (v === '' || v === null || v === undefined)
    ) {
      continue
    }
    merged[k] = v
  }
  return merged
}

/**
 * Reconciles legacy flat WeCom fields when explicit `wecom.bots` are managed:
 * the flat fields move into `bots.default` unless the override layer manages
 * that entry itself (matching Python's `merge_config_layers`).
 */
export function reconcileWecomLayers(
  mergedSection: Record<string, unknown>,
  overridesSection: Record<string, unknown>,
): Record<string, unknown> {
  const merged = mergedSection
  const mergedBots = merged['bots']
  const overrideBots = overridesSection['bots']
  if (!isJsonObject(mergedBots) || !isJsonObject(overrideBots)) {
    return merged
  }
  const flat: Record<string, unknown> = {}
  for (const key of LEGACY_WECOM_FLAT_FIELDS) {
    if (key in merged) {
      flat[key] = merged[key]
      delete merged[key]
    }
  }
  if (!('default' in overrideBots)) {
    delete mergedBots['default']
  } else if (Object.keys(flat).length > 0 && isJsonObject(mergedBots['default'])) {
    mergedBots['default'] = mergeLegacyDefaultWecom(flat, mergedBots['default'])
  }
  return merged
}
