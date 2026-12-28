export interface OpenAiCompatPluginRuntimeConfig {
  readonly timeoutSeconds: number
  readonly toolResultFoldChars: number
}

export const OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS: OpenAiCompatPluginRuntimeConfig = {
  timeoutSeconds: 180,
  toolResultFoldChars: 2000,
}

function pickInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.floor(value), min), max)
}

/**
 * Maps the legacy top-level `api.compat_timeout_seconds` /
 * `api.compat_tool_result_fold_chars` keys onto the plugin's SDK v2
 * configuration, clamped like the `API__COMPAT_*` environment parsing.
 */
export function openaiCompatConfigFromApiSection(
  section: unknown,
  defaults: Partial<OpenAiCompatPluginRuntimeConfig> = {},
): OpenAiCompatPluginRuntimeConfig {
  const seeded = { ...OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  const rec =
    typeof section === 'object' && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : {}
  return {
    timeoutSeconds: pickInt(rec['compat_timeout_seconds'], seeded.timeoutSeconds, 1, 3600),
    toolResultFoldChars: pickInt(
      rec['compat_tool_result_fold_chars'],
      seeded.toolResultFoldChars,
      1,
      1_000_000,
    ),
  }
}
