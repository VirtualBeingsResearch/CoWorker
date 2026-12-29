import type { JsonObject, RuntimeConfig } from '@coworker/core'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  openaiCompatConfigFromApiSection,
} from '@coworker/plugin-channel-openai-compat'
import { TELEGRAM_PLUGIN_ID, telegramConfigFromSection } from '@coworker/plugin-channel-telegram'
import { WECOM_PLUGIN_ID, wecomConfigFromSection } from '@coworker/plugin-channel-wecom'
import { WEIXIN_PLUGIN_ID, weixinConfigFromSection } from '@coworker/plugin-channel-weixin'
import type { PluginSectionBridge } from '../adminConfigSnapshot.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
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
export function createPluginSectionBridges(config: RuntimeConfig): PluginSectionBridge[] {
  return [
    {
      pluginId: WEIXIN_PLUGIN_ID,
      triggers: ['weixin'],
      map: (desired: JsonObject) => ({
        ...weixinConfigFromSection(desired['weixin'], config.weixin),
      }),
    },
    {
      pluginId: TELEGRAM_PLUGIN_ID,
      triggers: ['telegram'],
      map: (desired: JsonObject) => ({ ...telegramConfigFromSection(desired['telegram']) }),
    },
    {
      pluginId: WECOM_PLUGIN_ID,
      triggers: ['wecom'],
      map: (desired: JsonObject) => ({ ...wecomConfigFromSection(desired['wecom']) }),
    },
    {
      pluginId: OPENAI_COMPAT_PLUGIN_ID,
      triggers: ['api.compat_timeout_seconds', 'api.compat_tool_result_fold_chars'],
      map: (desired: JsonObject) => ({
        ...openaiCompatConfigFromApiSection(asRecord(desired['api'])),
      }),
    },
  ]
}
