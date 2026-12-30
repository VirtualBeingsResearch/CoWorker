import path from 'node:path'
import type { ConfigApplyResult } from '@coworker/plugin-sdk'
import type {
  ChannelAccessRule,
  ChannelProgressCoordinator,
  ChannelRegistry,
} from '@coworker/channels'
import {
  CORE_ATOMIC_MAP_PATHS,
  createLLMProvider,
  defaultModelForType,
  effectiveCommunicationToken,
  getLogger,
  loadAdminOverrides,
  loadExternalProviders,
  listSupportedProviderTypes,
  mergeConfigLayers,
  migrateLegacyModelIds,
  parseModelCapabilities,
  parseModelPrices,
  parseSearchProviders,
  sparseAdminOverrides,
  validateSystemPromptTemplate,
  WEB_SEARCH_PROVIDER_ORDER,
  writeAdminOverrides,
  type AgentRuntime,
  type BubbleManager,
  type CommunicationTokenRegistry,
  type ConfigLayerOptions,
  type ConfigLayerReconciler,
  type JsonObject,
  type ModelPriceSpec,
  type RuntimeConfig,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import type { AdminConfigPatchedEvent, WebSearchProviderConfig } from '@coworker/server-contracts'
import { legacyInheritedSections } from './plugins/channelConfigBridges.js'

const log = getLogger('server.adminConfigSnapshot')
const memory = log.child('memory')

export interface SecretStatus {
  configured: boolean
  last4: string
}

const TOP_LEVEL_SECRET_PATHS = [
  'admin.token',
  'api.communication_token',
  'relay.instance_private_key',
  'tunnel.token',
  'desktop_updates.admin_token',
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
  'llm.anthropic_api_key',
  'llm.openai_api_key',
  'llm.deepseek_api_key',
  'llm.qwen_api_key',
  'llm.zhipu_api_key',
  'llm.minimax_api_key',
  'llm.opencode_go_api_key',
] as const

const HOT_RELOADABLE_PATHS = [
  'agent.bubble_max_concurrent',
  'agent.bubble_thinking',
  'agent.bubble_timeout_resume_seconds',
  'agent.channel_progress_enabled',
  'agent.channel_progress_reply_reminder_seconds',
  'agent.channel_progress_timeout_seconds',
  'agent.concurrency_hint_cooldown_seconds',
  'agent.concurrency_hint_threshold',
  'agent.concurrency_hint_window_seconds',
  'agent.idle_sleep_seconds',
  'agent.inbox_batch_max',
  'agent.message_time_prefix',
  'agent.passive_mode',
  'agent.paused',
  'agent.subconscious_max_cycles',
  'agent.subconscious_summarize_before_compress',
  'agent.subconscious_thinking',
  'api.communication_token',
  'api.communication_tokens',
  'api.compat_timeout_seconds',
  'api.compat_tool_result_fold_chars',
  'channel_access',
  'llm.managed_providers',
  'llm.max_tokens',
  'llm.model_prices',
  'memory.auto_recall_enabled',
  'memory.auto_recall_limit',
  'memory.auto_recall_relevance_threshold',
  'memory.mem0_llm_provider',
  'memory.mem0_llm_model',
  'memory.mem0_llm_thinking',
  'plugins.config',
  'web_search',
]

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
  }
  return false
}

function secretStatus(value: unknown): SecretStatus {
  const str = typeof value === 'string' ? value.trim() : ''
  return { configured: str.length > 0, last4: str ? str.slice(-4) : '' }
}

function getPath(obj: Record<string, unknown>, dotPath: string): unknown {
  let cur: unknown = obj
  for (const seg of dotPath.split('.')) {
    if (Array.isArray(cur)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined
      cur = cur[idx]
    } else if (isRecord(cur)) {
      cur = cur[seg]
    } else {
      return undefined
    }
  }
  return cur
}

function setPath(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const segs = dotPath.split('.')
  let cur: unknown = obj
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i]!
    const nextSeg = segs[i + 1]!
    const nextIsIndex = /^\d+$/.test(nextSeg)
    if (Array.isArray(cur)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0) return
      if (!isRecord(cur[idx]) && !Array.isArray(cur[idx])) {
        cur[idx] = nextIsIndex ? [] : {}
      }
      cur = cur[idx]
    } else if (isRecord(cur)) {
      if (!isRecord(cur[seg]) && !Array.isArray(cur[seg])) {
        cur[seg] = nextIsIndex ? [] : {}
      }
      cur = cur[seg]
    } else {
      return
    }
  }
  const last = segs[segs.length - 1]!
  if (Array.isArray(cur)) {
    const idx = Number(last)
    if (Number.isInteger(idx) && idx >= 0) cur[idx] = value
  } else if (isRecord(cur)) {
    cur[last] = value
  }
}

function deletePath(obj: Record<string, unknown>, dotPath: string): void {
  const segs = dotPath.split('.')
  let cur: unknown = obj
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i]!
    if (!isRecord(cur)) return
    cur = cur[seg]
  }
  if (isRecord(cur)) {
    delete cur[segs[segs.length - 1]!]
  }
}

/**
 * Expands a plugin secret path that may contain `*` wildcard segments (matching
 * every key of a keyed record, e.g. `bots.*.bot_token`) into the concrete leaf
 * paths that currently exist in `cur`.
 */
function expandWildcardPath(cur: unknown, parts: readonly string[], prefix = ''): string[] {
  const head = parts[0]
  if (head === undefined) return prefix ? [prefix] : []
  if (head === '*') {
    if (!isRecord(cur)) return []
    const out: string[] = []
    for (const key of Object.keys(cur)) {
      out.push(...expandWildcardPath(cur[key], parts.slice(1), prefix ? `${prefix}.${key}` : key))
    }
    return out
  }
  if (!isRecord(cur)) return []
  return expandWildcardPath(cur[head], parts.slice(1), prefix ? `${prefix}.${head}` : head)
}

function redactPluginSecretsInRoot(
  root: JsonObject,
  descriptors: ReadonlyArray<{ pluginId: string; relPath: string }> | undefined,
  statuses?: Record<string, SecretStatus>,
): void {
  if (!descriptors || descriptors.length === 0) return
  const pluginsSec = root['plugins']
  if (!isRecord(pluginsSec)) return
  const cfgSec = pluginsSec['config']
  if (!isRecord(cfgSec)) return
  for (const { pluginId, relPath } of descriptors) {
    const pluginCfg = cfgSec[pluginId]
    if (!isRecord(pluginCfg)) continue
    const concretePaths = relPath.includes('*')
      ? expandWildcardPath(pluginCfg, relPath.split('.'))
      : [relPath]
    for (const concretePath of concretePaths) {
      const val = getPath(pluginCfg, concretePath)
      if (val !== undefined) {
        if (statuses) {
          statuses[`plugins.config.${pluginId}.${concretePath}`] = secretStatus(val)
        }
        setPath(pluginCfg, concretePath, '')
      }
    }
  }
}

function redactStandardSecretsInOverrides(
  overrides: JsonObject,
  legacySecretPaths: readonly string[] = [],
): void {
  for (const p of TOP_LEVEL_SECRET_PATHS) {
    if (getPath(overrides, p) !== undefined) setPath(overrides, p, '')
  }
  const apiSec = overrides['api']
  if (isRecord(apiSec) && isRecord(apiSec['communication_tokens'])) {
    for (const key of Object.keys(apiSec['communication_tokens'])) {
      apiSec['communication_tokens'][key] = ''
    }
  }
  const llmSec = overrides['llm']
  if (isRecord(llmSec) && Array.isArray(llmSec['managed_providers'])) {
    for (const entry of llmSec['managed_providers']) {
      if (isRecord(entry) && 'api_key' in entry) entry['api_key'] = ''
    }
  }
  redactLegacySecrets(overrides, legacySecretPaths)
}

/**
 * Masks the legacy bridges' secret paths (`telegram.bots.*.bot_token`,
 * `wecom.bots.*.secret`, …) wherever they appear, optionally recording the
 * secret statuses the admin console displays.
 */
function redactLegacySecrets(
  target: JsonObject,
  legacySecretPaths: readonly string[],
  statuses?: Record<string, SecretStatus>,
): void {
  for (const template of legacySecretPaths) {
    const concretePaths = template.includes('*')
      ? expandWildcardPath(target, template.split('.'))
      : [template]
    for (const p of concretePaths) {
      const val = getPath(target, p)
      if (val === undefined) continue
      if (statuses) statuses[p] = secretStatus(val)
      setPath(target, p, '')
    }
  }
}

function collectChangedPaths(before: unknown, after: unknown, prefix = ''): Set<string> {
  if (isRecord(before) && isRecord(after)) {
    const out = new Set<string>()
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of keys) {
      const child = prefix ? `${prefix}.${key}` : key
      for (const p of collectChangedPaths(before[key], after[key], child)) {
        out.add(p)
      }
    }
    return out
  }
  if (!deepEqual(before, after) && prefix) {
    return new Set([prefix])
  }
  return new Set()
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

/** A byte size; an empty or malformed value falls back to the default. */
function parseByteSizeEnv(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback
  const value = Number(raw.trim())
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback
}

/** A JSON list of strings, the way the admin console stores it; `[]` stays empty. */
function parseJsonStringList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw?.trim()) return fallback
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : fallback
  } catch {
    return fallback
  }
}

