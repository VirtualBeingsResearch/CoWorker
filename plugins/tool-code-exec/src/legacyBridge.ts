function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Legacy scalar bridge for `agent.code_hard_timeout`. Existing PATCH payloads
 * still land on the old top-level key and are forwarded to the plugin's SDK v2
 * configuration; the old key remains restart-required for compatibility.
 */
export function createLegacyBridge() {
  return {
    pluginId: 'builtin:tool-code-exec',
    triggers: ['agent.code_hard_timeout'] as const,
    hotReloadPaths: [] as const,
    map: (desired: Record<string, unknown>) => {
      const agent = isRecord(desired['agent']) ? desired['agent'] : {}
      const raw = agent['code_hard_timeout']
      return { codeHardTimeout: raw === undefined ? 300 : raw }
    },
  }
}
