export const TOOL_WEB_SEARCH_PLUGIN_ID = 'builtin:tool-web-search'

export interface SecretStatusEntry {
  readonly configured?: boolean
  readonly last4?: string
}

export interface SearchFieldChoice {
  readonly value: string
  readonly labelKey?: string
  readonly literalLabel?: string
}

export interface SearchFieldMeta {
  readonly key: string
  readonly labelKey: string
  readonly hintKey?: string
  readonly kind: 'secret' | 'select' | 'boolean' | 'number' | 'url' | 'text'
  readonly choices?: readonly SearchFieldChoice[]
  readonly min?: number
  readonly max?: number
  readonly step?: number
}

export interface SearchBackendMeta {
  readonly id: string
  readonly labelKey: string
  readonly summaryKey: string
  readonly fields: readonly string[]
  readonly keyless?: boolean
}

export const SEARCH_BACKENDS: readonly SearchBackendMeta[] = [
  {
    id: 'bocha',
    labelKey: 'backend.bocha.label',
    summaryKey: 'backend.bocha.summary',
    fields: ['bocha_api_key'],
  },
  {
    id: 'qianfan',
    labelKey: 'backend.qianfan.label',
    summaryKey: 'backend.qianfan.summary',
    fields: ['qianfan_api_key', 'qianfan_api_base'],
  },
  {
    id: 'zhipu',
    labelKey: 'backend.zhipu.label',
    summaryKey: 'backend.zhipu.summary',
    fields: [
      'zhipu_api_key',
      'zhipu_use_llm_key',
      'zhipu_api_base',
      'zhipu_search_engine',
      'zhipu_content_size',
    ],
  },
  {
    id: 'zhipu_prime',
    labelKey: 'backend.zhipu_prime.label',
    summaryKey: 'backend.zhipu_prime.summary',
    fields: [
      'zhipu_prime_api_key',
      'zhipu_prime_use_llm_key',
      'zhipu_prime_api_base',
      'zhipu_prime_content_size',
      'zhipu_prime_location',
    ],
  },
  {
    id: 'deepseek',
    labelKey: 'backend.deepseek.label',
    summaryKey: 'backend.deepseek.summary',
    fields: ['deepseek_api_key', 'deepseek_use_llm_key', 'deepseek_api_base'],
  },
  {
    id: 'linkai',
    labelKey: 'backend.linkai.label',
    summaryKey: 'backend.linkai.summary',
    fields: ['linkai_api_key', 'linkai_api_base'],
  },
  {
    id: 'anysearch',
    labelKey: 'backend.anysearch.label',
    summaryKey: 'backend.anysearch.summary',
    fields: ['anysearch_api_key', 'anysearch_anonymous', 'anysearch_zone', 'anysearch_language'],
  },
  {
    id: 'serply',
    labelKey: 'backend.serply.label',
    summaryKey: 'backend.serply.summary',
    fields: ['serply_api_key'],
  },
  {
    id: 'tavily',
    labelKey: 'backend.tavily.label',
    summaryKey: 'backend.tavily.summary',
    fields: ['tavily_api_key', 'tavily_search_depth'],
  },
  {
    id: 'searxng',
    labelKey: 'backend.searxng.label',
    summaryKey: 'backend.searxng.summary',
    fields: ['searxng_url', 'searxng_language', 'searxng_categories'],
  },
  {
    id: 'keenable',
    labelKey: 'backend.keenable.label',
    summaryKey: 'backend.keenable.summary',
    fields: ['keenable_api_key', 'keenable_anonymous'],
  },
  {
    id: 'ddgs',
    labelKey: 'backend.ddgs.label',
    summaryKey: 'backend.ddgs.summary',
    fields: ['ddgs_backend'],
    keyless: true,
  },
]

export const SEARCH_BACKEND_BY_ID = new Map(SEARCH_BACKENDS.map((item) => [item.id, item]))