/** A JSON object; anything that is not an object yields an empty one. */
function parseOptionalJsonObject(raw: string | undefined): JsonObject {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Default directory of the Desktop connection registry, laid out like Python's
 * `AgentConfig.desktop_registry_dir` (`data/coworker_desktop/registry`).
 */
export function defaultDesktopRegistryDir(dataDir: string): string {
  return path.join(dataDir, 'coworker_desktop', 'registry')
}

/**
 * Resolve the directory the Desktop registry works in (folded prompt details and
 * the latest actor snapshots), honouring `agent.desktop_registry_dir`, which
 * `AGENT__DESKTOP_REGISTRY_DIR` or an admin override sets. A relative value is
 * taken from the workspace root, as Python resolves it from the working directory.
 */
export function resolveDesktopRegistryDir(options: {
  configured?: unknown
  dataDir: string
  workspaceRoot?: string
}): string {
  const configured = typeof options.configured === 'string' ? options.configured.trim() : ''
  if (!configured) return defaultDesktopRegistryDir(options.dataDir)
  if (path.isAbsolute(configured)) return path.resolve(configured)
  return path.resolve(options.workspaceRoot ?? process.cwd(), configured)
}

/**
 * Build the base (`.env` + process env + Python-aligned defaults) configuration object
 * matching all 14 sections of Python's `Config` model.
 */
export function buildInheritedConfig(
  config: RuntimeConfig,
  adminToken: string,
  env: NodeJS.ProcessEnv = process.env,
): JsonObject {
  const externalProviders = loadExternalProviders(env, config.llm.providersFile)
  const firstExternal = externalProviders[0]

  const rawSearchOrder = env['WEB_SEARCH__PROVIDER_ORDER']
  const providerOrder =
    rawSearchOrder !== undefined
      ? parseSearchProviders(rawSearchOrder, { completeOrder: true })
      : [...WEB_SEARCH_PROVIDER_ORDER]

  return {
    llm: {
      default_provider: config.llm.defaultProvider || firstExternal?.name || '',
      default_model: config.llm.defaultModel || firstExternal?.defaultModel || '',
      max_tokens: config.llm.maxTokens,
      thinking_effort: config.llm.thinkingEffort,
      summary_provider: config.llm.summaryProvider,
      summary_model: config.llm.summaryModel,
      summary_thinking: config.llm.summaryThinking,
      summary_thinking_effort: config.llm.summaryThinkingEffort,
      fallbacks: [...config.llm.fallbacks],
      fallback_recovery_seconds: config.llm.fallbackRecoverySeconds,
      providers_file: config.llm.providersFile,
      runtime_config_file: config.llm.runtimeConfigFile,
      managed_providers: [],
      model_prices: config.llm.modelPrices.map((p) => ({ ...p })),
      vision_provider: config.llm.visionProvider,
      vision_model: config.llm.visionModel,
      vision_thinking: config.llm.visionThinking,
      vision_thinking_effort: config.llm.visionThinkingEffort,
      anthropic_api_key: env['LLM__ANTHROPIC_API_KEY']?.trim() || '',
      anthropic_base_url: env['LLM__ANTHROPIC_BASE_URL']?.trim() || '',
      openai_api_key: env['LLM__OPENAI_API_KEY']?.trim() || '',
      openai_base_url: env['LLM__OPENAI_BASE_URL']?.trim() || '',
      deepseek_api_key: env['LLM__DEEPSEEK_API_KEY']?.trim() || '',
      deepseek_base_url: env['LLM__DEEPSEEK_BASE_URL']?.trim() || '',
      qwen_api_key: env['LLM__QWEN_API_KEY']?.trim() || '',
      qwen_base_url: env['LLM__QWEN_BASE_URL']?.trim() || '',
      zhipu_api_key: env['LLM__ZHIPU_API_KEY']?.trim() || '',
      zhipu_base_url: env['LLM__ZHIPU_BASE_URL']?.trim() || '',
      minimax_api_key: env['LLM__MINIMAX_API_KEY']?.trim() || '',
      minimax_base_url: env['LLM__MINIMAX_BASE_URL']?.trim() || '',
      opencode_go_api_key:
        env['LLM__OPENCODE_GO_API_KEY']?.trim() || env['OPENCODE_API_KEY']?.trim() || '',
      opencode_go_base_url: env['LLM__OPENCODE_GO_BASE_URL']?.trim() || '',
    },
    i18n: {
      locale: config.locale,
    },
    memory: {
      db_path: config.memory.chromaDataPath,
      backend: config.memory.backend,
      short_term_max_tokens: config.memory.shortTermMaxTokens,
      compress_ratio: config.memory.compressRatio,
      tree_enabled: config.memory.treeEnabled,
      tree_spine_cap_fraction: config.memory.treeSpineCapFraction,
      tree_backfill_max_leaves: config.memory.treeBackfillMaxLeaves,
      tree_backfill_concurrency: config.memory.treeBackfillConcurrency,
      tree_merge_reach_depth: config.memory.treeMergeReachDepth,
      context_budget_warn_threshold: config.memory.contextBudgetWarnThreshold,
      summary_budget_retries: config.memory.summaryBudgetRetries,
      summary_budget_tolerance: config.memory.summaryBudgetTolerance,
      auto_recall_enabled: config.memory.autoRecallEnabled,
      auto_recall_relevance_threshold: config.memory.autoRecallRelevanceThreshold,
      auto_recall_limit: config.memory.autoRecallLimit,
      mem0_llm_provider: config.memory.mem0LlmProvider,
      mem0_llm_model: config.memory.mem0LlmModel,
      mem0_llm_thinking: config.memory.mem0LlmThinking,
      mem0_embedder_model: config.memory.localEmbedModel,
      persona_enabled: config.memory.personaEnabled,
      persona_store_path: config.memory.personaStorePath,
    },
    agent: {
      inbox_dir: env['AGENT__INBOX_DIR']?.trim() || path.join(config.dataDir, 'inbox'),
      outbox_dir: env['AGENT__OUTBOX_DIR']?.trim() || path.join(config.dataDir, 'outbox'),
      desktop_registry_dir:
        env['AGENT__DESKTOP_REGISTRY_DIR']?.trim() || defaultDesktopRegistryDir(config.dataDir),
      identity_dir: env['AGENT__IDENTITY_DIR']?.trim() || path.join(config.dataDir, 'identity'),
      logs_dir: env['AGENT__LOGS_DIR']?.trim() || path.join(config.dataDir, 'logs'),
      interaction_log_rotation_bytes: parseByteSizeEnv(
        env['AGENT__INTERACTION_LOG_ROTATION_BYTES'],
        50 * 1024 * 1024,
      ),
      skills_dir: env['AGENT__SKILLS_DIR']?.trim() || '.coworker/skills',
      palaces_dir: env['AGENT__PALACES_DIR']?.trim() || '.coworker/palaces',
      subconscious_dir: env['AGENT__SUBCONSCIOUS_DIR']?.trim() || '.coworker/subconscious',
      system_prompt_template: config.agent.systemPromptTemplate,
      idle_sleep_seconds: config.agent.idleSleepSeconds,
      inbox_poll_interval: Number(env['AGENT__INBOX_POLL_INTERVAL'] || '2.0') || 2.0,
      inbox_batch_max: config.agent.inboxBatchMax,
      tick: config.agent.tick,
      passive_mode: config.agent.passiveMode,
      paused: config.agent.paused,
      channel_progress_enabled: config.agent.channelProgressEnabled,
      channel_progress_reply_reminder_seconds: config.agent.channelProgressReplyReminderSeconds,
      channel_progress_timeout_seconds: config.agent.channelProgressTimeoutSeconds,
      code_hard_timeout: config.agent.codeHardTimeout,
      image_max_dimension: Number(env['AGENT__IMAGE_MAX_DIMENSION'] || '960') || 960,
      message_time_prefix: config.agent.messageTimePrefix,
      bubble_thinking: parseBoolEnv(env['AGENT__BUBBLE_THINKING'], true),
      bubble_max_concurrent: config.agent.bubbleMaxConcurrent,
      concurrency_hint_window_seconds: config.agent.concurrencyHintWindowSeconds,
      concurrency_hint_threshold: config.agent.concurrencyHintThreshold,
      concurrency_hint_cooldown_seconds: config.agent.concurrencyHintCooldownSeconds,
      bubble_handoff_transparency_participant_matches: parseJsonStringList(
        env['AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES'],
        // Only the stream channel's local-actor rule: which channels are
        // transparent by default is declared on their descriptors.
        ['coworker-desktop:*:local:*'],
      ),
      bubble_handoff_transparency_stream_transports: parseJsonStringList(
        env['AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS'],
        ['websocket', 'sse'],
      ),
      bubble_timeout_resume_seconds: 300,
      subconscious_thinking: parseBoolEnv(env['AGENT__SUBCONSCIOUS_THINKING'], true),
      subconscious_summarize_before_compress: parseBoolEnv(
        env['AGENT__SUBCONSCIOUS_SUMMARIZE_BEFORE_COMPRESS'],
        true,
      ),
      subconscious_max_cycles: Number(env['AGENT__SUBCONSCIOUS_MAX_CYCLES'] || '5') || 5,
    },
    web_search: {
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
    },
    api: {
      host: config.api.host,
      port: config.api.port,
      public_url: config.api.publicUrl,
      communication_token: config.api.communicationToken,
      communication_tokens: { ...config.api.extraCommunicationTokens },
      compat_timeout_seconds: config.api.compatTimeoutSeconds,
      compat_tool_result_fold_chars: config.api.compatToolResultFoldChars,
      cors_origins: [...config.api.corsOrigins],
    },
    relay: {
      enabled: config.relay.enabled,
      url: config.relay.url,
      instance_id: config.relay.instanceId,
      instance_private_key: config.relay.instancePrivateKey,
      relay_public_key: config.relay.relayPublicKey,
      auth_epoch: config.relay.authEpoch,
    },
    tunnel: {
      mode: config.tunnel.mode,
      token: config.tunnel.token,
      public_url: config.tunnel.publicUrl,
      protocol: config.tunnel.protocol,
      binary: config.tunnel.binary,
      quick_allowed_emails: [...config.tunnel.quickAllowedEmails],
    },
    // Legacy channel sections (telegram/wecom/weixin) come from the assembled
    // legacy config bridges, keeping this module free of channel knowledge.
    ...legacyInheritedSections(env),
    plugins: {
      allow_external: config.plugins.allowExternal,
      disabled: [...config.plugins.disabled],
      enabled: [...config.plugins.enabled],
      external: [...config.plugins.external],
      config: deepClone(config.plugins.config),
    },
    channel_access: parseOptionalJsonObject(env['CHANNEL_ACCESS']),
    desktop_updates: {
      // Legacy administrator-token alias retained for older installations.
      // All release/sync/feed updater settings were removed with the desktop app.
      admin_token: env['DESKTOP_UPDATES__ADMIN_TOKEN']?.trim() || '',
    },
    admin: {
      token: adminToken || config.admin.token,
      config_file: config.admin.configFile,
    },
  }
}

export function buildEffectiveConfig(
  config: RuntimeConfig,
  adminToken: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { pluginSectionBridges?: readonly PluginSectionBridge[] },
): { inherited: JsonObject; overrides: JsonObject; effective: JsonObject } {
  const inherited = buildInheritedConfig(config, adminToken, env)
  const overrides = loadAdminOverrides(config.admin.configFile)
  if (isRecord(overrides['memory']) && overrides['memory']['backend'] === 'sqlite') {
    overrides['memory'] = { ...overrides['memory'], backend: 'mem0' }
  }
  const effective = mergeConfigLayers(
    inherited,
    overrides,
    bridgeLayerOptions(options?.pluginSectionBridges),
  )
  if (isRecord(effective['admin'])) {
    effective['admin'] = { ...effective['admin'], config_file: config.admin.configFile }
  }
  return { inherited, overrides, effective }
}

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

function collectOverriddenFields(overrides: JsonObject): string[] {
  const fields: string[] = []
  for (const [section, value] of Object.entries(overrides)) {
    if (!isRecord(value)) {
      fields.push(section)
      continue
    }
    for (const field of Object.keys(value)) {
      fields.push(`${section}.${field}`)
    }
  }
  return fields.sort()
}

export function buildAdminConfigSnapshot(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  adminToken: string,
  options?: {
    pendingRestart?: boolean
    extraSecretPaths?: readonly string[]
    pluginSecretDescriptors?: ReadonlyArray<{ pluginId: string; relPath: string }>
    pluginSectionBridges?: readonly PluginSectionBridge[]
  },
): JsonObject {
  const legacySecretPaths = bridgeSecretPaths(options?.pluginSectionBridges)
  const { overrides, effective } = buildEffectiveConfig(config, adminToken, process.env, {
    pluginSectionBridges: options?.pluginSectionBridges,
  })
  const redactedOverrides = deepClone(overrides)
  // A model ID its provider retired is shown the way start-up replaces it
  // (`migrate_model_configuration`): the value is rewritten when the new
  // configuration starts, and until then the console would offer an ID the
  // instance does not use. The view only reads; nothing is written here.
  const merged = migrateLegacyModelIds(config, effective, { overrides }).effective
  const relOverride = path.relative(process.cwd(), config.admin.configFile).replace(/\\/g, '/')
  const overridePath =
    relOverride && !relOverride.startsWith('..') ? relOverride : config.admin.configFile

  // Reflect live brain/state scalars if runtime changed after startup
  if (isRecord(merged['llm']) && !overrides['llm']) {
    if (runtime.brain.currentProvider && !merged['llm']['default_provider']) {
      merged['llm']['default_provider'] = runtime.brain.currentProvider
    }
    if (runtime.brain.currentModel && !merged['llm']['default_model']) {
      merged['llm']['default_model'] = runtime.brain.currentModel
    }
  }
  if (isRecord(merged['agent'])) {
    if (!('passive_mode' in (isRecord(overrides['agent']) ? overrides['agent'] : {}))) {
      merged['agent']['passive_mode'] = runtime.state.passive_mode
    }
    if (!('paused' in (isRecord(overrides['agent']) ? overrides['agent'] : {}))) {
      merged['agent']['paused'] = runtime.state.paused
    }
    if (!('idle_sleep_seconds' in (isRecord(overrides['agent']) ? overrides['agent'] : {}))) {
      merged['agent']['idle_sleep_seconds'] = runtime.state.idle_sleep_seconds
    }
  }

  const statuses: Record<string, SecretStatus> = {}

  for (const p of TOP_LEVEL_SECRET_PATHS) {
    const val = getPath(merged, p)
    statuses[p] = secretStatus(val)
    if (val !== undefined) setPath(merged, p, '')
  }

  for (const p of options?.extraSecretPaths ?? []) {
    const val = getPath(merged, p)
    if (val !== undefined) {
      statuses[p] = secretStatus(val)
      setPath(merged, p, '')
    }
    if (getPath(redactedOverrides, p) !== undefined) {
      setPath(redactedOverrides, p, '')
    }
  }

  // Mask plugin-declared secrets by exact pluginId key (supporting `*` wildcard
  // segments such as `bots.*.bot_token`) in both `config` and `overrides`.
  redactPluginSecretsInRoot(merged, options?.pluginSecretDescriptors, statuses)
  redactPluginSecretsInRoot(redactedOverrides, options?.pluginSecretDescriptors)
  redactLegacySecrets(merged, legacySecretPaths, statuses)
  redactStandardSecretsInOverrides(redactedOverrides, legacySecretPaths)

  const apiSection = merged['api']
  if (isRecord(apiSection) && isRecord(apiSection['communication_tokens'])) {
    const maskedTokens: Record<string, string> = {}
    for (const [name, tok] of Object.entries(apiSection['communication_tokens'])) {
      statuses[`api.communication_tokens.${name}`] = secretStatus(tok)
      maskedTokens[name] = ''
    }
    apiSection['communication_tokens'] = maskedTokens
  }

  const llmSection = merged['llm']
  const managedList =
    isRecord(llmSection) && Array.isArray(llmSection['managed_providers'])
      ? llmSection['managed_providers'].filter(isRecord)
      : []
  const managedNames = new Set<string>()
  const effectiveProviders: JsonObject[] = []

  managedList.forEach((entry, index) => {
    const name = String(entry['name'] || entry['type'] || '').trim()
    const type = String(entry['type'] || name || 'openai').trim()
    const apiKey = String(entry['api_key'] || '')
    statuses[`llm.managed_providers.${index}.api_key`] = secretStatus(apiKey)
    statuses[`effective_providers.${effectiveProviders.length}.api_key`] = secretStatus(apiKey)
    entry['api_key'] = ''
    if (name) {
      managedNames.add(name)
      effectiveProviders.push({
        name,
        type,
        api_key: '',
        base_url: String(entry['base_url'] || ''),
        default_model: String(entry['default_model'] || ''),
        model_capabilities: Array.isArray(entry['model_capabilities'])
          ? entry['model_capabilities']
          : [],
        managed: true,
      })
    }
  })

  const externalSpecs = new Map(
    loadExternalProviders(process.env, config.llm.providersFile).map((s) => [s.name, s]),
  )
  const seenEffective = new Set(managedNames)
  for (const spec of externalSpecs.values()) {
    if (seenEffective.has(spec.name)) continue
    seenEffective.add(spec.name)
    statuses[`effective_providers.${effectiveProviders.length}.api_key`] = secretStatus(spec.apiKey)
    effectiveProviders.push({
      name: spec.name,
      type: spec.type,
      api_key: '',
      base_url: spec.baseUrl,
      default_model: spec.defaultModel,
      model_capabilities: [],
      managed: false,
    })
  }
  for (const name of runtime.brain.listProviders()) {
    if (seenEffective.has(name)) continue
    seenEffective.add(name)
    statuses[`effective_providers.${effectiveProviders.length}.api_key`] = secretStatus(
      config.llm.apiKey,
    )
    effectiveProviders.push({
      name,
      type: name,
      api_key: '',
      base_url: config.llm.baseUrl || '',
      default_model: config.llm.defaultModel || '',
      model_capabilities: [],
      managed: false,
    })
  }

  return {
    config: merged,
    overrides: redactedOverrides,
    effective_providers: effectiveProviders,
    provider_types: listSupportedProviderTypes({ includeModels: false }),
    secret_status: statuses,
    overridden_fields: collectOverriddenFields(overrides),
    hot_reloadable: [
      ...new Set([
        ...HOT_RELOADABLE_PATHS,
        ...(options?.pluginSectionBridges ?? []).flatMap((bridge) => [...bridge.triggers]),
      ]),
    ].sort(),
    override_path: overridePath,
    pending_restart: Boolean(options?.pendingRestart ?? runtime.state.restart_requested),
    sources: {
      base: '.env / environment',
      providers: config.llm.providersFile,
      override: overridePath,
    },
  }
}

/**
 * Assembly-injected bridge from a legacy admin-config surface onto one plugin's
 * SDK v2 configuration. Keeps `adminConfigSnapshot` free of concrete plugin
 * imports: the mapping functions live with their plugins and are wired by the
 * server assembly (`cli.ts`).
 */
export interface PluginSectionBridge {
  /** Target plugin id the mapped config is applied to. */
  readonly pluginId: string
  /** Changed config paths (exact or `.`-prefixed) that trigger this bridge. */
  readonly triggers: readonly string[]
  /** Label reported in `applied_now`; defaults to the first trigger. */
  readonly label?: string
  /** Maps the desired effective config onto the plugin's SDK v2 config. */
  readonly map: (desiredEffective: JsonObject) => Record<string, unknown>
  /** Config-root map paths (e.g. `wecom.bots`) replaced as whole tables. */
  readonly atomicMapPaths?: readonly string[]
  /**
   * Config-root secret paths (e.g. `wecom.bots.*.secret`) owned by the legacy
   * section: writable as plain secrets, redacted in snapshots, and restored
   * from overrides when an edit submits a masked-empty value.
   */
  readonly secretRelPaths?: readonly string[]
  /** Legacy section reconciler run when the override layer touched `section`. */
  readonly layerReconciler?: ConfigLayerReconciler
  /** Top-level config groups this bridge manages (for `managed_config_groups`). */
  readonly managedSections?: readonly string[]
}

export interface AdminConfigHotHooks {
  liveConfig?: RuntimeConfig
  adminToken?: string
  tokens?: CommunicationTokenRegistry
  channels?: ChannelRegistry
  bubbles?: BubbleManager
  progressCoordinator?: ChannelProgressCoordinator
  onWebSearchChange?: (
    next: WebSearchProviderConfig,
  ) => ConfigApplyResult | void | Promise<ConfigApplyResult | void>
  /** Plugin id owning the web-search config; enables result reporting. */
  webSearchPluginId?: string
  onModelPricesChange?: (prices: ModelPriceSpec[]) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
  onPluginConfigChange?: (
    pluginId: string,
    next: Record<string, unknown>,
  ) => Promise<ConfigApplyResult | void> | ConfigApplyResult | void
  /** Legacy section -> plugin config bridges applied on hot patches. */
  pluginSectionBridges?: readonly PluginSectionBridge[]
  onAdminConfigPatched?: (event: AdminConfigPatchedEvent) => void
  pluginSecretDescriptors?: ReadonlyArray<{ pluginId: string; relPath: string }>
  /** Root-relative plugin atomic map paths (`plugins.config.<id>.<path>`). */
  pluginAtomicConfigPaths?: readonly string[]
  /** Plugin-declared `atomicConfigPaths` tables, resolved per plugin object. */
  pluginAtomicConfigDescriptors?: ReadonlyArray<{ pluginId: string; relPath: string }>
  /** Ids of registered plugins, enabling plugin-path `clear_overrides`. */
  pluginConfigIds?: ReadonlySet<string>
  onRestartReasons?: (reasons: string[]) => void
  /** Whether an earlier patch is still waiting for a restart. */
  pendingRestart?: boolean
}

/**
 * Rejected admin configuration update. `status` mirrors the HTTP status Python's
 * `ConfigUpdateError` carries and `detail` is the response body.
 */
export class AdminConfigError extends Error {
  constructor(
    readonly status: 400 | 409 | 422 | 500,
    readonly detail: unknown,
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail))
    this.name = 'AdminConfigError'
  }
}

