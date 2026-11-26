import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  DeploymentProfileSchema,
  EmbedderKindSchema,
  MemoryStoreKindSchema,
  SupportedLocaleSchema,
  type DeploymentProfile,
  type EmbedderKind,
  type MemoryStoreKind,
  type SupportedLocale,
} from '@coworker/contracts'

export interface ExternalProviderSpec {
  name: string
  type: string
  apiKey: string
  baseUrl: string
  defaultModel: string
}

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  minimax: 'https://api.minimax.chat/v1',
}

export const DEFAULT_PROVIDER_MODELS: Record<string, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-6',
  deepseek: 'deepseek-chat',
  'opencode-go': 'deepseek-v4.1-flash',
  zhipu: 'glm-4-plus',
  qwen: 'qwen-plus',
  minimax: 'MiniMax-M1',
}

export interface RuntimeConfig {
  profile: DeploymentProfile
  locale: SupportedLocale
  dataDir: string
  api: {
    host: string
    port: number
    publicUrl: string
    corsOrigins: string[]
    communicationToken: string
    communicationTokenExplicit: boolean
    extraCommunicationTokens: Record<string, string>
  }
  llm: {
    defaultProvider: string
    defaultModel: string
    thinkingEffort: string
    apiKey: string
    baseUrl: string
    providersFile: string
    runtimeConfigFile: string
  }
  memory: {
    store: MemoryStoreKind
    sqlitePath: string
    chromaUrl: string
    chromaDataPath: string
    embedder: EmbedderKind
    embedBaseUrl: string
    embedApiKey: string
    embedModel: string
    shortTermMaxTokens: number
    autoRecallEnabled: boolean
  }
  agent: {
    idleSleepSeconds: number
    messageTimePrefix: boolean
  }
}

function parseJsonRecord(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {}
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object for token map')
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim()
  }
  return out
}

export function parseCorsOrigins(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => String(item).trim())
          .filter((s) => s.length > 0 && s !== '*')
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '*')
}

function normalizeLocaleValue(raw: string | undefined): SupportedLocale {
  const value = (raw ?? 'zh-CN').trim()
  const lower = value.toLowerCase()
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh_cn' || lower === 'zh-hans') {
    return 'zh-CN'
  }
  if (lower === 'en' || lower === 'en-us' || lower === 'en_us' || lower === 'en-gb') {
    return 'en'
  }
  return SupportedLocaleSchema.parse(value)
}

