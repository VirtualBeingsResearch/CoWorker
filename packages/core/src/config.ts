import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  DeploymentProfileSchema,
  EmbedderKindSchema,
  LEGACY_EMBEDDER_ALIASES,
  MemoryBackendSchema,
  SupportedLocaleSchema,
  type DeploymentProfile,
  type EmbedderKind,
  type MemoryBackend,
  type SupportedLocale,
} from '@coworker/contracts'

export interface ModelPriceSpec {
  provider: string
  model: string
  currency: string
  input_per_million: number
  output_per_million: number
  cached_input_per_million?: number | null
}

export interface ExternalProviderSpec {
  name: string
  type: string
  apiKey: string
  baseUrl: string
  defaultModel: string
  modelCapabilities?: Array<{
    model: string
    tools?: boolean
    vision?: boolean
    video?: boolean
  }>
}

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  minimax: 'https://api.minimax.chat/v1',
}

/**
 * Model a provider instance starts on when the configuration names none
 * (`switch_model` without a model, a fallback entry without one). Each entry
 * is the provider catalog's default (`listSupportedProviderTypes`); for the
 * official DeepSeek, Zhipu, Qwen, MiniMax and OpenCode Go that is also the
 * model Python's providers start on (`_DEFAULT_MODEL`). The `openai` entry is
 * also the last resort for a type the catalog gives no default, because such
 * a type is an OpenAI-compatible endpoint (`defaultModelForType`).
 */
export const DEFAULT_PROVIDER_MODELS: Record<string, string> = {
  openai: 'gpt-5.4',
  anthropic: 'claude-sonnet-4-6',
  deepseek: 'deepseek-flash',
  'opencode-go': 'deepseek-v4.1-flash',
  zhipu: 'glm-5.3',
  qwen: 'qwen3.8-max',
  minimax: 'MiniMax-M3',
}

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

