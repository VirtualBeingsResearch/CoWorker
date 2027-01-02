import {
  WEB_SEARCH_PLUGIN_SECRET_PATHS,
  webSearchConfigFromSection,
  webSearchInheritedSection,
} from './config.js'

const WEB_SEARCH_LEGACY_SECRET_PATHS = [
  'web_search.bocha_api_key',
  'web_search.zhipu_api_key',
  'web_search.zhipu_prime_api_key',
  'web_search.deepseek_api_key',
  'web_search.qianfan_api_key',
  'web_search.linkai_api_key',
  'web_search.anysearch_api_key',
  'web_search.serply_api_key',
  'web_search.tavily_api_key',
  'web_search.keenable_api_key',
] as const

/**
 * Assembly-injected legacy section bridge for the web-search tool plugin.
 * Owns the `web_search.*` env fold, secret paths, hot-reload flag, and the
 * shared `llm.zhipu_api_key` / `llm.deepseek_api_key` linked triggers.
 */
export function createWebSearchLegacyBridge() {
  return {
    pluginId: 'builtin:tool-web-search',
    triggers: ['web_search', 'llm.zhipu_api_key', 'llm.deepseek_api_key'] as const,
    label: 'web_search',
    hotReloadPaths: ['web_search'] as const,
    map: (desired: Record<string, unknown>) => ({
      ...webSearchConfigFromSection(desired['web_search'], desired['llm']),
    }),
    buildInheritedSection: (env: NodeJS.ProcessEnv) => ({
      web_search: webSearchInheritedSection(env),
    }),
    secretRelPaths: WEB_SEARCH_LEGACY_SECRET_PATHS,
    pluginSecretRelPaths: WEB_SEARCH_PLUGIN_SECRET_PATHS,
    managedSections: ['web_search'] as const,
  }
}
