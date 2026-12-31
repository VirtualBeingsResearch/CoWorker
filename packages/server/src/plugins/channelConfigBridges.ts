import type { ConfigLayerOptions, ConfigLayerReconciler, JsonObject } from '@coworker/core'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  openaiCompatConfigFromApiSection,
} from '@coworker/plugin-channel-openai-compat'
import { TELEGRAM_PLUGIN_ID, telegramConfigFromSection } from '@coworker/plugin-channel-telegram'
import { WECOM_PLUGIN_ID, wecomConfigFromSection } from '@coworker/plugin-channel-wecom'
import {
  WEIXIN_PLUGIN_ID,
  weixinConfigFromSection,
  type WeixinPluginRuntimeConfig,
} from '@coworker/plugin-channel-weixin'
import type { PluginSectionBridge } from '../adminConfigSnapshot.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isJsonObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

// ---------------------------------------------------------------------------
// Legacy WeCom layer reconciler (moved out of core `runtime/overrides.ts`).
// ---------------------------------------------------------------------------

const LEGACY_WECOM_FLAT_FIELDS = ['enabled', 'bot_id', 'secret', 'ws_url'] as const

function mergeLegacyDefaultWecom(flat: JsonObject, entry: JsonObject): JsonObject {
  const merged: JsonObject = { ...flat }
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
function reconcileWecomLayers(mergedSection: JsonObject, overridesSection: JsonObject): JsonObject {
  const merged = mergedSection
  const mergedBots = merged['bots']
  const overrideBots = overridesSection['bots']
  if (!isJsonObject(mergedBots) || !isJsonObject(overrideBots)) {
    return merged
  }
  const flat: JsonObject = {}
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

// ---------------------------------------------------------------------------
// `WEIXIN__*` environment parsing (moved out of core `runtime/config.ts`).
// ---------------------------------------------------------------------------

/** Parse the `WEIXIN__*` environment variables into the plugin runtime config. */
export function weixinEnvRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): WeixinPluginRuntimeConfig {
  return {
    enabled: parseBoolEnv(env['WEIXIN__ENABLED'], true),
    maxDownloadMb: parseIntEnv(env['WEIXIN__MAX_DOWNLOAD_MB'], 200, 1, 10000),
    maxUploadMb: parseIntEnv(env['WEIXIN__MAX_UPLOAD_MB'], 200, 1, 10000),
    uploadTimeoutSeconds: parseIntEnv(env['WEIXIN__UPLOAD_TIMEOUT_SECONDS'], 300, 1, 3600),
  }
}

// ---------------------------------------------------------------------------
// Legacy `.env` folds for the inherited admin configuration
// (moved out of `adminConfigSnapshot.buildInheritedConfig`).
// ---------------------------------------------------------------------------

function parseOptionalJsonObject(raw: string | undefined): JsonObject {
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
 * The legacy channel sections of the inherited (env-derived) configuration.
 * `adminConfigSnapshot.buildInheritedConfig` spreads this instead of keeping
 * per-channel knowledge of its own.
 */
export function legacyInheritedSections(env: NodeJS.ProcessEnv = process.env): {
  telegram: JsonObject
  wecom: JsonObject
  weixin: JsonObject
} {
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

  const flatWeCom = foldLegacyWeComConfig({
    enabled: parseBoolEnv(env['WECOM__ENABLED'], false),
    bot_id: env['WECOM__BOT_ID']?.trim() || '',
    secret: env['WECOM__SECRET']?.trim() || '',
    ws_url: env['WECOM__WS_URL']?.trim() || '',
    bots: parseOptionalJsonObject(env['WECOM__BOTS']),
  })

  const weixin = weixinEnvRuntimeConfig(env)
  return {
    telegram: { bots: telegramBots },
    wecom: flatWeCom,
    weixin: {
      enabled: weixin.enabled,
      max_download_mb: weixin.maxDownloadMb,
      max_upload_mb: weixin.maxUploadMb,
      upload_timeout_seconds: weixin.uploadTimeoutSeconds,
    },
  }
}

// ---------------------------------------------------------------------------
// The LegacyConfigBridge list.
// ---------------------------------------------------------------------------

/** Everything the assembly layer injects from the legacy channel bridges. */
export interface LegacyConfigBridgeSet {
  /** Section bridges applied on hot patches (legacy section -> plugin config). */
  bridges: PluginSectionBridge[]
  /** `mergeConfigLayers` options: core-fixed + legacy atomic paths and reconcilers. */
  layerOptions: ConfigLayerOptions
  /** Root-relative wildcard secret paths owned by the legacy sections. */
  secretPaths: string[]
  /** Top-level config groups the legacy bridges manage. */
  managedGroups: string[]
}

/**
 * Assembly glue: maps the legacy top-level admin-config sections onto the
 * channel/compat plugins' SDK v2 configurations so hot patches flow through
 * the generic plugin-config update path. This module is the only server file
 * besides the CLI entrypoint allowed to import concrete channel plugins; both
 * the production boot and the integration tests wire these bridges into
 * `createApp` so `PATCH /api/admin/config` hot-applies and reports per-plugin
 * results identically everywhere.
 */
export function createLegacyConfigBridgeSet(
  env: NodeJS.ProcessEnv = process.env,
): LegacyConfigBridgeSet {
  const bridges: PluginSectionBridge[] = [
    {
      pluginId: WEIXIN_PLUGIN_ID,
      triggers: ['weixin'],
      map: (desired: JsonObject) => ({
        ...weixinConfigFromSection(desired['weixin'], weixinEnvRuntimeConfig(env)),
      }),
      managedSections: ['weixin'],
    },
    {
      pluginId: TELEGRAM_PLUGIN_ID,
      triggers: ['telegram'],
      map: (desired: JsonObject) => ({ ...telegramConfigFromSection(desired['telegram']) }),
      atomicMapPaths: ['telegram.bots'],
      secretRelPaths: ['telegram.bots.*.bot_token'],
      managedSections: ['telegram'],
    },
    {
      pluginId: WECOM_PLUGIN_ID,
      triggers: ['wecom'],
      map: (desired: JsonObject) => ({ ...wecomConfigFromSection(desired['wecom']) }),
      atomicMapPaths: ['wecom.bots'],
      secretRelPaths: ['wecom.secret', 'wecom.bots.*.secret'],
      layerReconciler: { section: 'wecom', reconcile: reconcileWecomLayers },
      managedSections: ['wecom'],
    },
    {
      pluginId: OPENAI_COMPAT_PLUGIN_ID,
      triggers: ['api.compat_timeout_seconds', 'api.compat_tool_result_fold_chars'],
      map: (desired: JsonObject) => ({
        ...openaiCompatConfigFromApiSection(asRecord(desired['api'])),
      }),
      managedSections: ['api'],
    },
  ]
  const atomicMapPaths = new Set<string>()
  const secretPaths: string[] = []
  const managedGroups = new Set<string>()
  const reconcilers: ConfigLayerReconciler[] = []
  for (const bridge of bridges) {
    for (const p of bridge.atomicMapPaths ?? []) atomicMapPaths.add(p)
    for (const p of bridge.secretRelPaths ?? []) secretPaths.push(p)
    for (const s of bridge.managedSections ?? []) managedGroups.add(s)
    if (bridge.layerReconciler) reconcilers.push(bridge.layerReconciler)
  }
  return {
    bridges,
    layerOptions: { atomicMapPaths, reconcilers },
    secretPaths,
    managedGroups: [...managedGroups].sort(),
  }
}

/**
 * Back-compat entry point: only the section bridges. Existing callers (tests)
 * pass the runtime config, which the bridges no longer need.
 */
export function createPluginSectionBridges(_config?: unknown): PluginSectionBridge[] {
  return createLegacyConfigBridgeSet().bridges
}