export const EXTRA_TOKEN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
export const RESERVED_EXTRA_TOKEN_NAMES = new Set(['api', 'control'])

const MANAGED_PROVIDER_SECRET_RE = /^llm\.managed_providers\.\d+\.api_key$/
const COMMUNICATION_EXTRA_SECRET_RE = /^api\.communication_tokens\.([a-z][a-z0-9_-]{0,31})$/

/**
 * A secret path template's `*` matches one safe key segment: a single-part
 * name a human typed, not another dotted path or something exotic.
 */
const SECRET_WILDCARD_SEGMENT = /^[a-zA-Z0-9_-]{1,64}$/

function secretTemplateMatches(template: readonly string[], concrete: readonly string[]): boolean {
  if (template.length !== concrete.length) return false
  return template.every((part, i) =>
    part === '*' ? SECRET_WILDCARD_SEGMENT.test(concrete[i]!) : part === concrete[i],
  )
}

type WritableSecretKind = 'plain' | 'extra_token'

/** Input describing who owns which secret paths (bridges + plugin manifests). */
export interface WritableSecretContext {
  /** Config-root wildcard secret paths owned by the legacy bridges. */
  legacySecretPaths?: readonly string[]
  /** Plugin-declared `secretConfigPaths` under `plugins.config.<id>`. */
  pluginSecretDescriptors?: ReadonlyArray<{ pluginId: string; relPath: string }>
}

