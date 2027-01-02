/**
 * Web-search provider configuration and legacy `web_search.*` section
 * bridging, owned by the `builtin:tool-web-search` plugin package.
 */

export interface WebSearchProviderConfig {
  strategy?: 'auto' | 'fixed'
  provider?: string
  providerOrder?: string[]
  disabledProviders?: string[]
  timeoutSeconds?: number
  ddgsBackend?: string
  bochaApiKey?: string
  zhipuApiKey?: string
  zhipuUseLlmKey?: boolean
  zhipuApiBase?: string
  zhipuSearchEngine?: string
  zhipuContentSize?: string
  zhipuPrimeApiKey?: string
  zhipuPrimeUseLlmKey?: boolean
  zhipuPrimeApiBase?: string
  zhipuPrimeContentSize?: string
  zhipuPrimeLocation?: string
  deepseekApiKey?: string
  deepseekUseLlmKey?: boolean
  deepseekApiBase?: string
  qianfanApiKey?: string
  qianfanApiBase?: string
  linkaiApiKey?: string
  linkaiApiBase?: string
  anysearchApiKey?: string
  anysearchAnonymous?: boolean
  anysearchZone?: string
  anysearchLanguage?: string
  serplyApiKey?: string
  tavilyApiKey?: string
  tavilySearchDepth?: string
  searxngBaseUrl?: string
  searxngLanguage?: string
  searxngCategories?: string
  keenableApiKey?: string
  keenableAnonymous?: boolean
  llmZhipuApiKey?: string
  llmDeepseekApiKey?: string
}

export const WEB_SEARCH_PLUGIN_SECRET_PATHS = [
  'bochaApiKey',
  'zhipuApiKey',
  'zhipuPrimeApiKey',
  'deepseekApiKey',
  'qianfanApiKey',
  'linkaiApiKey',
  'anysearchApiKey',
  'serplyApiKey',
  'tavilyApiKey',
  'keenableApiKey',
  'llmZhipuApiKey',
  'llmDeepseekApiKey',
] as const

export const WEB_SEARCH_PROVIDER_ORDER = [
  'bocha',
  'qianfan',
  'zhipu',
  'zhipu_prime',
  'deepseek',
  'linkai',
  'anysearch',
  'serply',
  'tavily',
  'searxng',
  'keenable',
  'ddgs',
] as const

function parseStringList(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean)
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

/**
 * Parse a JSON array or comma-separated list of known `search_web` provider names.
 * When `completeOrder` is true, appends any missing providers from `WEB_SEARCH_PROVIDER_ORDER`.
 */