export const SEARCH_FIELD_META: Readonly<Record<string, SearchFieldMeta>> = {
  strategy: {
    key: 'strategy',
    labelKey: 'field.strategy.label',
    hintKey: 'field.strategy.hint',
    kind: 'select',
    choices: [
      { value: 'auto', labelKey: 'option.strategy.auto' },
      { value: 'fixed', labelKey: 'option.strategy.fixed' },
    ],
  },
  provider: {
    key: 'provider',
    labelKey: 'field.provider.label',
    hintKey: 'field.provider.hint',
    kind: 'select',
  },
  timeout_seconds: {
    key: 'timeout_seconds',
    labelKey: 'field.timeout_seconds.label',
    hintKey: 'field.timeout_seconds.hint',
    kind: 'number',
    min: 1,
    max: 120,
    step: 1,
  },
  ddgs_backend: {
    key: 'ddgs_backend',
    labelKey: 'field.ddgs_backend.label',
    hintKey: 'field.ddgs_backend.hint',
    kind: 'select',
    choices: [
      'auto',
      'bing',
      'brave',
      'duckduckgo',
      'google',
      'grokipedia',
      'mojeek',
      'startpage',
      'yandex',
      'yahoo',
      'wikipedia',
    ].map((value) => ({ value, literalLabel: value })),
  },
  bocha_api_key: {
    key: 'bocha_api_key',
    labelKey: 'field.bocha_api_key.label',
    kind: 'secret',
  },
  zhipu_api_key: {
    key: 'zhipu_api_key',
    labelKey: 'field.zhipu_api_key.label',
    kind: 'secret',
  },
  zhipu_use_llm_key: {
    key: 'zhipu_use_llm_key',
    labelKey: 'field.zhipu_use_llm_key.label',
    hintKey: 'field.zhipu_use_llm_key.hint',
    kind: 'boolean',
  },
  zhipu_api_base: {
    key: 'zhipu_api_base',
    labelKey: 'field.zhipu_api_base.label',
    hintKey: 'field.zhipu_api_base.hint',
    kind: 'url',
  },
  zhipu_search_engine: {
    key: 'zhipu_search_engine',
    labelKey: 'field.zhipu_search_engine.label',
    kind: 'select',
    choices: ['search_pro', 'search_std', 'search_pro_sogou', 'search_pro_quark'].map((value) => ({
      value,
      literalLabel: value,
    })),
  },
  zhipu_content_size: {
    key: 'zhipu_content_size',
    labelKey: 'field.zhipu_content_size.label',
    hintKey: 'field.zhipu_content_size.hint',
    kind: 'select',
    choices: [
      { value: '', labelKey: 'option.default' },
      { value: 'medium', literalLabel: 'medium' },
      { value: 'high', literalLabel: 'high' },
    ],
  },
  zhipu_prime_api_key: {
    key: 'zhipu_prime_api_key',
    labelKey: 'field.zhipu_prime_api_key.label',
    hintKey: 'field.zhipu_prime_api_key.hint',
    kind: 'secret',
  },
  zhipu_prime_use_llm_key: {
    key: 'zhipu_prime_use_llm_key',
    labelKey: 'field.zhipu_prime_use_llm_key.label',
    hintKey: 'field.zhipu_prime_use_llm_key.hint',
    kind: 'boolean',
  },
  zhipu_prime_api_base: {
    key: 'zhipu_prime_api_base',
    labelKey: 'field.zhipu_prime_api_base.label',
    hintKey: 'field.zhipu_prime_api_base.hint',
    kind: 'url',
  },
  zhipu_prime_content_size: {
    key: 'zhipu_prime_content_size',
    labelKey: 'field.zhipu_prime_content_size.label',
    hintKey: 'field.zhipu_prime_content_size.hint',
    kind: 'select',
    choices: [
      { value: '', labelKey: 'option.default' },
      { value: 'medium', literalLabel: 'medium' },
      { value: 'high', literalLabel: 'high' },
    ],
  },
  zhipu_prime_location: {
    key: 'zhipu_prime_location',
    labelKey: 'field.zhipu_prime_location.label',
    hintKey: 'field.zhipu_prime_location.hint',
    kind: 'select',
    choices: [
      { value: '', labelKey: 'option.default' },
      { value: 'cn', literalLabel: 'cn' },
      { value: 'us', literalLabel: 'us' },
    ],
  },
  deepseek_api_key: {
    key: 'deepseek_api_key',
    labelKey: 'field.deepseek_api_key.label',
    kind: 'secret',
  },
  deepseek_use_llm_key: {
    key: 'deepseek_use_llm_key',
    labelKey: 'field.deepseek_use_llm_key.label',
    hintKey: 'field.deepseek_use_llm_key.hint',
    kind: 'boolean',
  },
  deepseek_api_base: {
    key: 'deepseek_api_base',
    labelKey: 'field.deepseek_api_base.label',
    hintKey: 'field.deepseek_api_base.hint',
    kind: 'url',
  },
  qianfan_api_key: {
    key: 'qianfan_api_key',
    labelKey: 'field.qianfan_api_key.label',
    kind: 'secret',
  },
  qianfan_api_base: {
    key: 'qianfan_api_base',
    labelKey: 'field.qianfan_api_base.label',
    hintKey: 'field.qianfan_api_base.hint',
    kind: 'url',
  },
  linkai_api_key: {
    key: 'linkai_api_key',
    labelKey: 'field.linkai_api_key.label',
    kind: 'secret',
  },
  linkai_api_base: {
    key: 'linkai_api_base',
    labelKey: 'field.linkai_api_base.label',
    hintKey: 'field.linkai_api_base.hint',
    kind: 'url',
  },
  anysearch_api_key: {
    key: 'anysearch_api_key',
    labelKey: 'field.anysearch_api_key.label',
    kind: 'secret',
  },
  anysearch_anonymous: {
    key: 'anysearch_anonymous',
    labelKey: 'field.anysearch_anonymous.label',
    hintKey: 'field.anysearch_anonymous.hint',
    kind: 'boolean',
  },
  anysearch_zone: {
    key: 'anysearch_zone',
    labelKey: 'field.anysearch_zone.label',
    kind: 'select',
    choices: [
      { value: '', labelKey: 'option.default' },
      { value: 'cn', literalLabel: 'cn' },
      { value: 'intl', literalLabel: 'intl' },
    ],
  },
  anysearch_language: {
    key: 'anysearch_language',
    labelKey: 'field.anysearch_language.label',
    kind: 'text',
  },
  serply_api_key: {
    key: 'serply_api_key',
    labelKey: 'field.serply_api_key.label',
    kind: 'secret',
  },
  tavily_api_key: {
    key: 'tavily_api_key',
    labelKey: 'field.tavily_api_key.label',
    kind: 'secret',
  },
  tavily_search_depth: {
    key: 'tavily_search_depth',
    labelKey: 'field.tavily_search_depth.label',
    kind: 'select',
    choices: [
      { value: 'basic', literalLabel: 'basic' },
      { value: 'advanced', literalLabel: 'advanced' },
    ],
  },
  searxng_url: {
    key: 'searxng_url',
    labelKey: 'field.searxng_url.label',
    hintKey: 'field.searxng_url.hint',
    kind: 'url',
  },
  searxng_language: {
    key: 'searxng_language',
    labelKey: 'field.searxng_language.label',
    kind: 'text',
  },
  searxng_categories: {
    key: 'searxng_categories',
    labelKey: 'field.searxng_categories.label',
    kind: 'text',
  },
  keenable_api_key: {
    key: 'keenable_api_key',
    labelKey: 'field.keenable_api_key.label',
    kind: 'secret',
  },
  keenable_anonymous: {
    key: 'keenable_anonymous',
    labelKey: 'field.keenable_anonymous.label',
    hintKey: 'field.keenable_anonymous.hint',
    kind: 'boolean',
  },
}