/**
 * Classify a `secrets` key; `null` means the path is not a writable secret.
 * Legacy bridge paths and plugin `secretConfigPaths` templates (with `*`
 * matching one segment) are writable as plain secrets, so an external channel
 * plugin can manage multi-instance credentials through `plugins.config.<id>`.
 */
function writableSecretKind(
  secretPath: string,
  context?: WritableSecretContext,
): WritableSecretKind | null {
  if (TOP_LEVEL_SECRET_PATHS.some((p) => p === secretPath)) return 'plain'
  if (MANAGED_PROVIDER_SECRET_RE.test(secretPath)) return 'plain'
  if (COMMUNICATION_EXTRA_SECRET_RE.test(secretPath)) return 'extra_token'
  const parts = secretPath.split('.')
  for (const template of context?.legacySecretPaths ?? []) {
    if (secretTemplateMatches(template.split('.'), parts)) return 'plain'
  }
  // Plugin-declared `secretConfigPaths` under `plugins.config.<id>`: matched
  // per descriptor (never by splitting the whole path), so dotted plugin ids
  // (`com.acme.alpha`) keep working.
  const pluginPrefix = 'plugins.config.'
  if (secretPath.startsWith(pluginPrefix)) {
    const rest = secretPath.slice(pluginPrefix.length)
    for (const descriptor of context?.pluginSecretDescriptors ?? []) {
      const relPrefix = `${descriptor.pluginId}.`
      if (!rest.startsWith(relPrefix)) continue
      const rel = rest.slice(relPrefix.length)
      if (secretTemplateMatches(descriptor.relPath.split('.'), rel.split('.'))) return 'plain'
    }
  }
  return null
}

/**
 * Python `_config_field_exists`: only real schema paths can be cleared. Beyond
 * the two-part sections, `plugins.config.<pluginId>` and
 * `plugins.config.<pluginId>.<relPath>` are clearable when the plugin is
 * registered (clearing its whole config or one field's override value). The
 * plugin id is matched per registered id, so dotted ids keep working.
 */
function configFieldExists(
  inherited: JsonObject,
  dotPath: string,
  pluginConfigIds?: ReadonlySet<string>,
): boolean {
  const pluginPrefix = 'plugins.config.'
  if (dotPath.startsWith(pluginPrefix)) {
    const rest = dotPath.slice(pluginPrefix.length)
    if (!rest) return false
    for (const pluginId of pluginConfigIds ?? []) {
      if (rest === pluginId || rest.startsWith(`${pluginId}.`)) return true
    }
    return false
  }
  const parts = dotPath.split('.')
  if (parts.length !== 2) return false
  const [section, fieldName] = parts as [string, string]
  if (section === 'channel_access') return Boolean(fieldName.trim())
  const sectionData = inherited[section]
  return isRecord(sectionData) && fieldName in sectionData
}

/** Layer options assembled from the core-fixed paths plus the legacy bridges. */
function bridgeLayerOptions(bridges?: readonly PluginSectionBridge[]): ConfigLayerOptions {
  const atomicMapPaths = new Set(CORE_ATOMIC_MAP_PATHS)
  const reconcilers: ConfigLayerReconciler[] = []
  for (const bridge of bridges ?? []) {
    for (const p of bridge.atomicMapPaths ?? []) atomicMapPaths.add(p)
    if (bridge.layerReconciler) reconcilers.push(bridge.layerReconciler)
  }
  return { atomicMapPaths, reconcilers }
}

/** Secret paths declared by the legacy bridges (config-root relative). */
function bridgeSecretPaths(bridges?: readonly PluginSectionBridge[]): string[] {
  const out: string[] = []
  for (const bridge of bridges ?? []) {
    for (const p of bridge.secretRelPaths ?? []) out.push(p)
  }
  return out
}

/** Whether a changed path is hot-applied: static list, bridges, or generic tails. */
function isHotPath(p: string, bridges?: readonly PluginSectionBridge[]): boolean {
  if (HOT_RELOADABLE_PATHS.includes(p)) return true
  if (
    p === 'web_search' ||
    p.startsWith('web_search.') ||
    p === 'channel_access' ||
    p.startsWith('channel_access.') ||
    p === 'api.communication_tokens' ||
    p.startsWith('api.communication_tokens.') ||
    p.startsWith('llm.managed_providers') ||
    p.startsWith('llm.model_prices') ||
    p === 'plugins.config' ||
    p.startsWith('plugins.config.')
  ) {
    return true
  }
  for (const bridge of bridges ?? []) {
    for (const trigger of bridge.triggers) {
      if (p === trigger || p.startsWith(`${trigger}.`)) return true
    }
  }
  return false
}