function parseOptionalBool(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

function parseOptionalInt(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= min ? n : fallback
}

/**
 * Load external LLM providers from Python-compatible flat `LLM__*_API_KEY` env vars
 * and optional `providers.json` file.
 */
export function loadExternalProviders(
  env: NodeJS.ProcessEnv = process.env,
  providersFile?: string,
): ExternalProviderSpec[] {
  const byName = new Map<string, ExternalProviderSpec>()
  const flatDefs: Array<{ name: string; keyEnv: string; fallbackKeyEnv?: string; urlEnv: string }> = [
    { name: 'openai', keyEnv: 'LLM__OPENAI_API_KEY', urlEnv: 'LLM__OPENAI_BASE_URL' },
    { name: 'anthropic', keyEnv: 'LLM__ANTHROPIC_API_KEY', urlEnv: 'LLM__ANTHROPIC_BASE_URL' },
    { name: 'deepseek', keyEnv: 'LLM__DEEPSEEK_API_KEY', urlEnv: 'LLM__DEEPSEEK_BASE_URL' },
    { name: 'qwen', keyEnv: 'LLM__QWEN_API_KEY', urlEnv: 'LLM__QWEN_BASE_URL' },
    { name: 'zhipu', keyEnv: 'LLM__ZHIPU_API_KEY', urlEnv: 'LLM__ZHIPU_BASE_URL' },
    { name: 'minimax', keyEnv: 'LLM__MINIMAX_API_KEY', urlEnv: 'LLM__MINIMAX_BASE_URL' },
    {
      name: 'opencode-go',
      keyEnv: 'LLM__OPENCODE_GO_API_KEY',
      fallbackKeyEnv: 'OPENCODE_API_KEY',
      urlEnv: 'LLM__OPENCODE_GO_BASE_URL',
    },
  ]

  for (const def of flatDefs) {
    const apiKey =
      env[def.keyEnv]?.trim() ||
      (def.fallbackKeyEnv ? env[def.fallbackKeyEnv]?.trim() : '') ||
      ''
    if (!apiKey) continue
    const baseUrl = env[def.urlEnv]?.trim() || DEFAULT_PROVIDER_BASE_URLS[def.name] || ''
    const defaultModel =
      (env['LLM__DEFAULT_PROVIDER']?.trim() === def.name && env['LLM__DEFAULT_MODEL']?.trim()) ||
      DEFAULT_PROVIDER_MODELS[def.name] ||
      'gpt-4o-mini'
    byName.set(def.name, {
      name: def.name,
      type: def.name,
      apiKey,
      baseUrl,
      defaultModel,
    })
  }

  // Optional legacy generic env provider
  const genericProvider = env['LLM__DEFAULT_PROVIDER']?.trim() || ''
  const genericKey = env['LLM__API_KEY']?.trim() || ''
  const genericUrl = env['LLM__BASE_URL']?.trim() || ''
  if (genericProvider && genericKey && genericUrl && !byName.has(genericProvider)) {
    byName.set(genericProvider, {
      name: genericProvider,
      type: genericProvider,
      apiKey: genericKey,
      baseUrl: genericUrl,
      defaultModel: env['LLM__DEFAULT_MODEL']?.trim() || 'gpt-4o-mini',
    })
  }

  // Optional providers.json
  const filePath = providersFile?.trim() || env['LLM__PROVIDERS_FILE']?.trim() || 'providers.json'
  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { providers?: unknown[] }).providers)
          ? (parsed as { providers: unknown[] }).providers
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const name = String(rec['name'] || rec['type'] || '').trim()
        const type = String(rec['type'] || name).trim()
        const apiKey = String(rec['api_key'] || '').trim()
        const baseUrl = String(rec['base_url'] || DEFAULT_PROVIDER_BASE_URLS[type] || '').trim()
        const defaultModel = String(
          rec['default_model'] || DEFAULT_PROVIDER_MODELS[type] || env['LLM__DEFAULT_MODEL'] || '',
        ).trim()
        if (!name || !apiKey || !baseUrl || !defaultModel) continue
        byName.set(name, { name, type, apiKey, baseUrl, defaultModel })
      }
    } catch {
      // ignore malformed providers.json
    }
  }

  return [...byName.values()]
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const profile = DeploymentProfileSchema.parse(
    (env['COWORKER_PROFILE'] ?? 'desktop').trim().toLowerCase(),
  )
  const locale = normalizeLocaleValue(env['I18N__LOCALE'] ?? env['COWORKER_LOCALE'])
  const dataDir = path.resolve(env['COWORKER_DATA_DIR']?.trim() || 'data')

  const defaultStore: MemoryStoreKind =
    profile === 'server' && env['COWORKER_CHROMA_URL']?.trim() ? 'chroma' : 'sqlite'
  const store = MemoryStoreKindSchema.parse(
    (env['MEMORY__STORE'] ?? defaultStore).trim().toLowerCase(),
  )

  const embedBaseUrl = env['MEMORY__EMBED_BASE_URL']?.trim() ?? ''
  const defaultEmbedder: EmbedderKind = embedBaseUrl ? 'openai_compat' : 'noop'
  const embedder = EmbedderKindSchema.parse(
    (env['MEMORY__EMBEDDER'] ?? defaultEmbedder).trim().toLowerCase(),
  )

  const rawCommToken = env['API__COMMUNICATION_TOKEN']?.trim() ?? ''
  const corsOrigins = parseCorsOrigins(env['API__CORS_ORIGINS'])

  const port = Number(env['API__PORT'] ?? '8000')
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid API__PORT: ${env['API__PORT']}`)
  }

  return {
    profile,
    locale,
    dataDir,
    api: {
      host: env['API__HOST']?.trim() || (profile === 'desktop' ? '127.0.0.1' : '0.0.0.0'),
      port,
      publicUrl: env['API__PUBLIC_URL']?.trim() || '',
      corsOrigins,
      communicationToken: rawCommToken,
      communicationTokenExplicit: rawCommToken.length > 0,
      extraCommunicationTokens: parseJsonRecord(env['API__COMMUNICATION_TOKENS']),
    },
    llm: {
      defaultProvider: env['LLM__DEFAULT_PROVIDER']?.trim() || '',
      defaultModel: env['LLM__DEFAULT_MODEL']?.trim() || '',
      thinkingEffort: env['LLM__THINKING_EFFORT']?.trim() || '',
      apiKey: env['LLM__API_KEY']?.trim() || '',
      baseUrl: env['LLM__BASE_URL']?.trim() || '',
      providersFile: env['LLM__PROVIDERS_FILE']?.trim() || 'providers.json',
      runtimeConfigFile:
        env['LLM__RUNTIME_CONFIG_FILE']?.trim() || path.join(dataDir, 'model_runtime_config.json'),
    },
    memory: {
      store,
      sqlitePath: env['MEMORY__SQLITE_PATH']?.trim() || path.join(dataDir, 'memory', 'coworker.sqlite'),
      chromaUrl: env['COWORKER_CHROMA_URL']?.trim() || '',
      chromaDataPath: env['MEMORY__DB_PATH']?.trim() || path.join(dataDir, 'memory'),
      embedder,
      embedBaseUrl,
      embedApiKey: env['MEMORY__EMBED_API_KEY']?.trim() || env['LLM__API_KEY']?.trim() || '',
      embedModel: env['MEMORY__EMBED_MODEL']?.trim() || 'text-embedding-3-small',
      shortTermMaxTokens: parseOptionalInt(env['MEMORY__SHORT_TERM_MAX_TOKENS'], 120000, 1024),
      autoRecallEnabled: parseOptionalBool(env['MEMORY__AUTO_RECALL_ENABLED'], true),
    },
    agent: {
      idleSleepSeconds: parseOptionalInt(env['AGENT__IDLE_SLEEP_SECONDS'], 30, 0),
      messageTimePrefix: parseOptionalBool(env['AGENT__MESSAGE_TIME_PREFIX'], true),
    },
  }
}
