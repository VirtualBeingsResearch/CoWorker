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

export interface RuntimeConfig {
  profile: DeploymentProfile
  locale: SupportedLocale
  dataDir: string
  api: {
    host: string
    port: number
    corsOrigins: string[]
    communicationToken: string
    communicationTokenExplicit: boolean
    extraCommunicationTokens: Record<string, string>
  }
  llm: {
    defaultProvider: string
    defaultModel: string
    apiKey: string
    baseUrl: string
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const profile = DeploymentProfileSchema.parse(
    (env['COWORKER_PROFILE'] ?? 'desktop').trim().toLowerCase(),
  )
  const locale = SupportedLocaleSchema.parse((env['COWORKER_LOCALE'] ?? 'zh-CN').trim())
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
  const rawCors = env['API__CORS_ORIGINS']?.trim() ?? ''
  const corsOrigins = rawCors
    ? rawCors
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== '*')
    : []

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
      corsOrigins,
      communicationToken: rawCommToken,
      communicationTokenExplicit: rawCommToken.length > 0,
      extraCommunicationTokens: parseJsonRecord(env['API__COMMUNICATION_TOKENS']),
    },
    llm: {
      defaultProvider: env['LLM__DEFAULT_PROVIDER']?.trim() || '',
      defaultModel: env['LLM__DEFAULT_MODEL']?.trim() || '',
      apiKey: env['LLM__API_KEY']?.trim() || '',
      baseUrl: env['LLM__BASE_URL']?.trim() || '',
      runtimeConfigFile: path.join(dataDir, 'model_runtime_config.json'),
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
    },
  }
}
