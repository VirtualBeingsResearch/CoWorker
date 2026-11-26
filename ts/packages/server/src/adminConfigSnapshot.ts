import path from 'node:path'
import {
  deepMerge,
  loadAdminOverrides,
  loadExternalProviders,
  saveAdminOverrides,
  type AgentRuntime,
  type JsonObject,
  type RuntimeConfig,
} from '@coworker/core'

export interface SecretStatus {
  configured: boolean
  last4: string
}

const DEFAULT_WEB_SEARCH_ORDER = [
  'bocha',
  'deepseek',
  'qianfan',
  'zhipu',
  'linkai',
  'anysearch',
  'serply',
  'tavily',
  'searxng',
  'keenable',
  'ddgs',
]

const TOP_LEVEL_SECRET_PATHS = [
  'admin.token',
  'api.communication_token',
  'desktop_updates.admin_token',
  'desktop_updates.feed_token',
  'wecom.secret',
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
  'agent.idle_sleep_seconds',
  'agent.passive_mode',
  'agent.channel_progress_enabled',
  'agent.channel_progress_reply_reminder_seconds',
  'agent.channel_progress_timeout_seconds',
  'agent.message_time_prefix',
  'api.communication_tokens',
  'channel_access',
  'desktop_updates',
  'llm.managed_providers',
  'llm.model_prices',
  'telegram',
  'web_search',
  'wecom',
  'weixin',
]

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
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

