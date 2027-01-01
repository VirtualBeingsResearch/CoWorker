export {
  configuredProviders,
  createWebTools,
  executeWebSearch,
  extractReadableMarkdown,
  formatHits,
  providerChoices,
  type SearchHit,
  WebSearchError,
  type WebSearchOptions,
  type WebSearchProviderConfig,
  type WebToolsOptions,
} from './webTools.js'
export {
  createToolWebSearchPlugin,
  createWebSearchScopeFactory,
  type ToolWebSearchPluginOptions,
  TOOL_WEB_SEARCH_PLUGIN_ID,
} from './plugin.js'
export {
  WEB_SEARCH_PROVIDER_ORDER,
  parseSearchProviders,
  webSearchConfigFromSection,
  webSearchInheritedSection,
} from './config.js'
export { createWebSearchLegacyBridge } from './legacyBridge.js'