export const ALL_WEB_SEARCH_KEYS: readonly string[] = [
  'strategy',
  'provider',
  'provider_order',
  'disabled_providers',
  'timeout_seconds',
  'ddgs_backend',
  'bocha_api_key',
  'zhipu_api_key',
  'zhipu_use_llm_key',
  'zhipu_api_base',
  'zhipu_search_engine',
  'zhipu_content_size',
  'zhipu_prime_api_key',
  'zhipu_prime_use_llm_key',
  'zhipu_prime_api_base',
  'zhipu_prime_content_size',
  'zhipu_prime_location',
  'deepseek_api_key',
  'deepseek_use_llm_key',
  'deepseek_api_base',
  'qianfan_api_key',
  'qianfan_api_base',
  'linkai_api_key',
  'linkai_api_base',
  'anysearch_api_key',
  'anysearch_anonymous',
  'anysearch_zone',
  'anysearch_language',
  'serply_api_key',
  'tavily_api_key',
  'tavily_search_depth',
  'searxng_url',
  'searxng_language',
  'searxng_categories',
  'keenable_api_key',
  'keenable_anonymous',
]

export const WEB_SEARCH_SECRET_FIELDS: ReadonlySet<string> = new Set(
  Object.values(SEARCH_FIELD_META)
    .filter((meta) => meta.kind === 'secret')
    .map((meta) => meta.key),
)

