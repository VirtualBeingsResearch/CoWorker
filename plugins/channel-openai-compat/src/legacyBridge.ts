import { openaiCompatConfigFromApiSection } from './config.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Legacy `api.compat_*` section bridge for the OpenAI-compatible endpoint
 * plugin. The compatibility scalars stay in the legacy `api` section until the
 * scalar migration, while mapping/ownership lives with the plugin package.
 */
export function createOpenAiCompatLegacyBridge() {
  return {
    pluginId: 'builtin:channel-openai-compat',
    triggers: ['api.compat_timeout_seconds', 'api.compat_tool_result_fold_chars'] as const,
    hotReloadPaths: ['api.compat_timeout_seconds', 'api.compat_tool_result_fold_chars'] as const,
    map: (desired: Record<string, unknown>) => ({
      ...openaiCompatConfigFromApiSection(asRecord(desired['api'])),
    }),
    managedSections: ['api'] as const,
  }
}
