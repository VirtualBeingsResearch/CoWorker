export interface OpenAiCompatPluginRuntimeConfig {
  readonly timeoutSeconds: number
  readonly toolResultFoldChars: number
}

export const OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS: OpenAiCompatPluginRuntimeConfig = {
  timeoutSeconds: 180,
  toolResultFoldChars: 2000,
}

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
    timeoutSeconds:
      rec['compat_timeout_seconds'] !== undefined
        ? (rec['compat_timeout_seconds'] as number)
        : seeded.timeoutSeconds,
    toolResultFoldChars:
      rec['compat_tool_result_fold_chars'] !== undefined
        ? (rec['compat_tool_result_fold_chars'] as number)
        : seeded.toolResultFoldChars,
  }
}