export function searchBackendOrder(value: unknown): string[] {
  const known = SEARCH_BACKENDS.map((backend) => backend.id)
  const raw = Array.isArray(value) ? value.map(String) : []
  const ordered = raw.filter((name, index) => known.includes(name) && raw.indexOf(name) === index)
  return [...ordered, ...known.filter((name) => !ordered.includes(name))]
}

export function secretConfigured(
  secretInputs: Readonly<Record<string, string>>,
  secretStatus: Readonly<Record<string, SecretStatusEntry>>,
  key: string,
): boolean {
  const path = `web_search.${key}`
  return Boolean(secretInputs[path]) || secretStatus[path]?.configured === true
}

export function providerConfigured(
  providerId: string,
  value: Readonly<Record<string, unknown>>,
  secretInputs: Readonly<Record<string, string>>,
  secretStatus: Readonly<Record<string, SecretStatusEntry>>,
): boolean {
  switch (providerId) {
    case 'ddgs':
      return true
    case 'bocha':
      return secretConfigured(secretInputs, secretStatus, 'bocha_api_key')
    case 'qianfan':
      return secretConfigured(secretInputs, secretStatus, 'qianfan_api_key')
    case 'zhipu':
      return (
        secretConfigured(secretInputs, secretStatus, 'zhipu_api_key') ||
        (value.zhipu_use_llm_key === true && secretStatus['llm.zhipu_api_key']?.configured === true)
      )
    case 'zhipu_prime':
      return (
        secretConfigured(secretInputs, secretStatus, 'zhipu_prime_api_key') ||
        (value.zhipu_prime_use_llm_key === true &&
          secretStatus['llm.zhipu_api_key']?.configured === true)
      )
    case 'deepseek':
      return (
        secretConfigured(secretInputs, secretStatus, 'deepseek_api_key') ||
        (value.deepseek_use_llm_key === true &&
          secretStatus['llm.deepseek_api_key']?.configured === true)
      )
    case 'linkai':
      return secretConfigured(secretInputs, secretStatus, 'linkai_api_key')
    case 'anysearch':
      return (
        secretConfigured(secretInputs, secretStatus, 'anysearch_api_key') ||
        value.anysearch_anonymous === true
      )
    case 'serply':
      return secretConfigured(secretInputs, secretStatus, 'serply_api_key')
    case 'tavily':
      return secretConfigured(secretInputs, secretStatus, 'tavily_api_key')
    case 'searxng':
      return Boolean(String(value.searxng_url ?? '').trim())
    case 'keenable':
      return (
        secretConfigured(secretInputs, secretStatus, 'keenable_api_key') ||
        value.keenable_anonymous === true
      )
    default:
      return false
  }
}

export function normalizeSecretStatusMap(
  raw: Readonly<Record<string, unknown>>,
): Record<string, SecretStatusEntry> {
  const result: Record<string, SecretStatusEntry> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>
      result[key] = {
        configured: rec.configured === true,
        ...(typeof rec.last4 === 'string' ? { last4: rec.last4 } : {}),
      }
    }
  }
  return result
}