function buildDefaultConfig(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  adminToken: string,
): JsonObject {
  return {
    llm: {
      default_provider: config.llm.defaultProvider || runtime.brain.currentProvider || '',
      default_model: config.llm.defaultModel || runtime.brain.currentModel || '',
      max_tokens: 8192,
      thinking_effort: runtime.brain.modelConfigSnapshot().thinking_effort ?? '',
      summary_provider: '',
      summary_model: '',
      summary_thinking: false,
      summary_thinking_effort: '',
      fallbacks: [],
      fallback_recovery_seconds: 300,
      providers_file: path.join(config.dataDir, 'providers.json'),
      runtime_config_file: config.llm.runtimeConfigFile,
      managed_providers: [],
      model_prices: [],
      vision_provider: '',
      vision_model: '',
      vision_thinking: false,
      vision_thinking_effort: '',
    },
    i18n: {
      locale: config.locale,
    },
    memory: {
      db_path: config.memory.chromaDataPath,
      backend: config.memory.store,
      short_term_max_tokens: runtime.shortTerm.maxTokens,
      compress_ratio: 0.75,
      tree_enabled: true,
      tree_spine_cap_fraction: 0.25,
      tree_backfill_max_leaves: 50,
      tree_backfill_concurrency: 2,
      tree_merge_reach_depth: 3,
      context_budget_warn_threshold: 0.85,
      summary_budget_retries: 2,
      summary_budget_tolerance: 0.15,
      auto_recall_enabled: true,
      auto_recall_relevance_threshold: 0.45,
      auto_recall_limit: 5,
      mem0_llm_provider: '',
      mem0_llm_model: '',
      mem0_llm_thinking: false,
      mem0_embedder_model: config.memory.embedModel,
      persona_enabled: true,
      persona_store_path: path.join(config.dataDir, 'memory', 'persons.json'),
    },
    agent: {
      inbox_dir: path.join(config.dataDir, 'inbox'),
      outbox_dir: path.join(config.dataDir, 'outbox'),
      desktop_registry_dir: path.join(config.dataDir, 'coworker_desktop', 'registry'),
      identity_dir: path.join(config.dataDir, 'identity'),
      logs_dir: path.join(config.dataDir, 'logs'),
      interaction_log_rotation_bytes: 50 * 1024 * 1024,
      skills_dir: '.coworker/skills',
      palaces_dir: '.coworker/palaces',
      subconscious_dir: '.coworker/subconscious',
      system_prompt_template: '',
      idle_sleep_seconds: runtime.state.idle_sleep_seconds,
      inbox_poll_interval: 2.0,
      inbox_batch_max: 10,
      tick: true,
      passive_mode: runtime.state.passive_mode,
      paused: runtime.state.paused,
      channel_progress_enabled: false,
      channel_progress_reply_reminder_seconds: 60,
      channel_progress_timeout_seconds: 600,
      code_hard_timeout: 300,
      image_max_dimension: 960,
      message_time_prefix: true,
      bubble_thinking: true,
      bubble_max_concurrent: 10,
      concurrency_hint_window_seconds: 180.0,
      concurrency_hint_threshold: 2,
      concurrency_hint_cooldown_seconds: 600.0,
      bubble_handoff_transparency_participant_matches: [],
      bubble_handoff_transparency_stream_transports: ['websocket', 'sse'],
      bubble_timeout_resume_seconds: 300,
      subconscious_thinking: true,
      subconscious_summarize_before_compress: true,
      subconscious_max_cycles: 5,
    },
    web_search: {
      strategy: process.env['WEB_SEARCH__STRATEGY']?.trim() || 'auto',
      provider: process.env['WEB_SEARCH__PROVIDER']?.trim() || '',
      provider_order: process.env['WEB_SEARCH__PROVIDER_ORDER']?.trim()
        ? process.env['WEB_SEARCH__PROVIDER_ORDER']
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [...DEFAULT_WEB_SEARCH_ORDER],
      disabled_providers: process.env['WEB_SEARCH__DISABLED_PROVIDERS']?.trim()
        ? process.env['WEB_SEARCH__DISABLED_PROVIDERS']
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      timeout_seconds: Number(process.env['WEB_SEARCH__TIMEOUT_SECONDS'] || '15') || 15,
      ddgs_backend: process.env['WEB_SEARCH__DDGS_BACKEND']?.trim() || 'auto',
      bocha_api_key: process.env['WEB_SEARCH__BOCHA_API_KEY']?.trim() || '',
      zhipu_api_key: process.env['WEB_SEARCH__ZHIPU_API_KEY']?.trim() || '',
      zhipu_use_llm_key: process.env['WEB_SEARCH__ZHIPU_USE_LLM_KEY']?.trim().toLowerCase() === 'true',
      zhipu_api_base:
        process.env['WEB_SEARCH__ZHIPU_API_BASE']?.trim() || 'https://open.bigmodel.cn/api/paas/v4',
      zhipu_search_engine: process.env['WEB_SEARCH__ZHIPU_SEARCH_ENGINE']?.trim() || 'search_std',
      zhipu_content_size: process.env['WEB_SEARCH__ZHIPU_CONTENT_SIZE']?.trim() || 'medium',
      zhipu_prime_api_key: process.env['WEB_SEARCH__ZHIPU_PRIME_API_KEY']?.trim() || '',
      zhipu_prime_use_llm_key:
        process.env['WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY']?.trim().toLowerCase() === 'true',
      zhipu_prime_api_base:
        process.env['WEB_SEARCH__ZHIPU_PRIME_API_BASE']?.trim() ||
        'https://open.bigmodel.cn/api/coding/paas/v4',
      zhipu_prime_content_size: process.env['WEB_SEARCH__ZHIPU_PRIME_CONTENT_SIZE']?.trim() || 'medium',
      zhipu_prime_location: process.env['WEB_SEARCH__ZHIPU_PRIME_LOCATION']?.trim() || 'cn',
      deepseek_api_key: process.env['WEB_SEARCH__DEEPSEEK_API_KEY']?.trim() || '',
      deepseek_use_llm_key:
        process.env['WEB_SEARCH__DEEPSEEK_USE_LLM_KEY']?.trim().toLowerCase() === 'true',
      deepseek_api_base:
        process.env['WEB_SEARCH__DEEPSEEK_API_BASE']?.trim() || 'https://api.deepseek.com/v1',
      qianfan_api_key: process.env['WEB_SEARCH__QIANFAN_API_KEY']?.trim() || '',
      qianfan_api_base:
        process.env['WEB_SEARCH__QIANFAN_API_BASE']?.trim() ||
        'https://qianfan.baidubce.com/v2/ai_search/web_search',
      linkai_api_key: process.env['WEB_SEARCH__LINKAI_API_KEY']?.trim() || '',
      linkai_api_base:
        process.env['WEB_SEARCH__LINKAI_API_BASE']?.trim() || 'https://api.link-ai.tech/v1/search',
      anysearch_api_key: process.env['WEB_SEARCH__ANYSEARCH_API_KEY']?.trim() || '',
      anysearch_anonymous:
        process.env['WEB_SEARCH__ANYSEARCH_ANONYMOUS']?.trim().toLowerCase() === 'true',
      anysearch_zone: process.env['WEB_SEARCH__ANYSEARCH_ZONE']?.trim() || 'cn',
      anysearch_language: process.env['WEB_SEARCH__ANYSEARCH_LANGUAGE']?.trim() || 'zh',
      serply_api_key: process.env['WEB_SEARCH__SERPLY_API_KEY']?.trim() || '',
      tavily_api_key: process.env['WEB_SEARCH__TAVILY_API_KEY']?.trim() || '',
      tavily_search_depth: process.env['WEB_SEARCH__TAVILY_SEARCH_DEPTH']?.trim() || 'basic',
      searxng_url:
        process.env['WEB_SEARCH__SEARXNG_URL']?.trim() ||
        process.env['WEB_SEARCH__SEARXNG_BASE_URL']?.trim() ||
        '',
      searxng_language: process.env['WEB_SEARCH__SEARXNG_LANGUAGE']?.trim() || 'auto',
      searxng_categories: process.env['WEB_SEARCH__SEARXNG_CATEGORIES']?.trim() || 'general',
      keenable_api_key: process.env['WEB_SEARCH__KEENABLE_API_KEY']?.trim() || '',
      keenable_anonymous:
        process.env['WEB_SEARCH__KEENABLE_ANONYMOUS']?.trim().toLowerCase() === 'true',
    },
    api: {
      host: config.api.host,
      port: config.api.port,
      public_url: config.api.publicUrl,
      communication_token: config.api.communicationToken,
      communication_tokens: { ...config.api.extraCommunicationTokens },
      compat_timeout_seconds: 180,
      compat_tool_result_fold_chars: 12000,
      cors_origins: [...config.api.corsOrigins],
    },
    telegram: {
      bots: (() => {
        const bots: Record<string, unknown> = {}
        const rawJson = process.env['TELEGRAM__BOTS']?.trim()
        if (rawJson) {
          try {
            const parsed = JSON.parse(rawJson) as unknown
            if (isRecord(parsed)) Object.assign(bots, parsed)
          } catch {
            // ignore malformed TELEGRAM__BOTS
          }
        }
        if (process.env['TELEGRAM__BOT_TOKEN']?.trim() && !bots['default']) {
          bots['default'] = {
            enabled: true,
            display_name: 'Telegram Bot (default)',
            bot_token: process.env['TELEGRAM__BOT_TOKEN'].trim(),
            api_base_url: 'https://api.telegram.org',
            local_mode: false,
            max_download_mb: 20,
            max_upload_mb: 50,
            upload_timeout_seconds: 60,
            poll_timeout_seconds: 30,
          }
        }
        return bots
      })(),
    },
    wecom: {
      enabled:
        process.env['WECOM__ENABLED']?.trim().toLowerCase() === 'true' ||
        process.env['WECOM__ENABLED']?.trim() === '1',
      bot_id: process.env['WECOM__BOT_ID']?.trim() || '',
      secret: process.env['WECOM__SECRET']?.trim() || '',
      ws_url: process.env['WECOM__WS_URL']?.trim() || 'wss://openws.work.weixin.qq.com',
      bots: {},
    },
    weixin: {
      enabled:
        process.env['WEIXIN__ENABLED']?.trim().toLowerCase() === 'true' ||
        process.env['WEIXIN__ENABLED']?.trim() === '1',
      max_download_mb: 25,
      max_upload_mb: 25,
      upload_timeout_seconds: 60,
    },
    channel_access: {},
    desktop_updates: {
      dir: path.join(config.dataDir, 'desktop_updates'),
      admin_token: '',
      sync_sources: [],
      sync_active_source: '',
      feed_token: '',
      sync_interval_seconds: 3600,
      sync_on_start: false,
      sync_max_asset_bytes: 512 * 1024 * 1024,
      sync_max_run_bytes: 2 * 1024 * 1024 * 1024,
    },
    admin: {
      token: adminToken,
      config_file: path.join(config.dataDir, 'admin_config.json'),
    },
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
): JsonObject {
  const overrides = loadAdminOverrides(config.dataDir)
  const overridePathAbs = path.join(config.dataDir, 'admin_config.json')
  const relOverride = path.relative(process.cwd(), overridePathAbs).replace(/\\/g, '/')
  const overridePath =
    relOverride && !relOverride.startsWith('..') ? relOverride : overridePathAbs
  const merged = deepMerge(buildDefaultConfig(config, runtime, adminToken), overrides)
  const statuses: Record<string, SecretStatus> = {}

  for (const p of TOP_LEVEL_SECRET_PATHS) {
    const val = getPath(merged, p)
    statuses[p] = secretStatus(val)
    if (val !== undefined) setPath(merged, p, '')
  }

  // Mask api.communication_tokens.*
  const apiSection = merged['api']
  if (isRecord(apiSection) && isRecord(apiSection['communication_tokens'])) {
    const maskedTokens: Record<string, string> = {}
    for (const [name, tok] of Object.entries(apiSection['communication_tokens'])) {
      statuses[`api.communication_tokens.${name}`] = secretStatus(tok)
      maskedTokens[name] = ''
    }
    apiSection['communication_tokens'] = maskedTokens
  }

  // Mask desktop_updates.sync_sources[].token
  const duSection = merged['desktop_updates']
  if (isRecord(duSection) && Array.isArray(duSection['sync_sources'])) {
    for (const src of duSection['sync_sources']) {
      if (!isRecord(src)) continue
      const id = String(src['id'] ?? '').trim()
      if (id) {
        statuses[`desktop_updates.sync_sources.${id}.token`] = secretStatus(src['token'])
      }
      src['token'] = ''
    }
  }

  // Mask telegram.bots.<id>.bot_token
  const tgSection = merged['telegram']
  if (isRecord(tgSection) && isRecord(tgSection['bots'])) {
    for (const [instanceId, bot] of Object.entries(tgSection['bots'])) {
      if (!isRecord(bot)) continue
      statuses[`telegram.bots.${instanceId}.bot_token`] = secretStatus(bot['bot_token'])
      bot['bot_token'] = ''
    }
  }

  // Mask wecom.bots.<id>.secret
  const wecomSection = merged['wecom']
  if (isRecord(wecomSection) && isRecord(wecomSection['bots'])) {
    for (const [instanceId, bot] of Object.entries(wecomSection['bots'])) {
      if (!isRecord(bot)) continue
      statuses[`wecom.bots.${instanceId}.secret`] = secretStatus(bot['secret'])
      bot['secret'] = ''
    }
  }

  // Mask llm.managed_providers[].api_key & build effective_providers objects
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
        model_capabilities: Array.isArray(entry['model_capabilities']) ? entry['model_capabilities'] : [],
        managed: true,
      })
    }
  })

  // Include any non-managed external providers from .env / providers.json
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
    overrides,
    effective_providers: effectiveProviders,
    secret_status: statuses,
    overridden_fields: collectOverriddenFields(overrides),
    hot_reloadable: HOT_RELOADABLE_PATHS,
    override_path: overridePath,
    pending_restart: runtime.state.restart_requested,
    sources: {
      base: '.env / environment',
      providers: 'providers.json',
      override: overridePath,
    },
  }
}