function sanitizeIncomingChanges(
  rawChanges: JsonObject,
  currentOverrides: JsonObject,
  pluginSecretDescriptors?: ReadonlyArray<{ pluginId: string; relPath: string }>,
  legacySecretPaths: readonly string[] = [],
): JsonObject {
  const safeChanges = deepClone(rawChanges)

  // Strip empty masked values on top-level secrets so inherited or stored secrets aren't wiped
  for (const p of TOP_LEVEL_SECRET_PATHS) {
    const val = getPath(safeChanges, p)
    if (val === '' || val === null) {
      deletePath(safeChanges, p)
    }
  }

  // Strip masked empty communication_tokens and restore override-owned secrets
  const changedExtraTokens = getPath(safeChanges, 'api.communication_tokens')
  const prevExtraTokens = getPath(currentOverrides, 'api.communication_tokens')
  if (isRecord(changedExtraTokens)) {
    for (const [k, v] of Object.entries(changedExtraTokens)) {
      const str = typeof v === 'string' ? v.trim() : ''
      if (!str) {
        if (
          isRecord(prevExtraTokens) &&
          typeof prevExtraTokens[k] === 'string' &&
          prevExtraTokens[k]
        ) {
          changedExtraTokens[k] = prevExtraTokens[k]
        } else {
          delete changedExtraTokens[k]
        }
      }
    }
  }

  // Preserve managed provider API keys when frontend submits masked empty api_key
  const prevProviders =
    isRecord(currentOverrides['llm']) && Array.isArray(currentOverrides['llm']['managed_providers'])
      ? currentOverrides['llm']['managed_providers'].filter(isRecord)
      : []
  const prevKeyByName = new Map<string, string>()
  for (const p of prevProviders) {
    const n = String(p['name'] || '').trim()
    const k = String(p['api_key'] || '').trim()
    if (n && k) prevKeyByName.set(n, k)
  }
  if (isRecord(safeChanges['llm']) && Array.isArray(safeChanges['llm']['managed_providers'])) {
    for (const entry of safeChanges['llm']['managed_providers']) {
      if (!isRecord(entry)) continue
      const n = String(entry['name'] || '').trim()
      if (!String(entry['api_key'] || '').trim() && n && prevKeyByName.has(n)) {
        entry['api_key'] = prevKeyByName.get(n)
      }
    }
  }

  // Legacy-bridge secrets (root-relative wildcard templates; segment ids never
  // contain dots): strip masked empty strings and restore override-owned values.
  restoreOverrideOwnedSecrets(safeChanges, currentOverrides, legacySecretPaths)
  // Plugin-declared secretConfigPaths: strip masked empty strings and preserve
  // override-owned secrets so editing sibling fields never wipes stored
  // credentials. Resolved per plugin object (never by splitting the full root
  // path), so dotted plugin ids (`com.acme.alpha`) keep working.
  if (pluginSecretDescriptors && pluginSecretDescriptors.length > 0) {
    const changedPlugins = isRecord(safeChanges['plugins']) ? safeChanges['plugins'] : undefined
    const changedPluginConfigs =
      changedPlugins && isRecord(changedPlugins['config']) ? changedPlugins['config'] : undefined
    const prevPlugins = isRecord(currentOverrides['plugins'])
      ? currentOverrides['plugins']
      : undefined
    const prevPluginConfigs =
      prevPlugins && isRecord(prevPlugins['config']) ? prevPlugins['config'] : undefined
    if (changedPluginConfigs) {
      for (const { pluginId, relPath } of pluginSecretDescriptors) {
        const incomingPluginCfg = changedPluginConfigs[pluginId]
        if (!isRecord(incomingPluginCfg)) continue
        const prevPluginCfg = prevPluginConfigs?.[pluginId]
        const concretePaths = relPath.includes('*')
          ? expandWildcardPath(incomingPluginCfg, relPath.split('.'))
          : [relPath]
        for (const concretePath of concretePaths) {
          const incomingVal = getPath(incomingPluginCfg, concretePath)
          if (incomingVal === '' || incomingVal === null) {
            const prevVal = isRecord(prevPluginCfg)
              ? getPath(prevPluginCfg, concretePath)
              : undefined
            if (typeof prevVal === 'string' && prevVal.trim()) {
              setPath(incomingPluginCfg, concretePath, prevVal)
            } else {
              deletePath(incomingPluginCfg, concretePath)
            }
          }
        }
      }
    }
  }

  return safeChanges
}

/**
 * Strips masked-empty values under secret templates and restores the value
 * already stored in the overrides document (never from the inherited env).
 */
function restoreOverrideOwnedSecrets(
  changes: JsonObject,
  currentOverrides: JsonObject,
  templates: readonly string[],
): void {
  for (const template of templates) {
    const concretePaths = template.includes('*')
      ? expandWildcardPath(changes, template.split('.'))
      : [template]
    for (const p of concretePaths) {
      const incoming = getPath(changes, p)
      if (incoming === '' || incoming === null) {
        const prev = getPath(currentOverrides, p)
        if (typeof prev === 'string' && prev.trim()) {
          setPath(changes, p, prev)
        } else {
          deletePath(changes, p)
        }
      }
    }
  }
}

const PLUGIN_CONFIG_PREFIX = 'plugins.config.'

/** Resolves `plugins.config` inside a changes document without dot-splitting ids. */
function pluginConfigSection(doc: JsonObject): Record<string, unknown> | undefined {
  const plugins = doc['plugins']
  const config = isRecord(plugins) ? plugins['config'] : undefined
  return isRecord(config) ? config : undefined
}

/**
 * Clears `plugins.config.<pluginId>` or `plugins.config.<pluginId>.<field>`
 * from the overrides document. The plugin id is matched per registered id, so
 * dotted plugin ids keep working.
 */
function clearPluginConfigOverride(
  next: JsonObject,
  clearPath: string,
  pluginConfigIds?: ReadonlySet<string>,
): void {
  const rest = clearPath.slice(PLUGIN_CONFIG_PREFIX.length)
  const pluginConfig = pluginConfigSection(next)
  if (!pluginConfig) return
  for (const pluginId of pluginConfigIds ?? []) {
    if (rest === pluginId) {
      delete pluginConfig[pluginId]
      return
    }
    if (rest.startsWith(`${pluginId}.`)) {
      const pluginDoc = pluginConfig[pluginId]
      if (isRecord(pluginDoc)) {
        deletePath(pluginDoc, rest.slice(pluginId.length + 1))
      }
      return
    }
  }
}

/**
 * Replaces plugin-declared `atomicConfigPaths` tables as whole maps: the
 * incoming table wins over the stored one, so removed entries are deleted.
 * Resolved per plugin object so dotted plugin ids keep working.
 */
function replacePluginAtomicMaps(
  changes: JsonObject,
  next: JsonObject,
  descriptors: ReadonlyArray<{ pluginId: string; relPath: string }>,
): void {
  if (descriptors.length === 0) return
  const changedConfigs = pluginConfigSection(changes)
  const nextConfigs = pluginConfigSection(next)
  if (!changedConfigs || !nextConfigs) return
  for (const { pluginId, relPath } of descriptors) {
    const incoming = changedConfigs[pluginId]
    if (!isRecord(incoming)) continue
    const incomingTable = getPath(incoming, relPath)
    if (!isRecord(incomingTable)) continue
    const stored = isRecord(nextConfigs[pluginId]) ? nextConfigs[pluginId] : undefined
    if (!stored) continue
    setPath(stored, relPath, deepClone(incomingTable))
    deletePath(incoming, relPath)
  }
}

/**
 * Writes one `plugins.config.<pluginId>.<rel>` secret value. The plugin id is
 * resolved against the declared secret descriptors (never by dot-splitting the
 * whole path), so dotted plugin ids keep working.
 */
function writePluginConfigValue(
  next: JsonObject,
  secretPath: string,
  descriptors: ReadonlyArray<{ pluginId: string; relPath: string }>,
  val: string,
): void {
  const rest = secretPath.slice(PLUGIN_CONFIG_PREFIX.length)
  let target: { pluginId: string; rel: string } | null = null
  for (const descriptor of descriptors) {
    if (!rest.startsWith(`${descriptor.pluginId}.`)) continue
    const rel = rest.slice(descriptor.pluginId.length + 1)
    if (secretTemplateMatches(descriptor.relPath.split('.'), rel.split('.'))) {
      target = { pluginId: descriptor.pluginId, rel }
      break
    }
  }
  if (!target) return
  // Ensure the `plugins.config` intermediates and the plugin object itself
  // (per id, never via dot-splitting the whole root path).
  if (!isRecord(next['plugins'])) next['plugins'] = {}
  const plugins = next['plugins'] as JsonObject
  if (!isRecord(plugins['config'])) plugins['config'] = {}
  const config = plugins['config'] as JsonObject
  if (!isRecord(config[target.pluginId])) config[target.pluginId] = {}
  const pluginDoc = config[target.pluginId] as JsonObject
  setPath(pluginDoc, target.rel, val)
}

interface AdminConfigPatchResult {
  saved: boolean
  overrides: JsonObject
  pending_restart: boolean
  applied_now: string[]
  requires_restart: string[]
  plugin_results?: Record<string, ConfigApplyResult>
}

/** Per-config-file async serialization queue preventing concurrent PATCH lost updates. */
const adminConfigPatchChains = new Map<string, Promise<void>>()

function runSerializedConfigPatch<T>(configFile: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(configFile)
  const prev = adminConfigPatchChains.get(key) ?? Promise.resolve()
  const next = prev.then(task, task)
  const cleanup = next.then(
    () => undefined,
    () => undefined,
  )
  adminConfigPatchChains.set(key, cleanup)
  void cleanup.finally(() => {
    if (adminConfigPatchChains.get(key) === cleanup) {
      adminConfigPatchChains.delete(key)
    }
  })
  return next
}

/**
 * Validate, hot-apply, and only then persist an admin configuration update.
 *
 * Concurrent PATCHes against the same config file are serialized so an older
 * request can never overwrite a newer request's persisted snapshot.
 * Rejections carry the HTTP status Python's `ConfigUpdateError` uses. A failure
 * while applying the new values to the running process is reported as 400 and
 * leaves `admin_config.json` untouched.
 */
