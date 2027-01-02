import { trToolScript as tr } from './i18n.js'
import type { PluginConfigSchema } from '@coworker/plugin-sdk'

export const TOOL_SCRIPT_DEFAULT_CONFIG = {
  maxCalls: 200,
  maxConcurrency: 6,
  maxContentBlocks: 8,
  maxContentBytes: 8 * 1024 * 1024,
  defaultTimeoutSeconds: 60,
  maxTimeoutSeconds: 300,
  maxRefusedCalls: 100,
} as const

export type ToolScriptConfig = { -readonly [K in keyof typeof TOOL_SCRIPT_DEFAULT_CONFIG]: number }

export const TOOL_SCRIPT_CONFIG_LIMITS = {
  maxCalls: [0, Number.MAX_SAFE_INTEGER],
  maxConcurrency: [1, 256],
  maxContentBlocks: [0, 256],
  maxContentBytes: [0, 64 * 1024 * 1024],
  defaultTimeoutSeconds: [1, 86400],
  maxTimeoutSeconds: [1, 86400],
  maxRefusedCalls: [1, Number.MAX_SAFE_INTEGER],
} as const

export const toolScriptConfigSchema: PluginConfigSchema<ToolScriptConfig> = {
  validate(raw) {
    if (raw != null && (typeof raw !== 'object' || Array.isArray(raw)))
      return { ok: false, reason: tr('tool_result.tool_script.config_object') }
    const record = (raw ?? {}) as Record<string, unknown>
    const value: ToolScriptConfig = { ...TOOL_SCRIPT_DEFAULT_CONFIG }
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(TOOL_SCRIPT_DEFAULT_CONFIG, key))
        return { ok: false, reason: tr('tool_result.tool_script.config_unknown', { field: key }) }
    }
    for (const key of Object.keys(value) as Array<keyof ToolScriptConfig>) {
      const candidate = record[key] === undefined ? value[key] : record[key]
      const [min, max] = TOOL_SCRIPT_CONFIG_LIMITS[key]
      if (
        typeof candidate !== 'number' ||
        !Number.isSafeInteger(candidate) ||
        candidate < min ||
        candidate > max
      )
        return {
          ok: false,
          reason: tr('tool_result.tool_script.config_integer', { field: key, min, max }),
        }
      value[key] = candidate
    }
    if (value.defaultTimeoutSeconds > value.maxTimeoutSeconds)
      return { ok: false, reason: tr('tool_result.tool_script.config_timeout') }
    return { ok: true, value }
  },
}