export function applyAdminConfigPatch(
  config: RuntimeConfig,
  runtime: AgentRuntime,
  body: Record<string, unknown>,
  hooks?: { onWeixinEnabledChange?: (enabled: boolean) => void },
): {
  saved: boolean
  overrides: JsonObject
  pending_restart: boolean
  applied_now: string[]
  requires_restart: string[]
} {
  const current = loadAdminOverrides(config.dataDir)
  const changes: JsonObject = isRecord(body['changes'])
    ? (JSON.parse(JSON.stringify(body['changes'])) as JsonObject)
    : !('changes' in body) && !('secrets' in body) && !('clear_overrides' in body)
      ? (JSON.parse(JSON.stringify(body)) as JsonObject)
      : {}
  const secrets: Record<string, unknown> = isRecord(body['secrets']) ? body['secrets'] : {}
  const clearOverrides: string[] = Array.isArray(body['clear_overrides'])
    ? body['clear_overrides'].map((v) => String(v)).filter(Boolean)
    : []

  // Preserve existing provider API keys when frontend submits masked empty api_key
  const prevProviders =
    isRecord(current['llm']) && Array.isArray(current['llm']['managed_providers'])
      ? current['llm']['managed_providers'].filter(isRecord)
      : []
  const prevKeyByName = new Map<string, string>()
  for (const p of prevProviders) {
    const n = String(p['name'] || '').trim()
    const k = String(p['api_key'] || '').trim()
    if (n && k) prevKeyByName.set(n, k)
  }
  if (isRecord(changes['llm']) && Array.isArray(changes['llm']['managed_providers'])) {
    for (const entry of changes['llm']['managed_providers']) {
      if (!isRecord(entry)) continue
      const n = String(entry['name'] || '').trim()
      if (!String(entry['api_key'] || '').trim() && n && prevKeyByName.has(n)) {
        entry['api_key'] = prevKeyByName.get(n)
      }
    }
  }

  // Preserve existing telegram.bots.<id>.bot_token when frontend submits masked empty token
  const prevTgBots =
    isRecord(current['telegram']) && isRecord(current['telegram']['bots'])
      ? current['telegram']['bots']
      : {}
  if (isRecord(changes['telegram']) && isRecord(changes['telegram']['bots'])) {
    for (const [id, bot] of Object.entries(changes['telegram']['bots'])) {
      if (!isRecord(bot)) continue
      const prevBot = isRecord(prevTgBots[id]) ? prevTgBots[id] : null
      const prevTok = prevBot ? String(prevBot['bot_token'] || '').trim() : ''
      if (!String(bot['bot_token'] || '').trim() && prevTok) {
        bot['bot_token'] = prevTok
      }
    }
  }

  // Strip masked empty top-level secrets from changes so we don't wipe existing stored secrets
  for (const p of TOP_LEVEL_SECRET_PATHS) {
    if (getPath(changes, p) === '') {
      deletePath(changes, p)
    }
  }

  const next = deepMerge(current, changes)
  for (const clearPath of clearOverrides) {
    deletePath(next, clearPath)
  }
  for (const [secretPath, rawVal] of Object.entries(secrets)) {
    const val = typeof rawVal === 'string' ? rawVal.trim() : ''
    if (val) {
      setPath(next, secretPath, val)
    }
  }

  saveAdminOverrides(config.dataDir, next)

  // Hot-apply runtime settings that take effect immediately
  const appliedNow: string[] = []
  const requiresRestart: string[] = []
  if (isRecord(changes['agent'])) {
    if (typeof changes['agent']['passive_mode'] === 'boolean') {
      runtime.state.passive_mode = changes['agent']['passive_mode']
      appliedNow.push('agent.passive_mode')
    }
    if (typeof changes['agent']['idle_sleep_seconds'] === 'number') {
      runtime.state.idle_sleep_seconds = changes['agent']['idle_sleep_seconds']
      appliedNow.push('agent.idle_sleep_seconds')
    }
  }
  if (isRecord(changes['weixin']) && typeof changes['weixin']['enabled'] === 'boolean') {
    hooks?.onWeixinEnabledChange?.(changes['weixin']['enabled'])
    appliedNow.push('weixin.enabled')
  }
  if (isRecord(changes['i18n']) || isRecord(changes['api']) || isRecord(changes['memory'])) {
    requiresRestart.push(...Object.keys(changes).filter((k) => k === 'i18n' || k === 'api' || k === 'memory'))
  }

  return {
    saved: true,
    overrides: next,
    pending_restart: requiresRestart.length > 0,
    applied_now: appliedNow,
    requires_restart: requiresRestart,
  }
}