export function parseSearchProviders(
  raw: string | string[] | undefined,
  options: { completeOrder?: boolean } = {},
): string[] {
  const items = Array.isArray(raw) ? raw.map((x) => String(x)) : parseStringList(raw)
  const allowed = new Set<string>(WEB_SEARCH_PROVIDER_ORDER)
  const seen = new Set<string>()
  const names: string[] = []
  for (const item of items) {
    const name = item.trim().toLowerCase()
    if (!name || seen.has(name) || !allowed.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  if (!options.completeOrder) return names
  if (names.length === 0) return [...WEB_SEARCH_PROVIDER_ORDER]
  for (const name of WEB_SEARCH_PROVIDER_ORDER) {
    if (!seen.has(name)) names.push(name)
  }
  return names
}

/**
 * Maps the legacy top-level `web_search.*` admin-config section (plus shared
 * `llm` search keys) onto the plugin's SDK v2 configuration.
 */
export function webSearchConfigFromSection(
  section: unknown,
  llmSection?: unknown,
): WebSearchProviderConfig {
  const s = isRecord(section) ? section : {}
  const llm = isRecord(llmSection) ? llmSection : {}
  const str = (key: string) => (typeof s[key] === 'string' ? s[key].trim() : '')
  const bool = (key: string) => s[key] === true
  // Preserve explicit invalid values so the plugin's configSchema rejects them
  // with 422 instead of silently coercing and persisting bad config.
  const strategy =
    s['strategy'] === undefined ? 'auto' : (s['strategy'] as WebSearchProviderConfig['strategy'])
  const timeoutSeconds = s['timeout_seconds'] === undefined ? 30 : (s['timeout_seconds'] as number)
  const providerOrder =
    s['provider_order'] === undefined
      ? undefined
      : Array.isArray(s['provider_order'])
        ? s['provider_order'].map((v) => String(v))
        : (s['provider_order'] as unknown as string[])
  const disabledProviders =
    s['disabled_providers'] === undefined
      ? undefined
      : Array.isArray(s['disabled_providers'])
        ? s['disabled_providers'].map((v) => String(v))
        : (s['disabled_providers'] as unknown as string[])
  return {
    strategy,
    provider: str('provider'),
    providerOrder,
    disabledProviders,
    timeoutSeconds,
    ddgsBackend: str('ddgs_backend') || 'auto',
    bochaApiKey: str('bocha_api_key'),
    zhipuApiKey: str('zhipu_api_key'),
    zhipuUseLlmKey: bool('zhipu_use_llm_key'),
    zhipuApiBase: str('zhipu_api_base'),
    zhipuSearchEngine: str('zhipu_search_engine'),
    zhipuContentSize: str('zhipu_content_size'),
    zhipuPrimeApiKey: str('zhipu_prime_api_key'),
    zhipuPrimeUseLlmKey: bool('zhipu_prime_use_llm_key'),
    zhipuPrimeApiBase: str('zhipu_prime_api_base'),
    zhipuPrimeContentSize: str('zhipu_prime_content_size'),
    zhipuPrimeLocation: str('zhipu_prime_location'),
    deepseekApiKey: str('deepseek_api_key'),
    deepseekUseLlmKey: bool('deepseek_use_llm_key'),
    deepseekApiBase: str('deepseek_api_base'),
    qianfanApiKey: str('qianfan_api_key'),
    qianfanApiBase: str('qianfan_api_base'),
    linkaiApiKey: str('linkai_api_key'),
    linkaiApiBase: str('linkai_api_base'),
    anysearchApiKey: str('anysearch_api_key'),
    anysearchAnonymous: bool('anysearch_anonymous'),
    anysearchZone: str('anysearch_zone'),
    anysearchLanguage: str('anysearch_language'),
    serplyApiKey: str('serply_api_key'),
    tavilyApiKey: str('tavily_api_key'),
    tavilySearchDepth: str('tavily_search_depth') || 'basic',
    searxngBaseUrl: str('searxng_url'),
    searxngLanguage: str('searxng_language'),
    searxngCategories: str('searxng_categories') || 'general',
    keenableApiKey: str('keenable_api_key'),
    keenableAnonymous: bool('keenable_anonymous'),
    llmZhipuApiKey: typeof llm['zhipu_api_key'] === 'string' ? llm['zhipu_api_key'].trim() : '',
    llmDeepseekApiKey:
      typeof llm['deepseek_api_key'] === 'string' ? llm['deepseek_api_key'].trim() : '',
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The legacy `web_search` section folded from `WEB_SEARCH__*` env variables. */
export function webSearchInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const rawSearchOrder = env['WEB_SEARCH__PROVIDER_ORDER']
  const providerOrder =
    rawSearchOrder !== undefined
      ? parseSearchProviders(rawSearchOrder, { completeOrder: true })
      : [...WEB_SEARCH_PROVIDER_ORDER]
  return {
    strategy: env['WEB_SEARCH__STRATEGY']?.trim() || 'auto',
    provider: env['WEB_SEARCH__PROVIDER']?.trim() || 'ddgs',
    provider_order: providerOrder,
    disabled_providers: parseSearchProviders(env['WEB_SEARCH__DISABLED_PROVIDERS']),
    timeout_seconds: Number(env['WEB_SEARCH__TIMEOUT_SECONDS'] || '30') || 30,
    ddgs_backend: env['WEB_SEARCH__DDGS_BACKEND']?.trim() || 'auto',
    bocha_api_key: env['WEB_SEARCH__BOCHA_API_KEY']?.trim() || '',
    zhipu_api_key: env['WEB_SEARCH__ZHIPU_API_KEY']?.trim() || '',
    zhipu_use_llm_key: parseBoolEnv(env['WEB_SEARCH__ZHIPU_USE_LLM_KEY'], false),
    zhipu_api_base:
      env['WEB_SEARCH__ZHIPU_API_BASE']?.trim() || 'https://open.bigmodel.cn/api/paas/v4',
    zhipu_search_engine: env['WEB_SEARCH__ZHIPU_SEARCH_ENGINE']?.trim() || 'search_pro',
    zhipu_content_size: env['WEB_SEARCH__ZHIPU_CONTENT_SIZE']?.trim() || '',
    zhipu_prime_api_key: env['WEB_SEARCH__ZHIPU_PRIME_API_KEY']?.trim() || '',
    zhipu_prime_use_llm_key: parseBoolEnv(env['WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY'], false),
    zhipu_prime_api_base:
      env['WEB_SEARCH__ZHIPU_PRIME_API_BASE']?.trim() ||
      'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp',
    zhipu_prime_content_size: env['WEB_SEARCH__ZHIPU_PRIME_CONTENT_SIZE']?.trim() || '',
    zhipu_prime_location: env['WEB_SEARCH__ZHIPU_PRIME_LOCATION']?.trim() || '',
    deepseek_api_key: env['WEB_SEARCH__DEEPSEEK_API_KEY']?.trim() || '',
    deepseek_use_llm_key: parseBoolEnv(env['WEB_SEARCH__DEEPSEEK_USE_LLM_KEY'], false),
    deepseek_api_base: env['WEB_SEARCH__DEEPSEEK_API_BASE']?.trim() || 'https://api.deepseek.com',
    qianfan_api_key: env['WEB_SEARCH__QIANFAN_API_KEY']?.trim() || '',
    qianfan_api_base:
      env['WEB_SEARCH__QIANFAN_API_BASE']?.trim() || 'https://qianfan.baidubce.com/v2',
    linkai_api_key: env['WEB_SEARCH__LINKAI_API_KEY']?.trim() || '',
    linkai_api_base: env['WEB_SEARCH__LINKAI_API_BASE']?.trim() || 'https://api.link-ai.tech',
    anysearch_api_key: env['WEB_SEARCH__ANYSEARCH_API_KEY']?.trim() || '',
    anysearch_anonymous: parseBoolEnv(env['WEB_SEARCH__ANYSEARCH_ANONYMOUS'], false),
    anysearch_zone: env['WEB_SEARCH__ANYSEARCH_ZONE']?.trim() || '',
    anysearch_language: env['WEB_SEARCH__ANYSEARCH_LANGUAGE']?.trim() || '',
    serply_api_key: env['WEB_SEARCH__SERPLY_API_KEY']?.trim() || '',
    tavily_api_key: env['WEB_SEARCH__TAVILY_API_KEY']?.trim() || '',
    tavily_search_depth: env['WEB_SEARCH__TAVILY_SEARCH_DEPTH']?.trim() || 'basic',
    searxng_url:
      env['WEB_SEARCH__SEARXNG_URL']?.trim() || env['WEB_SEARCH__SEARXNG_BASE_URL']?.trim() || '',
    searxng_language: env['WEB_SEARCH__SEARXNG_LANGUAGE']?.trim() || '',
    searxng_categories: env['WEB_SEARCH__SEARXNG_CATEGORIES']?.trim() || 'general',
    keenable_api_key: env['WEB_SEARCH__KEENABLE_API_KEY']?.trim() || '',
    keenable_anonymous: parseBoolEnv(env['WEB_SEARCH__KEENABLE_ANONYMOUS'], false),
  }
}