const DEFAULT_CORS_ORIGINS = ['http://localhost:8000', 'http://127.0.0.1:8000']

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
    compatTimeoutSeconds: number
    compatToolResultFoldChars: number
  }
  llm: {
    defaultProvider: string
    defaultModel: string
    maxTokens: number
    thinkingEffort: string
    summaryProvider: string
    summaryModel: string
    summaryThinking: boolean
    summaryThinkingEffort: string
    fallbacks: string[]
    fallbackRecoverySeconds: number
    visionProvider: string
    visionModel: string
    visionThinking: boolean
    visionThinkingEffort: string
    apiKey: string
    baseUrl: string
    providersFile: string
    runtimeConfigFile: string
    modelPrices: ModelPriceSpec[]
  }
  memory: {
    backend: MemoryBackend
    chromaUrl: string
    chromaDataPath: string
    /** Whether each start repairs records Chroma's vector index lost. */
    chromaAutofix: boolean
    embedder: EmbedderKind
    /** True when MEMORY__EMBEDDER was set; otherwise the embedder follows the backend. */
    embedderExplicit: boolean
    embedBaseUrl: string
    embedApiKey: string
    embedModel: string
    /** sentence-transformers model used by the `local` embedder. */
    localEmbedModel: string
    /** Optional Python interpreter override for the `local` embedder. */
    embedPython: string
    shortTermMaxTokens: number
    compressRatio: number
    treeEnabled: boolean
    treeSpineCapFraction: number
    treeBackfillMaxLeaves: number
    treeBackfillConcurrency: number
    treeMergeReachDepth: number
    contextBudgetWarnThreshold: number
    summaryBudgetRetries: number
    summaryBudgetTolerance: number
    autoRecallEnabled: boolean
    autoRecallRelevanceThreshold: number
    autoRecallLimit: number
    mem0LlmProvider: string
    mem0LlmModel: string
    mem0LlmThinking: boolean
    personaEnabled: boolean
    personaStorePath: string
  }
  agent: {
    idleSleepSeconds: number
    inboxBatchMax: number
    tick: boolean
    passiveMode: boolean
    paused: boolean
    messageTimePrefix: boolean
    bubbleMaxConcurrent: number
    maxActiveSprites: number
    systemPromptTemplate: string
    channelProgressEnabled: boolean
    channelProgressReplyReminderSeconds: number
    channelProgressTimeoutSeconds: number
    codeHardTimeout: number
    concurrencyHintWindowSeconds: number
    concurrencyHintThreshold: number
    concurrencyHintCooldownSeconds: number
  }
  admin: {
    token: string
    configFile: string
  }
  relay: {
    enabled: boolean
    url: string
    instanceId: string
    instancePrivateKey: string
    relayPublicKey: string
    authEpoch: number
  }
  tunnel: {
    mode: 'off' | 'quick' | 'named'
    token: string
    publicUrl: string
    protocol: 'auto' | 'http2' | 'quic'
    binary: string
    quickAllowedEmails: string[]
  }
  weixin: {
    enabled: boolean
    maxDownloadMb: number
    maxUploadMb: number
    uploadTimeoutSeconds: number
  }
  platform: {
    /** Whether this CoWorker server is also a host of the collaboration platform. Off until said. */
    enabled: boolean
    /** Where the platform keeps what it keeps: a SQLite file, or PostgreSQL. */
    storage: 'sqlite' | 'postgres'
    databaseUrl: string
    databaseSchema: string
    /** The `http(s)://` address browsers reach the platform at, when something speaks for this server. Empty for the server's own. */
    publicUrl: string
    /** The domain accounts opened here are named by. Empty for the host of that address. */
    hostDomain: string
    /** Whether an outside login that matches nobody opens an account. Closed until said. */
    signup: 'open' | 'closed'
    /** The secret that opens the first account on a host that has none. */
    bootstrapToken: string
    /** Outside login providers, as a JSON list. */
    providers: string
    /** Where the platform's single-page client was built, to serve it under `/platform-ui/`. Empty for the workspace's own build, and none outside one. */
    webDir: string
    /** Providers placed in a private network, by host name. */
    outboundAllowedHosts: string[]
    /** The PEM file of the certificate authority a private provider's certificate is signed with. */
    outboundCaFile: string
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

export function parseModelPrices(raw: unknown): ModelPriceSpec[] {
  let list: unknown[] = []
  if (typeof raw === 'string') {
    if (!raw.trim()) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) list = parsed
    } catch {
      return []
    }
  } else if (Array.isArray(raw)) {
    list = raw
  } else {
    return []
  }

  const out: ModelPriceSpec[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const provider = typeof rec['provider'] === 'string' ? rec['provider'].trim() : ''
    const model = typeof rec['model'] === 'string' ? rec['model'].trim() : ''
    const currencyRaw =
      typeof rec['currency'] === 'string' ? rec['currency'].trim().toUpperCase() : ''
    const inputPerMillion = Number(rec['input_per_million'])
    const outputPerMillion = Number(rec['output_per_million'])
    const rawCached = rec['cached_input_per_million']
    const cachedPerMillion =
      rawCached === null || rawCached === undefined || rawCached === '' ? null : Number(rawCached)
    if (!provider || !model || !/^[A-Z]{3}$/.test(currencyRaw)) continue
    if (!Number.isFinite(inputPerMillion) || inputPerMillion < 0) continue
    if (!Number.isFinite(outputPerMillion) || outputPerMillion < 0) continue
    if (cachedPerMillion !== null && (!Number.isFinite(cachedPerMillion) || cachedPerMillion < 0)) {
      continue
    }
    const key = `${provider}\0${model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider,
      model,
      currency: currencyRaw,
      input_per_million: inputPerMillion,
      output_per_million: outputPerMillion,
      ...(cachedPerMillion !== null
        ? { cached_input_per_million: cachedPerMillion }
        : { cached_input_per_million: null }),
    })
  }
  return out
}

export function parseStringList(raw: string | undefined): string[] {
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

export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return [...DEFAULT_CORS_ORIGINS]
  return parseStringList(raw).filter((s) => s !== '*')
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
 * Fold legacy flat WeCom settings (`enabled`, `bot_id`, `secret`, `ws_url`) into
 * `bots.default` when `bots` is empty (matching Python `WeComConfig._fold_legacy_singleton`).
 */
export function foldLegacyWeComConfig(wecom: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...wecom }
  const existingBots =
    out['bots'] && typeof out['bots'] === 'object' && !Array.isArray(out['bots'])
      ? ({ ...(out['bots'] as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  const enabled = Boolean(out['enabled'])
  const botId = String(out['bot_id'] ?? '').trim()
  const secret = String(out['secret'] ?? '').trim()
  const wsUrl = String(out['ws_url'] ?? '').trim()

  if (Object.keys(existingBots).length === 0 && (enabled || botId || secret || wsUrl)) {
    existingBots['default'] = {
      enabled,
      bot_id: botId,
      secret,
      ws_url: wsUrl,
      upload_timeout_seconds: 60,
    }
  }
  out['bots'] = existingBots
  return out
}

/**
 * Resolve the administrator token. `legacyDesktopUpdatesAdminToken` keeps
 * installations that predate `ADMIN__TOKEN` working after the desktop-update
 * service was removed.
 */
export function effectiveAdminToken(
  adminToken: string | undefined,
  legacyDesktopUpdatesAdminToken: string | undefined,
): string {
  return (adminToken ?? '').trim() || (legacyDesktopUpdatesAdminToken ?? '').trim()
}

/**
 * Resolve the primary communication token. A dedicated `API__COMMUNICATION_TOKEN`
 * wins; otherwise the administrator token (including its legacy fallback) is used.
 */
export function effectiveCommunicationToken(
  apiCommToken: string | undefined,
  adminToken: string | undefined,
  legacyDesktopUpdatesAdminToken: string | undefined,
): string {
  return (
    (apiCommToken ?? '').trim() || effectiveAdminToken(adminToken, legacyDesktopUpdatesAdminToken)
  )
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

function parseOptionalInt(
  raw: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

function parseOptionalFloat(
  raw: string | undefined,
  fallback: number,
  options: { min?: number; max?: number; exclusiveMin?: boolean; exclusiveMax?: boolean } = {},
): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return fallback
  if (options.min !== undefined) {
    if (options.exclusiveMin ? n <= options.min : n < options.min) return fallback
  }
  if (options.max !== undefined) {
    if (options.exclusiveMax ? n >= options.max : n > options.max) return fallback
  }
  return n
}

/**
 * The model a flat environment provider starts on when no model names one:
 * its entry in `DEFAULT_PROVIDER_MODELS`, else the OpenAI default. A generic
 * endpoint configured through `LLM__DEFAULT_PROVIDER` / `LLM__API_KEY` is a
 * name the table may not have; `defaultModelForType` in piProvider.ts extends
 * the same rule to every catalog type, and this module cannot import it.
 */
function flatProviderDefaultModel(type: string): string {
  return DEFAULT_PROVIDER_MODELS[type] ?? DEFAULT_PROVIDER_MODELS.openai ?? ''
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
  const flatDefs: Array<{ name: string; keyEnv: string; fallbackKeyEnv?: string; urlEnv: string }> =
    [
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
      env[def.keyEnv]?.trim() || (def.fallbackKeyEnv ? env[def.fallbackKeyEnv]?.trim() : '') || ''
    if (!apiKey) continue
    const baseUrl =
      env[def.urlEnv]?.trim() ||
      (def.name === 'opencode-go' ? '' : DEFAULT_PROVIDER_BASE_URLS[def.name] || '')
    const defaultModel =
      (env['LLM__DEFAULT_PROVIDER']?.trim() === def.name && env['LLM__DEFAULT_MODEL']?.trim()) ||
      flatProviderDefaultModel(def.name)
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
      defaultModel: env['LLM__DEFAULT_MODEL']?.trim() || flatProviderDefaultModel(genericProvider),
    })
  }

  // Optional providers.json
  const filePath = providersFile?.trim() || env['LLM__PROVIDERS_FILE']?.trim() || 'providers.json'
  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { providers?: unknown[] }).providers)
          ? (parsed as { providers: unknown[] }).providers
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const name = String(rec['name'] || rec['type'] || '').trim()
        const type = String(rec['type'] || name).trim()
        const apiKey = String(rec['api_key'] || '').trim()
        const baseUrl = String(
          rec['base_url'] || (type === 'opencode-go' ? '' : DEFAULT_PROVIDER_BASE_URLS[type] || ''),
        ).trim()
        const defaultModel = String(
          rec['default_model'] || DEFAULT_PROVIDER_MODELS[type] || env['LLM__DEFAULT_MODEL'] || '',
        ).trim()
        const needsExplicitUrl =
          type === 'openai_compatible' ||
          type === 'anthropic_compatible' ||
          type === 'openai_responses_compatible'
        if (!name || !apiKey || (!baseUrl && needsExplicitUrl) || !defaultModel) continue
        const rawCaps = Array.isArray(rec['model_capabilities']) ? rec['model_capabilities'] : []
        const modelCapabilities = rawCaps
          .filter((c): c is Record<string, unknown> =>
            Boolean(c && typeof c === 'object' && !Array.isArray(c)),
          )
          .map((c) => ({
            model: String(c['model'] ?? '').trim(),
            ...(typeof c['tools'] === 'boolean' ? { tools: c['tools'] } : {}),
            ...(typeof c['vision'] === 'boolean' ? { vision: c['vision'] } : {}),
            ...(typeof c['video'] === 'boolean' ? { video: c['video'] } : {}),
          }))
          .filter((c) => Boolean(c.model))
        byName.set(name, {
          name,
          type,
          apiKey,
          baseUrl,
          defaultModel,
          ...(modelCapabilities.length > 0 ? { modelCapabilities } : {}),
        })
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

  const chromaUrl = env['COWORKER_CHROMA_URL']?.trim() || env['MEMORY__CHROMA_URL']?.trim() || ''
  const defaultBackend: MemoryBackend =
    env['MEMORY_DEFAULT_BACKEND']?.trim().toLowerCase() === 'mem0' ||
    (Boolean(chromaUrl) && !env['MEMORY_DEFAULT_BACKEND']?.trim())
      ? 'mem0'
      : 'file'
  const rawMemoryBackend = env['MEMORY__BACKEND']?.trim().toLowerCase()
  const memoryBackend = rawMemoryBackend
    ? MemoryBackendSchema.parse(rawMemoryBackend)
    : defaultBackend

  const embedBaseUrl = env['MEMORY__EMBED_BASE_URL']?.trim() ?? ''
  // The Chroma backend has always embedded locally through the bundled
  // sentence-transformers runtime; file-backed memory never needs vectors.
  const defaultEmbedder: EmbedderKind = embedBaseUrl
    ? 'openai_compat'
    : memoryBackend === 'mem0'
      ? 'local'
      : 'noop'
  const rawEmbedder = (env['MEMORY__EMBEDDER'] ?? defaultEmbedder).trim().toLowerCase()
  const embedder = EmbedderKindSchema.parse(LEGACY_EMBEDDER_ALIASES[rawEmbedder] ?? rawEmbedder)

  const rawCommToken = env['API__COMMUNICATION_TOKEN']?.trim() ?? ''
  const corsOrigins = parseCorsOrigins(env['API__CORS_ORIGINS'])

  const port = Number(env['API__PORT'] ?? '8000')
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid API__PORT: ${env['API__PORT']}`)
  }

  const rawTunnelMode = env['TUNNEL__MODE']?.trim().toLowerCase() ?? 'off'
  const tunnelMode: 'off' | 'quick' | 'named' =
    rawTunnelMode === 'quick' || rawTunnelMode === 'named' ? rawTunnelMode : 'off'
  const rawTunnelProto = env['TUNNEL__PROTOCOL']?.trim().toLowerCase() ?? 'http2'
  const tunnelProto: 'auto' | 'http2' | 'quic' =
    rawTunnelProto === 'auto' || rawTunnelProto === 'quic' ? rawTunnelProto : 'http2'

  return {
    profile,
    locale,
    dataDir,
    api: {
      // Both profiles bind to loopback unless API__HOST says otherwise; the
      // container images and Compose pass API__HOST=0.0.0.0 explicitly.
      host: env['API__HOST']?.trim() || '127.0.0.1',
      port,
      publicUrl: env['API__PUBLIC_URL']?.trim().replace(/\/+$/, '') || '',
      corsOrigins,
      communicationToken: rawCommToken,
      communicationTokenExplicit: rawCommToken.length > 0,
      extraCommunicationTokens: parseJsonRecord(env['API__COMMUNICATION_TOKENS']),
      compatTimeoutSeconds: parseOptionalInt(env['API__COMPAT_TIMEOUT_SECONDS'], 180, 1, 3600),
      compatToolResultFoldChars: parseOptionalInt(
        env['API__COMPAT_TOOL_RESULT_FOLD_CHARS'],
        2000,
        1,
        1_000_000,
      ),
    },
    llm: {
      defaultProvider: env['LLM__DEFAULT_PROVIDER']?.trim() || '',
      defaultModel: env['LLM__DEFAULT_MODEL']?.trim() || '',
      maxTokens: parseOptionalInt(env['LLM__MAX_TOKENS'], 8192, 1),
      thinkingEffort: env['LLM__THINKING_EFFORT']?.trim().toLowerCase() || '',
      summaryProvider: env['LLM__SUMMARY_PROVIDER']?.trim() || '',
      summaryModel: env['LLM__SUMMARY_MODEL']?.trim() || '',
      summaryThinking: parseOptionalBool(env['LLM__SUMMARY_THINKING'], false),
      summaryThinkingEffort: env['LLM__SUMMARY_THINKING_EFFORT']?.trim().toLowerCase() || '',
      fallbacks: parseStringList(env['LLM__FALLBACKS']),
      fallbackRecoverySeconds: parseOptionalFloat(env['LLM__FALLBACK_RECOVERY_SECONDS'], 300),
      visionProvider: env['LLM__VISION_PROVIDER']?.trim() || '',
      visionModel: env['LLM__VISION_MODEL']?.trim() || '',
      visionThinking: parseOptionalBool(env['LLM__VISION_THINKING'], true),
      visionThinkingEffort: env['LLM__VISION_THINKING_EFFORT']?.trim().toLowerCase() || '',
      apiKey: env['LLM__API_KEY']?.trim() || '',
      baseUrl: env['LLM__BASE_URL']?.trim() || '',
      providersFile: env['LLM__PROVIDERS_FILE']?.trim() || 'providers.json',
      runtimeConfigFile:
        env['LLM__RUNTIME_CONFIG_FILE']?.trim() || path.join(dataDir, 'model_runtime_config.json'),
      modelPrices: parseModelPrices(env['LLM__MODEL_PRICES']),
    },
    memory: {
      backend: memoryBackend,
      chromaUrl,
      chromaDataPath: env['MEMORY__DB_PATH']?.trim() || path.join(dataDir, 'memory'),
      chromaAutofix: parseOptionalBool(env['MEMORY__CHROMA_AUTOFIX'], true),
      embedder,
      embedderExplicit: Boolean(env['MEMORY__EMBEDDER']?.trim()),
      embedBaseUrl,
      localEmbedModel:
        env['MEMORY__LOCAL_EMBEDDER_MODEL']?.trim() ||
        env['MEMORY__MEM0_EMBEDDER_MODEL']?.trim() ||
        'sentence-transformers/paraphrase-multilingual-mpnet-base-v2',
      embedPython: env['COWORKER_EMBED_PYTHON']?.trim() || '',
      embedApiKey: env['MEMORY__EMBED_API_KEY']?.trim() || env['LLM__API_KEY']?.trim() || '',
      embedModel: env['MEMORY__EMBED_MODEL']?.trim() || 'text-embedding-3-small',
      shortTermMaxTokens: parseOptionalInt(env['MEMORY__SHORT_TERM_MAX_TOKENS'], 120000, 1024),
      compressRatio: parseOptionalFloat(env['MEMORY__COMPRESS_RATIO'], 0.3, {
        min: 0,
        max: 1,
        exclusiveMin: true,
        exclusiveMax: true,
      }),
      treeEnabled: parseOptionalBool(env['MEMORY__TREE_ENABLED'], true),
      treeSpineCapFraction: parseOptionalFloat(env['MEMORY__TREE_SPINE_CAP_FRACTION'], 0.3, {
        min: 0,
        max: 1,
        exclusiveMin: true,
        exclusiveMax: true,
      }),
      treeBackfillMaxLeaves: parseOptionalInt(env['MEMORY__TREE_BACKFILL_MAX_LEAVES'], 64, 1),
      treeBackfillConcurrency: parseOptionalInt(env['MEMORY__TREE_BACKFILL_CONCURRENCY'], 5, 1),
      treeMergeReachDepth: parseOptionalInt(env['MEMORY__TREE_MERGE_REACH_DEPTH'], 2, 1),
      contextBudgetWarnThreshold: parseOptionalFloat(
        env['MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD'],
        0.19,
        { min: 0, max: 1, exclusiveMin: true, exclusiveMax: true },
      ),
      summaryBudgetRetries: parseOptionalInt(env['MEMORY__SUMMARY_BUDGET_RETRIES'], 3, 0),
      summaryBudgetTolerance: parseOptionalFloat(env['MEMORY__SUMMARY_BUDGET_TOLERANCE'], 0.1, {
        min: 0,
        max: 1,
        exclusiveMax: true,
      }),
      autoRecallEnabled: parseOptionalBool(env['MEMORY__AUTO_RECALL_ENABLED'], true),
      autoRecallRelevanceThreshold: parseOptionalFloat(
        env['MEMORY__AUTO_RECALL_RELEVANCE_THRESHOLD'],
        0.5,
        { min: 0, max: 1 },
      ),
      autoRecallLimit: parseOptionalInt(env['MEMORY__AUTO_RECALL_LIMIT'], 5, 1),
      mem0LlmProvider: env['MEMORY__MEM0_LLM_PROVIDER']?.trim() || '',
      mem0LlmModel: env['MEMORY__MEM0_LLM_MODEL']?.trim() || '',
      mem0LlmThinking: parseOptionalBool(env['MEMORY__MEM0_LLM_THINKING'], false),
      personaEnabled: parseOptionalBool(env['MEMORY__PERSONA_ENABLED'], true),
      personaStorePath:
        env['MEMORY__PERSONA_STORE_PATH']?.trim() || path.join(dataDir, 'memory', 'persons.json'),
    },
    agent: {
      idleSleepSeconds: parseOptionalInt(env['AGENT__IDLE_SLEEP_SECONDS'], 30, 0),
      inboxBatchMax: parseOptionalInt(env['AGENT__INBOX_BATCH_MAX'], 10, 1),
      tick: parseOptionalBool(env['AGENT__TICK'], true),
      passiveMode: parseOptionalBool(env['AGENT__PASSIVE_MODE'], false),
      paused: parseOptionalBool(env['AGENT__PAUSED'], false),
      messageTimePrefix: parseOptionalBool(env['AGENT__MESSAGE_TIME_PREFIX'], true),
      bubbleMaxConcurrent: parseOptionalInt(env['AGENT__BUBBLE_MAX_CONCURRENT'], 10, 1),
      maxActiveSprites: parseOptionalInt(env['AGENT__MAX_ACTIVE_SPRITES'], 5, 1),
      systemPromptTemplate: env['AGENT__SYSTEM_PROMPT_TEMPLATE']?.trim() || '',
      channelProgressEnabled: parseOptionalBool(env['AGENT__CHANNEL_PROGRESS_ENABLED'], false),
      channelProgressReplyReminderSeconds: parseOptionalInt(
        env['AGENT__CHANNEL_PROGRESS_REPLY_REMINDER_SECONDS'],
        60,
        0,
      ),
      channelProgressTimeoutSeconds: parseOptionalInt(
        env['AGENT__CHANNEL_PROGRESS_TIMEOUT_SECONDS'],
        600,
        0,
      ),
      codeHardTimeout: parseOptionalInt(env['AGENT__CODE_HARD_TIMEOUT'], 300, 1),
      concurrencyHintWindowSeconds: parseOptionalFloat(
        env['AGENT__CONCURRENCY_HINT_WINDOW_SECONDS'],
        180,
        { min: 0, exclusiveMin: true },
      ),
      concurrencyHintThreshold: parseOptionalInt(env['AGENT__CONCURRENCY_HINT_THRESHOLD'], 2, 1),
      concurrencyHintCooldownSeconds: parseOptionalFloat(
        env['AGENT__CONCURRENCY_HINT_COOLDOWN_SECONDS'],
        600,
        { min: 0 },
      ),
    },
    admin: {
      token: env['ADMIN__TOKEN']?.trim() || '',
      configFile: env['ADMIN__CONFIG_FILE']?.trim() || path.join(dataDir, 'admin_config.json'),
    },
    relay: {
      enabled: parseOptionalBool(env['RELAY__ENABLED'], false),
      url: env['RELAY__URL']?.trim().replace(/\/+$/, '') || '',
      instanceId: env['RELAY__INSTANCE_ID']?.trim() || '',
      instancePrivateKey: env['RELAY__INSTANCE_PRIVATE_KEY']?.trim() || '',
      relayPublicKey: env['RELAY__RELAY_PUBLIC_KEY']?.trim() || '',
      authEpoch: parseOptionalInt(env['RELAY__AUTH_EPOCH'], 0, 0),
    },
    tunnel: {
      mode: tunnelMode,
      token: env['TUNNEL__TOKEN']?.trim() || '',
      publicUrl: env['TUNNEL__PUBLIC_URL']?.trim().replace(/\/+$/, '') || '',
      protocol: tunnelProto,
      binary: env['TUNNEL__BINARY']?.trim() || '',
      quickAllowedEmails: parseStringList(env['TUNNEL__QUICK_ALLOWED_EMAILS']),
    },
    weixin: {
      enabled: parseOptionalBool(env['WEIXIN__ENABLED'], true),
      maxDownloadMb: parseOptionalInt(env['WEIXIN__MAX_DOWNLOAD_MB'], 200, 1, 10000),
      maxUploadMb: parseOptionalInt(env['WEIXIN__MAX_UPLOAD_MB'], 200, 1, 10000),
      uploadTimeoutSeconds: parseOptionalInt(env['WEIXIN__UPLOAD_TIMEOUT_SECONDS'], 300, 1, 3600),
    },
    platform: {
      enabled: parseOptionalBool(env['PLATFORM__ENABLED'], false),
      storage: env['PLATFORM__STORAGE']?.trim() === 'postgres' ? 'postgres' : 'sqlite',
      databaseUrl: env['PLATFORM__DATABASE_URL']?.trim() || '',
      databaseSchema: env['PLATFORM__DATABASE_SCHEMA']?.trim() || '',
      publicUrl: env['PLATFORM__PUBLIC_URL']?.trim().replace(/\/+$/, '') || '',
      hostDomain: env['PLATFORM__HOST_DOMAIN']?.trim() || '',
      signup: env['PLATFORM__SIGNUP']?.trim() === 'open' ? 'open' : 'closed',
      bootstrapToken: env['PLATFORM__BOOTSTRAP_TOKEN']?.trim() || '',
      providers: env['PLATFORM__OAUTH_PROVIDERS']?.trim() || '[]',
      webDir: env['PLATFORM__WEB_DIR']?.trim() || '',
      outboundAllowedHosts: parseStringList(env['PLATFORM__OUTBOUND_ALLOWED_HOSTS']),
      outboundCaFile: env['PLATFORM__OUTBOUND_CA_FILE']?.trim() || '',
    },
  }
}