export async function applyAdminConfigPatch(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  body: Record<string, unknown>,
  hooks: AdminConfigHotHooks = {},
): Promise<AdminConfigPatchResult> {
  return runSerializedConfigPatch(config.admin.configFile, async () => {
    try {
      return await patchAdminConfig(config, runtime, body, hooks)
    } catch (err) {
      if (err instanceof AdminConfigError) throw err
      throw new AdminConfigError(
        400,
        tr('api.admin.runtime_apply_failed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  })
}

/** A validated and merged configuration update that is neither applied nor written yet. */
export interface PreparedAdminConfigPatch {
  inherited: JsonObject
  /** Merged override layers after the update. */
  overrides: JsonObject
  beforeEffective: JsonObject
  desiredEffective: JsonObject
  changedPaths: Set<string>
  /** The sparse override document that persisting the update would write. */
  sparse: JsonObject
}

/**
 * Validate and merge a configuration update without touching the running process
 * or `admin_config.json`. Used by first-run bootstrap, which only persists the
 * configuration and then restarts, the way Python's `prepare_overrides` does.
 */
export async function prepareAdminConfigPatch(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  body: Record<string, unknown>,
  hooks: AdminConfigHotHooks,
): Promise<PreparedAdminConfigPatch> {
  // Keep inherited.admin.token strictly from env/config (not loaded admin_config.json)
  // so sparseAdminOverrides never strips admin.token persisted in admin_config.json.
  const inherited = buildInheritedConfig(config, '')
  const current = loadAdminOverrides(config.admin.configFile)
  if (isRecord(current['memory']) && current['memory']['backend'] === 'sqlite') {
    current['memory'] = { ...current['memory'], backend: 'mem0' }
  }
  const layerOptions = bridgeLayerOptions(hooks.pluginSectionBridges)
  const legacySecretPaths = bridgeSecretPaths(hooks.pluginSectionBridges)
  // Dot-path atomic maps (core-fixed + legacy bridges); plugin-declared tables
  // are resolved per plugin object by `replacePluginAtomicMaps`.
  const atomicMapPaths = new Set(layerOptions.atomicMapPaths)
  const beforeEffective = mergeConfigLayers(inherited, current, layerOptions)

  // A restart is already pending and no model is available to serve it: refuse
  // further edits until the process has actually been restarted.
  if (hooks.pendingRestart && runtime.brain.listProviders().length === 0) {
    throw new AdminConfigError(409, tr('api.admin.already_initialized'))
  }

  const rawChanges: JsonObject = isRecord(body['changes'])
    ? deepClone(body['changes'])
    : !('changes' in body) && !('secrets' in body) && !('clear_overrides' in body)
      ? deepClone(body)
      : {}
  if (body['secrets'] !== undefined && !isRecord(body['secrets'])) {
    throw new AdminConfigError(422, tr('api.admin.secrets_invalid'))
  }
  const secrets: Record<string, unknown> = isRecord(body['secrets']) ? body['secrets'] : {}
  // Kept verbatim (empty strings included) so every requested path is validated below.
  const clearOverrides: string[] = Array.isArray(body['clear_overrides'])
    ? body['clear_overrides'].map((v) => String(v))
    : []

  // Secrets are typed `dict[str, str | None]`: anything else is a validation
  // error, and must never be coerced to "" (which would silently clear it).
  const secretContext: WritableSecretContext = {
    legacySecretPaths,
    pluginSecretDescriptors: hooks.pluginSecretDescriptors,
  }
  for (const [secretPath, value] of Object.entries(secrets)) {
    if (value !== null && typeof value !== 'string') {
      throw new AdminConfigError(422, tr('api.admin.secret_value_invalid', { path: secretPath }))
    }
    const kind = writableSecretKind(secretPath, secretContext)
    if (!kind) {
      throw new AdminConfigError(400, tr('api.admin.secret_not_writable', { path: secretPath }))
    }
    if (kind === 'extra_token') {
      const name = COMMUNICATION_EXTRA_SECRET_RE.exec(secretPath)![1]!
      if (RESERVED_EXTRA_TOKEN_NAMES.has(name)) {
        throw new AdminConfigError(400, tr('config.api.token_name_reserved', { name }))
      }
    }
  }
  for (const clearPath of clearOverrides) {
    if (!configFieldExists(inherited, clearPath, hooks.pluginConfigIds)) {
      throw new AdminConfigError(
        400,
        tr('api.admin.config_field_not_clearable', { path: clearPath }),
      )
    }
  }

  const safeChanges = sanitizeIncomingChanges(
    rawChanges,
    current,
    hooks.pluginSecretDescriptors,
    legacySecretPaths,
  )
  let next = deepClone(current)
  for (const clearPath of clearOverrides) {
    if (clearPath.startsWith(PLUGIN_CONFIG_PREFIX)) {
      clearPluginConfigOverride(next, clearPath, hooks.pluginConfigIds)
    } else {
      deletePath(next, clearPath)
    }
  }
  // Replace whole atomic maps rather than deep-merging so removed entries are
  // deleted: the core-fixed tables and the legacy bridges' bot maps (dot
  // paths), then every plugin-declared `atomicConfigPaths` table resolved per
  // plugin object so dotted plugin ids keep working.
  const replaceAtomicMap = (dotPath: string) => {
    const incoming = getPath(safeChanges, dotPath)
    if (isRecord(incoming)) {
      setPath(next, dotPath, deepClone(incoming))
      deletePath(safeChanges, dotPath)
    }
  }
  for (const dotPath of atomicMapPaths) {
    replaceAtomicMap(dotPath)
  }
  replacePluginAtomicMaps(safeChanges, next, hooks.pluginAtomicConfigDescriptors ?? [])

  next = mergeConfigLayers(next, safeChanges, layerOptions)

  for (const [secretPath, rawVal] of Object.entries(secrets)) {
    const val = typeof rawVal === 'string' ? rawVal.trim() : ''
    const kind = writableSecretKind(secretPath, secretContext)!
    if (kind === 'extra_token') {
      if (val) setPath(next, secretPath, val)
      else deletePath(next, secretPath)
    } else if (secretPath.startsWith(PLUGIN_CONFIG_PREFIX)) {
      // Resolved per plugin object: the full path must never be dot-split,
      // or dotted plugin ids (`com.acme.alpha`) would land in the wrong place.
      writePluginConfigValue(next, secretPath, hooks.pluginSecretDescriptors ?? [], val)
    } else {
      setPath(next, secretPath, val)
    }
  }

  const desiredEffective = mergeConfigLayers(inherited, next, layerOptions)
  const desiredAgentCheck = isRecord(desiredEffective['agent']) ? desiredEffective['agent'] : {}
  if (typeof desiredAgentCheck['system_prompt_template'] === 'string') {
    try {
      validateSystemPromptTemplate(desiredAgentCheck['system_prompt_template'])
    } catch (err) {
      throw new AdminConfigError(422, err instanceof Error ? err.message : String(err))
    }
  }
  const desiredMemoryCheck = isRecord(desiredEffective['memory']) ? desiredEffective['memory'] : {}
  if (desiredMemoryCheck['backend'] !== undefined) {
    const backendVal = String(desiredMemoryCheck['backend']).trim()
    if (backendVal !== 'mem0' && backendVal !== 'file') {
      throw new AdminConfigError(
        422,
        `Invalid memory.backend: ${backendVal}. Expected "mem0" or "file".`,
      )
    }
    desiredMemoryCheck['backend'] = backendVal
  }

  const changedPaths = collectChangedPaths(beforeEffective, desiredEffective)

  // Whole-map plugin tables survive sparsification too (colon-style plugin ids
  // split cleanly on dots; dotted ids keep their sub-maps via merge parity).
  const sparseAtomicPaths = new Set(atomicMapPaths)
  for (const { pluginId, relPath } of hooks.pluginAtomicConfigDescriptors ?? []) {
    sparseAtomicPaths.add(`plugins.config.${pluginId}.${relPath}`)
  }

  return {
    inherited,
    overrides: next,
    beforeEffective,
    desiredEffective,
    changedPaths,
    sparse: sparseAdminOverrides(next, inherited, sparseAtomicPaths),
  }
}

async function patchAdminConfig(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  body: Record<string, unknown>,
  hooks: AdminConfigHotHooks,
): Promise<AdminConfigPatchResult> {
  const { beforeEffective, desiredEffective, changedPaths, sparse } = await prepareAdminConfigPatch(
    config,
    runtime,
    body,
    hooks,
  )
  const appliedNow: string[] = []
  const restartReasons = new Set<string>()

  for (const p of changedPaths) {
    if (!isHotPath(p, hooks.pluginSectionBridges)) {
      restartReasons.add(p)
    }
  }

  // 1) LLM hot-reload: max_tokens, model_prices & managed_providers
  const desiredLlm = isRecord(desiredEffective['llm']) ? desiredEffective['llm'] : {}
  if (changedPaths.has('llm.max_tokens') && typeof desiredLlm['max_tokens'] === 'number') {
    runtime.brain.setMaxTokens(desiredLlm['max_tokens'])
    appliedNow.push('llm.max_tokens')
  }
  if (
    changedPaths.has('llm.model_prices') ||
    [...changedPaths].some((p) => p.startsWith('llm.model_prices.'))
  ) {
    const prices = parseModelPrices(desiredLlm['model_prices'])
    runtime.usageStats?.setModelPrices(prices)
    hooks.onModelPricesChange?.(prices)
    appliedNow.push('llm.model_prices')
  }
  if ([...changedPaths].some((p) => p.startsWith('llm.managed_providers'))) {
    const beforeManaged =
      isRecord(beforeEffective['llm']) && Array.isArray(beforeEffective['llm']['managed_providers'])
        ? beforeEffective['llm']['managed_providers'].filter(isRecord)
        : []
    const desiredManaged = Array.isArray(desiredLlm['managed_providers'])
      ? desiredLlm['managed_providers'].filter(isRecord)
      : []

    const beforeByName = new Map(
      beforeManaged.map((p) => [String(p['name'] || p['type'] || '').trim(), p] as const),
    )
    const desiredByName = new Map(
      desiredManaged.map((p) => [String(p['name'] || p['type'] || '').trim(), p] as const),
    )

    for (const [name, spec] of desiredByName.entries()) {
      if (!name) continue
      const prevSpec = beforeByName.get(name)
      if (deepEqual(prevSpec, spec)) continue
      const type = String(spec['type'] || name).trim()
      const apiKey = String(spec['api_key'] || '').trim()
      const baseUrl = String(spec['base_url'] || '').trim() || undefined
      // Resolved the way the start-up resolves it.
      const defaultModel =
        String(spec['default_model'] || desiredLlm['default_model'] || '').trim() ||
        defaultModelForType(type)
      if (apiKey) {
        runtime.brain.upsertProvider(
          createLLMProvider({
            name,
            type,
            apiKey,
            baseUrl,
            defaultModel,
            modelCapabilities: parseModelCapabilities(spec['model_capabilities']),
          }),
        )
      }
    }
    for (const prevName of beforeByName.keys()) {
      if (prevName && !desiredByName.has(prevName)) {
        restartReasons.add('llm.managed_providers.removed')
      }
    }
    appliedNow.push('llm.managed_providers')
  }

  // 2) Agent scalar hot-reload
  const desiredAgent = isRecord(desiredEffective['agent']) ? desiredEffective['agent'] : {}
  if (changedPaths.has('agent.passive_mode') && typeof desiredAgent['passive_mode'] === 'boolean') {
    runtime.state.passive_mode = desiredAgent['passive_mode']
    appliedNow.push('agent.passive_mode')
  }
  if (
    changedPaths.has('agent.idle_sleep_seconds') &&
    typeof desiredAgent['idle_sleep_seconds'] === 'number'
  ) {
    runtime.state.idle_sleep_seconds = desiredAgent['idle_sleep_seconds']
    appliedNow.push('agent.idle_sleep_seconds')
  }
  if (changedPaths.has('agent.paused') && typeof desiredAgent['paused'] === 'boolean') {
    if (desiredAgent['paused']) runtime.pause()
    else runtime.resume()
    appliedNow.push('agent.paused')
  }
  if (
    changedPaths.has('agent.inbox_batch_max') &&
    typeof desiredAgent['inbox_batch_max'] === 'number'
  ) {
    runtime.updateHotConfig({ inboxBatchMax: desiredAgent['inbox_batch_max'] })
    appliedNow.push('agent.inbox_batch_max')
  }
  if (
    changedPaths.has('agent.message_time_prefix') &&
    typeof desiredAgent['message_time_prefix'] === 'boolean'
  ) {
    runtime.brain.messageTimePrefix = desiredAgent['message_time_prefix']
    appliedNow.push('agent.message_time_prefix')
  }
  if (
    changedPaths.has('agent.channel_progress_enabled') &&
    typeof desiredAgent['channel_progress_enabled'] === 'boolean'
  ) {
    const enabled = desiredAgent['channel_progress_enabled']
    runtime.systemPromptBuilder?.setChannelProgressEnabled(enabled)
    runtime.refreshSystemPrompt()
    const coordinator = hooks.progressCoordinator ?? hooks.channels?.progress
    coordinator?.configure({ enabled })
    appliedNow.push('agent.channel_progress_enabled')
  }
  if (
    changedPaths.has('agent.channel_progress_reply_reminder_seconds') &&
    typeof desiredAgent['channel_progress_reply_reminder_seconds'] === 'number'
  ) {
    const coordinator = hooks.progressCoordinator ?? hooks.channels?.progress
    coordinator?.configure({
      replyReminderSeconds: desiredAgent['channel_progress_reply_reminder_seconds'],
    })
    appliedNow.push('agent.channel_progress_reply_reminder_seconds')
  }
  if (
    changedPaths.has('agent.channel_progress_timeout_seconds') &&
    typeof desiredAgent['channel_progress_timeout_seconds'] === 'number'
  ) {
    const coordinator = hooks.progressCoordinator ?? hooks.channels?.progress
    coordinator?.configure({
      timeoutSeconds: desiredAgent['channel_progress_timeout_seconds'],
    })
    appliedNow.push('agent.channel_progress_timeout_seconds')
  }
  if (
    changedPaths.has('agent.bubble_max_concurrent') &&
    typeof desiredAgent['bubble_max_concurrent'] === 'number'
  ) {
    hooks.bubbles?.setMaxConcurrent(desiredAgent['bubble_max_concurrent'])
    runtime.bubbles?.setMaxConcurrent(desiredAgent['bubble_max_concurrent'])
    appliedNow.push('agent.bubble_max_concurrent')
  }
  if (
    changedPaths.has('agent.bubble_timeout_resume_seconds') &&
    typeof desiredAgent['bubble_timeout_resume_seconds'] === 'number'
  ) {
    hooks.bubbles?.setTimeoutResumeSeconds(desiredAgent['bubble_timeout_resume_seconds'])
    runtime.bubbles?.setTimeoutResumeSeconds(desiredAgent['bubble_timeout_resume_seconds'])
    appliedNow.push('agent.bubble_timeout_resume_seconds')
  }
  if (
    changedPaths.has('agent.bubble_thinking') &&
    typeof desiredAgent['bubble_thinking'] === 'boolean'
  ) {
    hooks.onBubbleThinkingChange?.(desiredAgent['bubble_thinking'])
    appliedNow.push('agent.bubble_thinking')
  }
  if (
    changedPaths.has('agent.subconscious_thinking') &&
    typeof desiredAgent['subconscious_thinking'] === 'boolean'
  ) {
    runtime.subconscious?.updateConfig({ thinking: desiredAgent['subconscious_thinking'] })
    appliedNow.push('agent.subconscious_thinking')
  }
  if (
    changedPaths.has('agent.subconscious_summarize_before_compress') &&
    typeof desiredAgent['subconscious_summarize_before_compress'] === 'boolean'
  ) {
    runtime.subconscious?.updateConfig({
      summarizeBeforeCompress: desiredAgent['subconscious_summarize_before_compress'],
    })
    appliedNow.push('agent.subconscious_summarize_before_compress')
  }
  if (
    changedPaths.has('agent.subconscious_max_cycles') &&
    typeof desiredAgent['subconscious_max_cycles'] === 'number'
  ) {
    runtime.subconscious?.updateConfig({ maxCycles: desiredAgent['subconscious_max_cycles'] })
    appliedNow.push('agent.subconscious_max_cycles')
  }
  if (
    changedPaths.has('agent.concurrency_hint_window_seconds') &&
    typeof desiredAgent['concurrency_hint_window_seconds'] === 'number'
  ) {
    runtime.updateHotConfig({
      concurrencyHintWindowSeconds: desiredAgent['concurrency_hint_window_seconds'],
    })
    appliedNow.push('agent.concurrency_hint_window_seconds')
  }
  if (
    changedPaths.has('agent.concurrency_hint_threshold') &&
    typeof desiredAgent['concurrency_hint_threshold'] === 'number'
  ) {
    runtime.updateHotConfig({
      concurrencyHintThreshold: desiredAgent['concurrency_hint_threshold'],
    })
    appliedNow.push('agent.concurrency_hint_threshold')
  }
  if (
    changedPaths.has('agent.concurrency_hint_cooldown_seconds') &&
    typeof desiredAgent['concurrency_hint_cooldown_seconds'] === 'number'
  ) {
    runtime.updateHotConfig({
      concurrencyHintCooldownSeconds: desiredAgent['concurrency_hint_cooldown_seconds'],
    })
    appliedNow.push('agent.concurrency_hint_cooldown_seconds')
  }

  // 3) Memory auto_recall & mem0_llm hot-reload
  const desiredMemory = isRecord(desiredEffective['memory']) ? desiredEffective['memory'] : {}
  if (changedPaths.has('memory.mem0_llm_provider')) {
    runtime.brain.setMemoryExtractConfig({
      provider:
        typeof desiredMemory['mem0_llm_provider'] === 'string'
          ? desiredMemory['mem0_llm_provider']
          : null,
    })
    appliedNow.push('memory.mem0_llm_provider')
  }
  if (changedPaths.has('memory.mem0_llm_model')) {
    runtime.brain.setMemoryExtractConfig({
      model:
        typeof desiredMemory['mem0_llm_model'] === 'string'
          ? desiredMemory['mem0_llm_model']
          : null,
    })
    appliedNow.push('memory.mem0_llm_model')
  }
  if (
    changedPaths.has('memory.mem0_llm_thinking') &&
    typeof desiredMemory['mem0_llm_thinking'] === 'boolean'
  ) {
    runtime.brain.setMemoryExtractConfig({ thinking: desiredMemory['mem0_llm_thinking'] })
    appliedNow.push('memory.mem0_llm_thinking')
  }
  // One line per saved change (Python `MEM0_LLM_CONFIG_PATHS`), naming what is
  // in effect now; `null` follows whichever provider and model are active.
  if (
    changedPaths.has('memory.mem0_llm_provider') ||
    changedPaths.has('memory.mem0_llm_model') ||
    (changedPaths.has('memory.mem0_llm_thinking') &&
      typeof desiredMemory['mem0_llm_thinking'] === 'boolean')
  ) {
    const extract = runtime.brain.getMemoryExtractConfig()
    memory.info(
      `Long-term memory LLM reconfigured: provider=${extract.provider ?? 'follow the active provider'} model=${extract.model ?? 'follow the active model'}`,
    )
  }
  if (
    changedPaths.has('memory.auto_recall_enabled') &&
    typeof desiredMemory['auto_recall_enabled'] === 'boolean'
  ) {
    runtime.updateHotConfig({ autoRecallEnabled: desiredMemory['auto_recall_enabled'] })
    appliedNow.push('memory.auto_recall_enabled')
  }
  if (
    changedPaths.has('memory.auto_recall_limit') &&
    typeof desiredMemory['auto_recall_limit'] === 'number'
  ) {
    runtime.updateHotConfig({ autoRecallLimit: desiredMemory['auto_recall_limit'] })
    appliedNow.push('memory.auto_recall_limit')
  }
  if (
    changedPaths.has('memory.auto_recall_relevance_threshold') &&
    typeof desiredMemory['auto_recall_relevance_threshold'] === 'number'
  ) {
    runtime.updateHotConfig({
      autoRecallRelevanceThreshold: desiredMemory['auto_recall_relevance_threshold'],
    })
    appliedNow.push('memory.auto_recall_relevance_threshold')
  }

  // 4) API tokens & OpenAI compat timeout
  const desiredApi = isRecord(desiredEffective['api']) ? desiredEffective['api'] : {}
  const desiredAdmin = isRecord(desiredEffective['admin']) ? desiredEffective['admin'] : {}
  const desiredDesktopUpdates = isRecord(desiredEffective['desktop_updates'])
    ? desiredEffective['desktop_updates']
    : {}
  if (changedPaths.has('api.communication_token') && hooks.tokens) {
    const rawPrimary = String(desiredApi['communication_token'] ?? '').trim()
    const explicit = rawPrimary.length > 0
    const primary = explicit
      ? rawPrimary
      : effectiveCommunicationToken(
          rawPrimary,
          String(desiredAdmin['token'] ?? hooks.adminToken ?? ''),
          String(desiredDesktopUpdates['admin_token'] ?? ''),
        )
    hooks.tokens.setPrimary(primary, explicit)
    if (hooks.liveConfig) {
      hooks.liveConfig.api.communicationToken = rawPrimary
    }
    appliedNow.push('api.communication_token')
  }
  if (
    [...changedPaths].some(
      (p) => p === 'api.communication_tokens' || p.startsWith('api.communication_tokens.'),
    )
  ) {
    if (hooks.tokens && isRecord(desiredApi['communication_tokens'])) {
      const nextExtra: Record<string, string> = {}
      for (const [k, v] of Object.entries(desiredApi['communication_tokens'])) {
        if (typeof v === 'string' && v.trim()) nextExtra[k] = v.trim()
      }
      hooks.tokens.setExtraTokens(nextExtra)
    }
    appliedNow.push('api.communication_tokens')
  }
  // Per-plugin results from every hot plugin-config application below; they
  // are reported in the PATCH response and drive the outcome of the
  // ADMIN_CONFIG_PATCHED_EVENT (failed / pending_restart / pending_enable).
  const pluginResults: Record<string, ConfigApplyResult> = {}

  // 5) Channel access policy
  if ([...changedPaths].some((p) => p === 'channel_access' || p.startsWith('channel_access.'))) {
    if (hooks.channels && isRecord(desiredEffective['channel_access'])) {
      hooks.channels.access.replaceAll(
        desiredEffective['channel_access'] as Record<string, ChannelAccessRule>,
      )
    }
    appliedNow.push('channel_access')
  }

  // 6) Web search hot-reload (also refreshes shared LLM keys when zhipu/deepseek keys change)
  const webSearchSectionChanged = [...changedPaths].some(
    (p) => p === 'web_search' || p.startsWith('web_search.'),
  )
  const sharedSearchLlmKeyChanged =
    changedPaths.has('llm.zhipu_api_key') || changedPaths.has('llm.deepseek_api_key')
  if (webSearchSectionChanged || sharedSearchLlmKeyChanged) {
    const wsResult = await hooks.onWebSearchChange?.(
      webSearchConfigFromSection(desiredEffective['web_search'], desiredEffective['llm']),
    )
    if (wsResult) {
      if (!wsResult.accepted) {
        throw new AdminConfigError(422, wsResult.reason ?? 'Invalid web_search configuration')
      }
      if (hooks.webSearchPluginId) {
        pluginResults[hooks.webSearchPluginId] = wsResult
      }
    }
    if (
      webSearchSectionChanged &&
      hooks.onWebSearchChange &&
      (!wsResult || wsResult.applied !== false)
    ) {
      appliedNow.push('web_search')
    }
  }

  // 7) Legacy section -> plugin config bridges. The legacy top-level sections
  // stay the persisted surface; the assembly injects the section mappers
  // (`pluginSectionBridges`) so hot patches flow through the generic
  // plugin-config update path and report their per-plugin result.
  for (const bridge of hooks.pluginSectionBridges ?? []) {
    const label = bridge.label ?? bridge.triggers[0]!
    const triggered = bridge.triggers.some(
      (t) => changedPaths.has(t) || [...changedPaths].some((p) => p.startsWith(`${t}.`)),
    )
    if (!triggered) continue
    const result = await hooks.onPluginConfigChange?.(bridge.pluginId, bridge.map(desiredEffective))
    if (result && !result.accepted) {
      throw new AdminConfigError(
        422,
        result.reason ?? `Invalid configuration for plugin "${bridge.pluginId}"`,
      )
    }
    if (result) {
      pluginResults[bridge.pluginId] = result
    }
    if (result?.applied === true) {
      appliedNow.push(label)
    }
  }

  // 8) Plugin runtime config hot-reload (`plugins.config.<pluginId>.*`)
  const changedPluginConfigPaths = [...changedPaths].filter(
    (p) => p === 'plugins.config' || p.startsWith('plugins.config.'),
  )
  if (changedPluginConfigPaths.length > 0) {
    const prevPlugins = isRecord(beforeEffective['plugins']) ? beforeEffective['plugins'] : {}
    const prevPluginConfigs = isRecord(prevPlugins['config']) ? prevPlugins['config'] : {}
    const desiredPlugins = isRecord(desiredEffective['plugins']) ? desiredEffective['plugins'] : {}
    const pluginConfigs = isRecord(desiredPlugins['config']) ? desiredPlugins['config'] : {}
    const candidateIds = new Set<string>([
      ...Object.keys(prevPluginConfigs),
      ...Object.keys(pluginConfigs),
    ])
    const changedPluginIds = [...candidateIds].filter(
      (pluginId) => !deepEqual(prevPluginConfigs[pluginId], pluginConfigs[pluginId]),
    )
    let allAppliedNow = changedPluginIds.length > 0 && Boolean(hooks.onPluginConfigChange)
    if (hooks.onPluginConfigChange) {
      for (const pluginId of changedPluginIds) {
        const cfg = pluginConfigs[pluginId]
        const res = await hooks.onPluginConfigChange(pluginId, isRecord(cfg) ? cfg : {})
        if (!res) {
          allAppliedNow = false
          continue
        }
        if (!res.accepted) {
          throw new AdminConfigError(
            422,
            res.reason ?? `Invalid configuration for plugin "${pluginId}"`,
          )
        }
        pluginResults[pluginId] = res
        if (!res.applied) {
          allAppliedNow = false
        }
      }
    }
    if (allAppliedNow) {
      appliedNow.push('plugins.config')
    }
  }

  const pluginResList = Object.values(pluginResults)
  const superseded = pluginResList.some((r) => r.status === 'superseded')

  // Everything applied cleanly to the running process; persist only when not
  // superseded by a newer revision so an older request never clobbers disk.
  if (!superseded) {
    try {
      writeAdminOverrides(config.admin.configFile, sparse)
    } catch (err) {
      throw new AdminConfigError(500, err instanceof Error ? err.message : String(err))
    }
  }

  const redactedOverrides = deepClone(sparse)
  redactPluginSecretsInRoot(redactedOverrides, hooks.pluginSecretDescriptors)
  redactStandardSecretsInOverrides(redactedOverrides, bridgeSecretPaths(hooks.pluginSectionBridges))

  const requiresRestart = [...restartReasons].sort()
  hooks.onRestartReasons?.(requiresRestart)

  if (hooks.onAdminConfigPatched && changedPaths.size > 0 && !superseded) {
    const maxRevision = pluginResList.reduce((acc, item) => Math.max(acc, item.revision), 0)
    const result: AdminConfigPatchedEvent['result'] = pluginResList.some(
      (r) => r.status === 'apply_failed' || r.status === 'validation_failed',
    )
      ? 'failed'
      : requiresRestart.length > 0
        ? 'pending_restart'
        : pluginResList.some((r) => r.status === 'pending_enable')
          ? 'pending_enable'
          : 'applied_now'
    hooks.onAdminConfigPatched({
      changedPaths: [...changedPaths].sort(),
      revision: maxRevision,
      result,
    })
  }

  return {
    saved: !superseded,
    overrides: redactedOverrides,
    pending_restart: requiresRestart.length > 0,
    applied_now: [...new Set(appliedNow)].sort(),
    requires_restart: requiresRestart,
    ...(Object.keys(pluginResults).length > 0 ? { plugin_results: pluginResults } : {}),
  }
}
