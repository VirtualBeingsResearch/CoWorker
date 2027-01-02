import { createHash, randomUUID } from 'node:crypto'
import type { CapabilityDeltaTool, ContentBlock, ToolCall, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  createModels,
  createProvider,
  isContextOverflow,
  isRetryableAssistantError,
  type AnthropicMessagesCompat,
  type Api,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type Message as PiMessage,
  type Model,
  type Models,
  type OpenAICompletionsCompat,
  type Provider,
  type ProviderStreams,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type ThinkingLevel,
  type ToolCall as PiToolCall,
  type ToolResultMessage,
  type UserMessage,
} from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { azureOpenAIResponsesApi } from '@earendil-works/pi-ai/api/azure-openai-responses.lazy'
import { bedrockConverseStreamApi } from '@earendil-works/pi-ai/api/bedrock-converse-stream.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { googleVertexApi } from '@earendil-works/pi-ai/api/google-vertex.lazy'
import { mistralConversationsApi } from '@earendil-works/pi-ai/api/mistral-conversations.lazy'
import { openAICodexResponsesApi } from '@earendil-works/pi-ai/api/openai-codex-responses.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { withOpenCodeSessionHeader } from '@earendil-works/pi-ai/providers/opencode-headers'
import type {
  LLMCompleteRequest,
  LLMProvider,
  LLMResponse,
  LLMToolSpec,
  ModelCapabilityDeclaration,
} from '../brain.js'
import { DEFAULT_PROVIDER_BASE_URLS, DEFAULT_PROVIDER_MODELS } from './config.js'
import { classifyProviderResponseError, LLMRequestError, parseRetryAfterMs } from './errors.js'
import { getLogger } from '../logger.js'
import { coworkerVersion } from './version.js'

const log = getLogger('core.piProvider')

const THINKING_LEVEL_SET = new Set<ThinkingLevel>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

const QWEN_VIDEO_MODELS = new Set([
  'qwen3.6-plus',
  'qwen3.7-plus',
  'qwen3.8-flash',
  'qwen3.8-max',
  'qwen4-max',
])

/** GLM models that take CoWorker's thinking parameters (`zhipu_provider.py`). */
const ZHIPU_THINKING_MODELS = new Set([
  'glm-4.5-air',
  'glm-4.7',
  'glm-5',
  'glm-5v-turbo',
  'glm-5.1',
  'glm-5.2',
  'glm-5.3',
  'glm-5.3-flash',
])
/** `reasoning_effort` is only accepted by GLM 5.2 and later. */
const ZHIPU_EFFORT_MODELS = new Set(['glm-5.2', 'glm-5.3', 'glm-5.3-flash'])
/** These cannot turn thinking off and accept `low` / `high` / `max` only. */
const ZHIPU_MAX_EFFORT_MODELS = new Set(['glm-5.3', 'glm-5.3-flash'])

/** Python `_mapped_effort`: the effort levels each GLM family accepts. */
function mapZhipuEffort(modelId: string, effort: string): string {
  const table: Record<string, string> = ZHIPU_MAX_EFFORT_MODELS.has(modelId)
    ? {
        none: 'low',
        minimal: 'low',
        low: 'low',
        medium: 'high',
        high: 'high',
        xhigh: 'max',
        max: 'max',
      }
    : { minimal: 'disabled', low: 'high', medium: 'high', xhigh: 'max' }
  return table[effort] ?? effort
}

/** MiniMax M3.1 accepts standard levels but `none` / `minimal` mean `low`. */
const MINIMAX_EFFORT_ALIASES: Record<string, string> = { none: 'low', minimal: 'low' }

/** Qwen models with extended thinking (`qwen_provider.py`); 3.6+ also take an effort. */
const QWEN_THINKING_MODELS = new Set([
  'qwen3.6-flash',
  'qwen3.6-plus',
  'qwen3.6-max-preview',
  'qwen3.7-plus',
  'qwen3.7-max',
  'qwen3.8-flash',
  'qwen3.8-max',
])
/** Qwen has no `high` / `max`; these and everything above are `xhigh`. */
const QWEN_EFFORT_ALIASES: Record<string, string> = { minimal: 'low', high: 'xhigh', max: 'xhigh' }

/** DeepSeek models with extended thinking (`deepseek_provider.py`). */
const DEEPSEEK_THINKING_MODELS = new Set([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash-vision-exp',
])
/** DeepSeek only knows `low` / `high` / `max`. */
const DEEPSEEK_EFFORT_ALIASES: Record<string, string> = {
  minimal: 'low',
  medium: 'high',
  xhigh: 'high',
}

const THINKING_ENABLED = { type: 'enabled', clear_thinking: false }
const THINKING_DISABLED = { type: 'disabled' }
/** DeepSeek's switch has no `clear_thinking`. */
const DEEPSEEK_THINKING_ENABLED = { type: 'enabled' }

/** Longest `prompt_cache_key` OpenAI accepts. */
const PROMPT_CACHE_KEY_MAX_LENGTH = 64

export interface ThinkingRequest {
  /** Lower-cased effort, `''` when none was configured. */
  effort: string
  /** Nothing was configured: the provider's default request shape is kept. */
  unset: boolean
  /** Thinking was explicitly switched off. */
  disabled: boolean
}

export function parseThinkingRequest(raw: string | null | undefined): ThinkingRequest {
  const effort = raw?.trim().toLowerCase() || ''
  return {
    effort,
    unset: effort === '' || effort === 'auto',
    disabled: effort === 'none' || effort === 'off',
  }
}

/** What pi-ai's catalog knows about a model, `null` when it is not listed. */
export type ThinkingCatalogFact = { reasoning: boolean; hasThinkingLevelMap: boolean }

/** Request parameters that select or size thinking, in every chat-completions dialect pi-ai emits. */
const THINKING_PARAMETER_KEYS = [
  'thinking',
  'reasoning_effort',
  'enable_thinking',
  'reasoning_split',
  'reasoning',
] as const

function dropKeys(payload: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) delete payload[key]
}

/**
 * Rewrites the thinking parameters of a chat-completions request with the
 * rules of the Python providers, which pi-ai's generic catalog does not know.
 * `request.unset` means no effort was configured.
 *
 * - GLM: older models (`glm-4-plus`, ...) take no thinking parameters at all;
 *   `reasoning_effort` goes only to GLM 5.2+ with the levels each family
 *   accepts; thinking is on unless switched off, and GLM 5.3 cannot switch it off.
 * - MiniMax: M3 takes `reasoning_split` + `thinking: adaptive | disabled`,
 *   M3.1 a standard `reasoning_effort`; other models take nothing.
 * - Qwen: `enable_thinking` (on unless switched off); `high` and above are `xhigh`.
 * - DeepSeek: `thinking` on unless switched off; only `low` / `high` / `max` exist.
 * - Every other provider: an unset effort leaves the request in the endpoint's
 *   own default shape instead of the level pi-ai would pick.
 *
 * Returns the same object, mutated.
 */
export function applyThinkingPolicy(
  payload: Record<string, unknown>,
  context: {
    providerType: string
    api: string
    modelId: string
    baseUrl?: string
    catalog: ThinkingCatalogFact | null
    request: ThinkingRequest
  },
): Record<string, unknown> {
  const { providerType, api, modelId, baseUrl, catalog, request } = context
  const id = modelId.toLowerCase()
  const effortKeys: readonly string[] = ['reasoning_effort', 'enable_thinking']

  if (providerType === 'zhipu' || providerType === 'zai') {
    const known = ZHIPU_THINKING_MODELS.has(id) || Boolean(catalog?.reasoning)
    if (!known) {
      dropKeys(payload, THINKING_PARAMETER_KEYS)
      return payload
    }
    const alwaysThinking = ZHIPU_MAX_EFFORT_MODELS.has(id)
    const effortCapable = ZHIPU_EFFORT_MODELS.has(id) || Boolean(catalog?.hasThinkingLevelMap)
    if (!effortCapable || request.unset) {
      if (request.disabled && alwaysThinking) {
        log.warn(`Model ${modelId} always thinks; ignoring disabled thinking request`)
      }
      payload['thinking'] =
        request.disabled && !alwaysThinking ? THINKING_DISABLED : THINKING_ENABLED
      dropKeys(payload, effortKeys)
      return payload
    }
    if (request.disabled) {
      payload['thinking'] = alwaysThinking ? THINKING_ENABLED : THINKING_DISABLED
      dropKeys(payload, effortKeys)
      return payload
    }
    const mapped = ZHIPU_EFFORT_MODELS.has(id)
      ? mapZhipuEffort(id, request.effort)
      : payload['reasoning_effort']
    if (mapped === 'disabled') {
      payload['thinking'] = THINKING_DISABLED
      dropKeys(payload, effortKeys)
      return payload
    }
    payload['thinking'] = THINKING_ENABLED
    dropKeys(payload, ['enable_thinking'])
    if (typeof mapped === 'string' && mapped) payload['reasoning_effort'] = mapped
    else dropKeys(payload, ['reasoning_effort'])
    return payload
  }

  if (providerType === 'minimax' && api === 'openai-completions') {
    if (/^minimax-m3\.1/.test(id)) {
      dropKeys(payload, ['reasoning_split', 'thinking'])
      if (request.unset) dropKeys(payload, ['reasoning_effort'])
      else {
        payload['reasoning_effort'] = MINIMAX_EFFORT_ALIASES[request.effort] ?? request.effort
      }
      return payload
    }
    if (/^minimax-m3(?:$|[-_])/.test(id)) {
      dropKeys(payload, ['reasoning_effort'])
      payload['reasoning_split'] = true
      payload['thinking'] = request.disabled ? 'disabled' : 'adaptive'
      return payload
    }
    dropKeys(payload, THINKING_PARAMETER_KEYS)
    return payload
  }

  if (providerType === 'qwen' || providerType === 'qwen-token-plan-cn') {
    if (!QWEN_THINKING_MODELS.has(id) && !catalog?.reasoning) {
      dropKeys(payload, THINKING_PARAMETER_KEYS)
      return payload
    }
    dropKeys(payload, ['thinking', 'reasoning_split', 'reasoning'])
    payload['enable_thinking'] = !request.disabled
    if (request.disabled || request.unset) dropKeys(payload, ['reasoning_effort'])
    else payload['reasoning_effort'] = QWEN_EFFORT_ALIASES[request.effort] ?? request.effort
    return payload
  }

  const isDeepSeekAnthropicEndpoint =
    api === 'anthropic-messages' && (baseUrl ?? '').toLowerCase().includes('api.deepseek.com')
  if (providerType === 'deepseek' || isDeepSeekAnthropicEndpoint) {
    if (api === 'anthropic-messages') {
      dropKeys(payload, ['reasoning_effort', 'reasoning_split', 'reasoning', 'enable_thinking'])
      if (!DEEPSEEK_THINKING_MODELS.has(id) && !catalog?.reasoning) {
        dropKeys(payload, ['thinking', 'output_config'])
        return payload
      }
      if (request.disabled) {
        payload['thinking'] = THINKING_DISABLED
        dropKeys(payload, ['output_config'])
        return payload
      }
      if (request.unset) {
        dropKeys(payload, ['thinking', 'output_config'])
        return payload
      }
      const mappedEffort = DEEPSEEK_EFFORT_ALIASES[request.effort] ?? request.effort
      payload['thinking'] = { type: 'adaptive' }
      payload['output_config'] = { effort: mappedEffort }
      return payload
    }
    if (!DEEPSEEK_THINKING_MODELS.has(id) && !catalog?.reasoning) {
      dropKeys(payload, THINKING_PARAMETER_KEYS)
      return payload
    }
    dropKeys(payload, ['reasoning_split', 'reasoning', 'enable_thinking'])
    if (request.disabled) {
      payload['thinking'] = THINKING_DISABLED
      dropKeys(payload, ['reasoning_effort'])
      return payload
    }
    payload['thinking'] = DEEPSEEK_THINKING_ENABLED
    if (request.unset) dropKeys(payload, ['reasoning_effort'])
    else payload['reasoning_effort'] = DEEPSEEK_EFFORT_ALIASES[request.effort] ?? request.effort
    return payload
  }

  if (request.unset) dropKeys(payload, THINKING_PARAMETER_KEYS)
  return payload
}

/**
 * `prompt_cache_key` for OpenAI, derived from what prefixes every request of
 * a given model (system prompt and tools) so the cache route survives a
 * restart, instead of pi-ai's per-process random session id
 * (`openai_provider.py:_build_prompt_cache_key`).
 */
export function stablePromptCacheKey(options: {
  provider: string
  model: string
  systemPrompt: string
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        provider: options.provider,
        model: options.model,
        system_prompt: options.systemPrompt,
        tools: options.tools,
      }),
      'utf8',
    )
    .digest('hex')
  return `coworker:openai:${digest}`.slice(0, PROMPT_CACHE_KEY_MAX_LENGTH)
}

const BUILTIN_PROVIDERS_BY_ID: Map<string, Provider> = (() => {
  const map = new Map<string, Provider>()
  for (const p of builtinProviders()) {
    map.set(p.id, p)
  }
  return map
})()

/** Safe Anthropic compat used when routing DeepSeek through `/anthropic`. */
const DEEPSEEK_ANTHROPIC_COMPAT: AnthropicMessagesCompat = {
  forceAdaptiveThinking: true,
  supportsEagerToolInputStreaming: false,
  supportsCacheControlOnTools: false,
  supportsLongCacheRetention: false,
  supportsMidConvoSystemMessages: false,
  supportsMidConvoToolChanges: false,
}

export type ToolDeltaWireMode = 'changes' | 'deferred_refs' | 'additions' | 'text_fallback'

function isDeepSeekDeferredModel(providerType: string, model: Model<Api>): boolean {
  if (model.api !== 'anthropic-messages') return false
  const t = providerType.toLowerCase()
  const url = (model.baseUrl || '').toLowerCase()
  const isDeepSeek =
    (t === 'deepseek' && url.includes('/anthropic')) || url.includes('api.deepseek.com')
  if (!isDeepSeek) return false
  const id = model.id.toLowerCase()
  // DeepSeek Deferred Tool Loading supports `deepseek-flash` (and flash variants),
  // explicitly excluding `deepseek-v4-pro` / non-flash models.
  return id.includes('flash') && !id.includes('v4-pro')
}

/**
 * Selects the wire-level mid-conversation tool-delta compilation tier for a
 * resolved model and initial frozen tool list:
 * - `changes`: native mid-convo additions, updates, removals, and re-enablements
 *   (Anthropic Claude 4.8/5.x, OpenAI Responses `additional_tools`)
 * - `deferred_refs`: DeepSeek `deepseek-flash` on `/anthropic` (`defer_loading: true`
 *   in top-level `tools[]` + message-level `role: "system"` `tool_addition(tool_reference)`)
 * - `additions`: additive-only native tool loading without removals or duplicate names
 *   (Kimi K3, OpenAI Responses `tool_search`)
 * - `text_fallback`: universal cache-safe fallback (frozen top-level `tools[]` +
 *   self-consistent `user` text & lossless compact JSON; never emits mid-convo `SystemMessage`)
 */
export function resolveToolDeltaMode(
  providerType: string,
  model: Model<Api>,
  topLevelToolCount: number,
): ToolDeltaWireMode {
  // Anthropic and DeepSeek reject tool arrays where every tool is deferred;
  // require at least one non-deferred anchor tool in the frozen prefix.
  if (topLevelToolCount <= 0) return 'text_fallback'

  const api = String(model.api)
  const compat = (model.compat ?? {}) as Record<string, unknown>

  if (api === 'anthropic-messages') {
    if (
      compat['supportsMidConvoSystemMessages'] === true &&
      compat['supportsMidConvoToolChanges'] === true
    ) {
      return 'changes'
    }
    if (isDeepSeekDeferredModel(providerType, model)) {
      return 'deferred_refs'
    }
    return 'text_fallback'
  }

  if (
    api === 'openai-responses' ||
    api === 'azure-openai-responses' ||
    api === 'openai-codex-responses'
  ) {
    if (
      compat['supportsMidConvoSystemMessages'] === true &&
      compat['supportsAdditionalTools'] === true
    ) {
      return 'changes'
    }
    if (
      compat['supportsMidConvoSystemMessages'] === true &&
      compat['supportsToolSearch'] === true
    ) {
      return 'additions'
    }
    return 'text_fallback'
  }

  if (api === 'openai-completions') {
    if (
      compat['supportsMidConvoSystemMessages'] === true &&
      compat['supportsMidConvoToolAdditions'] === true
    ) {
      return 'additions'
    }
    return 'text_fallback'
  }

  return 'text_fallback'
}

interface AliasResolution {
  catalogProviderId: string | null
  forceBaseUrl?: string
  defaultBaseUrl: string
  fallbackApi: Api
  compat?: OpenAICompletionsCompat
}

function resolveProviderAlias(type: string, explicitBaseUrl?: string): AliasResolution {
  const normalized = type.trim().toLowerCase()
  const cleanExplicitUrl = explicitBaseUrl?.trim().replace(/\/+$/, '') || ''

  if (normalized === 'zhipu') {
    const defaultBaseUrl =
      DEFAULT_PROVIDER_BASE_URLS['zhipu'] || 'https://open.bigmodel.cn/api/paas/v4'
    return {
      catalogProviderId: 'zai',
      forceBaseUrl: cleanExplicitUrl || defaultBaseUrl,
      defaultBaseUrl,
      fallbackApi: 'openai-completions',
      compat: {
        thinkingFormat: 'zai',
        supportsStore: false,
        maxTokensField: 'max_tokens',
        supportsReasoningEffort: true,
      },
    }
  }

  if (normalized === 'qwen') {
    const defaultBaseUrl =
      DEFAULT_PROVIDER_BASE_URLS['qwen'] || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    return {
      catalogProviderId: 'qwen-token-plan-cn',
      forceBaseUrl: cleanExplicitUrl || defaultBaseUrl,
      defaultBaseUrl,
      fallbackApi: 'openai-completions',
      compat: {
        thinkingFormat: 'qwen',
        supportsStore: false,
        maxTokensField: 'max_tokens',
        supportsReasoningEffort: true,
      },
    }
  }

  if (normalized === 'minimax') {
    const isAnthropicEndpoint = cleanExplicitUrl.includes('/anthropic')
    const defaultBaseUrl = DEFAULT_PROVIDER_BASE_URLS['minimax'] || 'https://api.minimaxi.com/v1'
    return {
      catalogProviderId: 'minimax-cn',
      forceBaseUrl: cleanExplicitUrl || defaultBaseUrl,
      defaultBaseUrl,
      fallbackApi: isAnthropicEndpoint ? 'anthropic-messages' : 'openai-completions',
      compat: isAnthropicEndpoint
        ? undefined
        : {
            supportsStore: false,
            maxTokensField: 'max_tokens',
          },
    }
  }

  if (normalized === 'deepseek' && cleanExplicitUrl.includes('/anthropic')) {
    return {
      catalogProviderId: 'deepseek',
      forceBaseUrl: cleanExplicitUrl,
      defaultBaseUrl: cleanExplicitUrl,
      fallbackApi: 'anthropic-messages',
    }
  }

  if (normalized === 'anthropic_compatible') {
    return {
      catalogProviderId: null,
      ...(cleanExplicitUrl ? { forceBaseUrl: cleanExplicitUrl } : {}),
      defaultBaseUrl: cleanExplicitUrl,
      fallbackApi: 'anthropic-messages',
    }
  }

  if (normalized === 'openai_responses_compatible') {
    return {
      catalogProviderId: null,
      ...(cleanExplicitUrl ? { forceBaseUrl: cleanExplicitUrl } : {}),
      defaultBaseUrl: cleanExplicitUrl,
      fallbackApi: 'openai-responses',
    }
  }

  const direct = BUILTIN_PROVIDERS_BY_ID.get(normalized)
  if (direct) {
    const firstModel = direct.getModels()[0]
    return {
      catalogProviderId: normalized,
      ...(cleanExplicitUrl ? { forceBaseUrl: cleanExplicitUrl } : {}),
      defaultBaseUrl:
        cleanExplicitUrl ||
        DEFAULT_PROVIDER_BASE_URLS[normalized] ||
        direct.baseUrl ||
        firstModel?.baseUrl ||
        '',
      fallbackApi: (firstModel?.api as Api | undefined) ?? 'openai-completions',
    }
  }

  return {
    catalogProviderId: null,
    ...(cleanExplicitUrl ? { forceBaseUrl: cleanExplicitUrl } : {}),
    defaultBaseUrl: cleanExplicitUrl || DEFAULT_PROVIDER_BASE_URLS[normalized] || '',
    fallbackApi: normalized === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    compat: {
      supportsStore: false,
      maxTokensField: 'max_tokens',
    },
  }
}

export function resolveProviderBaseUrl(type: string, explicitBaseUrl?: string): string {
  const resolution = resolveProviderAlias(type, explicitBaseUrl)
  return resolution.forceBaseUrl || resolution.defaultBaseUrl || ''
}

export interface ProviderTypeDescriptor {
  type: string
  label: string
  category: 'featured' | 'builtin' | 'generic'
  apis: string[]
  default_base_url: string
  default_model: string
  models: string[]
  model_count: number
}

const FEATURED_PROVIDER_TYPES = [
  'openai',
  'anthropic',
  'deepseek',
  'opencode-go',
  'google',
  'qwen',
  'zhipu',
  'minimax',
  'openrouter',
  'xai',
  'moonshotai-cn',
  'moonshotai',
  'groq',
  'mistral',
  'opencode',
] as const

const PROVIDER_TYPE_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  'opencode-go': 'OpenCode Go',
  opencode: 'OpenCode',
  google: 'Google Gemini',
  qwen: '通义千问',
  zhipu: '智谱 GLM',
  minimax: 'MiniMax',
  openrouter: 'OpenRouter',
  xai: 'xAI',
  'moonshotai-cn': 'Moonshot CN (Kimi)',
  moonshotai: 'Moonshot (Kimi)',
  groq: 'Groq',
  mistral: 'Mistral',
  openai_compatible: '通用 OpenAI 兼容',
  anthropic_compatible: '通用 Anthropic 兼容',
  openai_responses_compatible: '通用 OpenAI Responses 兼容',
}

const PROVIDER_CURATED_DEFAULT_MODELS: Record<string, string> = {
  openai: 'gpt-5.4',
  anthropic: 'claude-sonnet-4-6',
  deepseek: 'deepseek-flash',
  'opencode-go': 'deepseek-v4.1-flash',
  google: 'gemini-2.5-pro',
  qwen: 'qwen3.8-max',
  zhipu: 'glm-5.3',
  minimax: 'MiniMax-M3',
}

const EXCLUDED_BUILTIN_PROVIDERS = new Set(['radius', 'typesafe', 'faux'])

const ALIAS_CATALOG_PROVIDER: Record<string, string> = {
  zhipu: 'zai',
  qwen: 'qwen-token-plan-cn',
  minimax: 'minimax-cn',
}

function describeProviderType(
  type: string,
  category: ProviderTypeDescriptor['category'],
  includeModels: boolean,
): ProviderTypeDescriptor | null {
  const catalogId = ALIAS_CATALOG_PROVIDER[type] ?? type
  const builtin = BUILTIN_PROVIDERS_BY_ID.get(catalogId)
  const catalogModels = builtin ? [...builtin.getModels()] : []
  if (
    category !== 'generic' &&
    catalogModels.length === 0 &&
    !PROVIDER_CURATED_DEFAULT_MODELS[type]
  ) {
    return null
  }
  const modelIds = [...new Set(catalogModels.map((m) => m.id))].sort()
  const apis = [...new Set(catalogModels.map((m) => String(m.api)))].sort()
  const resolution = resolveProviderAlias(type)
  const curated = PROVIDER_CURATED_DEFAULT_MODELS[type] ?? ''
  const defaultModel =
    curated && (modelIds.length === 0 || modelIds.includes(curated))
      ? curated
      : (modelIds[0] ?? curated)
  const genericApi =
    type === 'anthropic_compatible'
      ? 'anthropic-messages'
      : type === 'openai_responses_compatible'
        ? 'openai-responses'
        : type === 'openai_compatible'
          ? 'openai-completions'
          : ''
  return {
    type,
    label: PROVIDER_TYPE_LABELS[type] ?? builtin?.name ?? type,
    category,
    apis: apis.length > 0 ? apis : genericApi ? [genericApi] : [String(resolution.fallbackApi)],
    default_base_url: category === 'generic' ? '' : resolution.defaultBaseUrl,
    default_model: category === 'generic' ? '' : defaultModel,
    models: includeModels ? modelIds : [],
    model_count: modelIds.length,
  }
}

export function listSupportedProviderTypes(
  options: { includeModels?: boolean } = {},
): ProviderTypeDescriptor[] {
  const includeModels = options.includeModels !== false
  const out: ProviderTypeDescriptor[] = []
  const seen = new Set<string>()
  for (const type of FEATURED_PROVIDER_TYPES) {
    const desc = describeProviderType(type, 'featured', includeModels)
    if (desc) {
      out.push(desc)
      seen.add(type)
      const aliasTarget = ALIAS_CATALOG_PROVIDER[type]
      if (aliasTarget) seen.add(aliasTarget)
    }
  }
  const builtinIds = [...BUILTIN_PROVIDERS_BY_ID.keys()]
    .filter((id) => !seen.has(id) && !EXCLUDED_BUILTIN_PROVIDERS.has(id))
    .sort()
  for (const id of builtinIds) {
    const desc = describeProviderType(id, 'builtin', includeModels)
    if (desc && desc.model_count > 0) out.push(desc)
  }
  for (const type of ['openai_compatible', 'anthropic_compatible', 'openai_responses_compatible']) {
    const desc = describeProviderType(type, 'generic', includeModels)
    if (desc) out.push(desc)
  }
  return out
}

/**
 * The model a provider of `type` starts on when nothing names one: the
 * catalog's default for the type. A type the catalog gives no default, a
 * generic compatible endpoint or a name it does not know, gets the OpenAI
 * default, the model such an endpoint is most likely to serve.
 */
export function defaultModelForType(type: string): string {
  const name = type.trim()
  const catalogDefault = name
    ? listSupportedProviderTypes({ includeModels: false }).find((entry) => entry.type === name)
        ?.default_model
    : undefined
  return catalogDefault || DEFAULT_PROVIDER_MODELS.openai || ''
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore; fall through to raw wrapper
  }
  return { __raw_arguments__: raw }
}

function emptyUsage(): PiMessage['role'] extends never ? never : AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function extractTextContent(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content
  return content
    .filter((b) => b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => String(b['text']))
    .join('\n')
}

function nonVisionFallbackText(block: ContentBlock): string | null {
  const btype = block['type']
  if (btype === 'image') {
    const filename = String(block['_filename'] ?? tr('attachment_fallback.image_name'))
    const savedPath = String(block['_saved_path'] ?? '')
    const saved = savedPath ? tr('attachment_fallback.image_saved', { path: savedPath }) : ''
    return tr('attachment_fallback.image', { filename, saved })
  }
  if (btype === 'document') {
    const filename = String(block['_filename'] ?? tr('attachment_fallback.document_name'))
    const savedPath = String(block['_saved_path'] ?? '')
    const saved = savedPath ? tr('attachment_fallback.document_saved', { path: savedPath }) : ''
    return tr('attachment_fallback.document', { filename, saved })
  }
  if (btype === 'video') {
    return tr('attachment_fallback.unsupported_video')
  }
  return null
}

function replaceSentinelsDeep(node: unknown, replacements: Map<string, unknown>): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => {
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>)['type'] === 'text' &&
        typeof (item as Record<string, unknown>)['text'] === 'string'
      ) {
        const key = String((item as Record<string, unknown>)['text'])
        if (replacements.has(key)) {
          return replacements.get(key)
        }
      }
      return replaceSentinelsDeep(item, replacements)
    })
  }
  if (node && typeof node === 'object') {
    const rec = node as Record<string, unknown>
    if (
      rec['type'] === 'text' &&
      typeof rec['text'] === 'string' &&
      replacements.has(rec['text'])
    ) {
      return replacements.get(rec['text'])
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rec)) {
      out[k] = replaceSentinelsDeep(v, replacements)
    }
    return out
  }
  return node
}

function extractSingleMessageSentinel(
  message: Record<string, unknown>,
  replacements: Map<string, string[]>,
): string | null {
  if (message['role'] !== 'user') return null
  const content = message['content']
  if (typeof content === 'string') {
    return replacements.has(content) ? content : null
  }
  if (Array.isArray(content) && content.length === 1) {
    const first = content[0]
    if (
      first &&
      typeof first === 'object' &&
      !Array.isArray(first) &&
      (first as Record<string, unknown>)['type'] === 'text' &&
      typeof (first as Record<string, unknown>)['text'] === 'string'
    ) {
      const text = String((first as Record<string, unknown>)['text'])
      return replacements.has(text) ? text : null
    }
  }
  return null
}

function isAnthropicAssistantToolUse(message: Record<string, unknown>): boolean {
  if (message['role'] !== 'assistant') return false
  const content = message['content']
  if (!Array.isArray(content)) return false
  return content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Record<string, unknown>)['type'] === 'tool_use',
  )
}

function isAnthropicUserToolResult(message: Record<string, unknown>): boolean {
  if (message['role'] !== 'user') return false
  const content = message['content']
  if (!Array.isArray(content)) return false
  return content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Record<string, unknown>)['type'] === 'tool_result',
  )
}

function applyDeepSeekDeferredRefsPayload(
  body: Record<string, unknown>,
  deferredTools: readonly CapabilityDeltaTool[],
  messageReplacements: Map<string, string[]>,
): void {
  if (deferredTools.length > 0) {
    const existingTools = Array.isArray(body['tools']) ? [...(body['tools'] as unknown[])] : []
    const existingNames = new Set(
      existingTools
        .map((item) =>
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>)['name'] === 'string'
            ? String((item as Record<string, unknown>)['name'])
            : '',
        )
        .filter(Boolean),
    )
    for (const tool of deferredTools) {
      if (existingNames.has(tool.name)) continue
      existingNames.add(tool.name)
      existingTools.push({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        defer_loading: true,
      })
    }
    body['tools'] = existingTools
  }

  if (messageReplacements.size > 0 && Array.isArray(body['messages'])) {
    const rawMessages = body['messages'] as Array<Record<string, unknown>>
    const nextMessages: Array<Record<string, unknown>> = []
    const pendingSystem: Array<Record<string, unknown>> = []
    let expectingToolResult = false

    const flushPending = () => {
      if (pendingSystem.length > 0) {
        nextMessages.push(...pendingSystem)
        pendingSystem.length = 0
      }
    }

    for (const message of rawMessages) {
      const sentinel = extractSingleMessageSentinel(message, messageReplacements)
      if (sentinel) {
        const names = messageReplacements.get(sentinel)!
        const sysMsg: Record<string, unknown> = {
          role: 'system',
          content: names.map((name) => ({
            type: 'tool_addition',
            tool: { type: 'tool_reference', name },
          })),
        }
        if (expectingToolResult) {
          pendingSystem.push(sysMsg)
        } else {
          nextMessages.push(sysMsg)
        }
        continue
      }

      nextMessages.push(message)
      if (isAnthropicAssistantToolUse(message)) {
        expectingToolResult = true
      } else if (expectingToolResult && isAnthropicUserToolResult(message)) {
        expectingToolResult = false
        flushPending()
      } else {
        expectingToolResult = false
        flushPending()
      }
    }
    flushPending()
    body['messages'] = nextMessages
  }
}

export interface PiAIProviderOptions {
  name: string
  type: string
  apiKey: string
  baseUrl?: string
  defaultModel: string
  defaultHeaders?: Record<string, string>
  modelCapabilities?: ModelCapabilityDeclaration[]
  fetchImpl?: typeof fetch
  sessionId?: string
}

/**
 * LLMProvider implementation powered by `@earendil-works/pi-ai`.
 * Delegates HTTP/SSE transport, multi-API routing (OpenAI Chat Completions,
 * OpenAI Responses, Anthropic Messages, Google), thinking-effort adaptation,
 * and built-in model catalogs to `@earendil-works/pi-ai` while preserving
 * CoWorker's capability declarations, localized attachment fallbacks, and
 * OpenCode session headers.
 */
export class PiAIProvider implements LLMProvider {
  readonly name: string
  readonly type: string
  readonly defaultModel: string
  readonly apiKey: string
  readonly baseUrl?: string

  private readonly resolution: AliasResolution
  private readonly defaultHeaders: Record<string, string>
  private readonly fetchImpl?: typeof fetch
  private readonly sessionId: string
  private readonly declaredCapabilities = new Map<
    string,
    { tools?: boolean; vision?: boolean; video?: boolean }
  >()
  private readonly remoteCapabilities = new Map<
    string,
    { tools?: boolean; vision?: boolean; video?: boolean }
  >()
  private readonly modelsHub: Models

  constructor(options: PiAIProviderOptions) {
    this.name = options.name
    this.type = options.type.trim() || options.name.trim()
    this.apiKey = options.apiKey
    const explicitUrl = options.baseUrl?.trim().replace(/\/+$/, '') || ''
    this.baseUrl = explicitUrl || undefined
    this.defaultModel = options.defaultModel
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) }
    this.fetchImpl = options.fetchImpl
    this.sessionId = options.sessionId || `coworker:${randomUUID()}`
    this.resolution = resolveProviderAlias(this.type, explicitUrl)

    for (const decl of options.modelCapabilities ?? []) {
      this.declareModelCapabilities(decl.model, {
        tools: decl.tools,
        vision: decl.vision,
        video: decl.video,
      })
    }

    const wrapOpenCode = this.type === 'opencode-go' || this.type === 'opencode'
    const wrapStreams = (streams: ProviderStreams): ProviderStreams =>
      wrapOpenCode ? withOpenCodeSessionHeader(streams) : streams

    const catalogModels = this.getCatalogModels()
    const provider: Provider = createProvider({
      id: this.name,
      name: this.name,
      ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
      auth: {
        apiKey: {
          name: `${this.name} API key`,
          resolve: async () => ({
            auth: { apiKey: this.apiKey || 'unused' },
            source: 'config',
          }),
        },
      },
      models:
        catalogModels.length > 0
          ? catalogModels
          : [this.buildSyntheticModel(this.defaultModel || 'default')],
      api: {
        'openai-completions': wrapStreams(openAICompletionsApi()),
        'openai-responses': wrapStreams(openAIResponsesApi()),
        'anthropic-messages': wrapStreams(anthropicMessagesApi()),
        'google-generative-ai': wrapStreams(googleGenerativeAIApi()),
        'google-vertex': wrapStreams(googleVertexApi()),
        'mistral-conversations': wrapStreams(mistralConversationsApi()),
        'azure-openai-responses': wrapStreams(azureOpenAIResponsesApi()),
        'openai-codex-responses': wrapStreams(openAICodexResponsesApi()),
        'bedrock-converse-stream': wrapStreams(bedrockConverseStreamApi()),
      },
    })

    const hub = createModels()
    hub.setProvider(provider)
    this.modelsHub = hub
  }

  private getCatalogModels(): Model<Api>[] {
    if (!this.resolution.catalogProviderId) return []
    const builtin = BUILTIN_PROVIDERS_BY_ID.get(this.resolution.catalogProviderId)
    if (!builtin) return []
    return [...builtin.getModels()]
  }

  private findCatalogModel(modelId: string): Model<Api> | undefined {
    const models = this.getCatalogModels()
    const exact = models.find((m) => m.id === modelId)
    if (exact) return exact
    const lower = modelId.toLowerCase()
    return models.find((m) => m.id.toLowerCase() === lower)
  }

  declareModelCapabilities(
    modelId: string,
    caps: { tools?: boolean; vision?: boolean; video?: boolean },
  ): void {
    const key = modelId.trim()
    if (!key) return
    const prev = this.declaredCapabilities.get(key) ?? {}
    this.declaredCapabilities.set(key, {
      ...(caps.tools !== undefined
        ? { tools: Boolean(caps.tools) }
        : prev.tools !== undefined
          ? { tools: prev.tools }
          : {}),
      ...(caps.vision !== undefined
        ? { vision: Boolean(caps.vision) }
        : prev.vision !== undefined
          ? { vision: prev.vision }
          : {}),
      ...(caps.video !== undefined
        ? { video: Boolean(caps.video) }
        : prev.video !== undefined
          ? { video: prev.video }
          : {}),
    })
  }

  mergeRemoteModelCapabilities(caps: ModelCapabilityDeclaration[]): void {
    for (const cap of caps) {
      const key = cap.model.trim()
      if (!key) continue
      const prev = this.remoteCapabilities.get(key) ?? {}
      this.remoteCapabilities.set(key, {
        ...prev,
        ...(cap.tools !== undefined ? { tools: cap.tools } : {}),
        ...(cap.vision !== undefined ? { vision: cap.vision } : {}),
        ...(cap.video !== undefined ? { video: cap.video } : {}),
      })
    }
  }

  canUseVision(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.vision
    if (declared !== undefined) return declared

    const catalog = this.findCatalogModel(modelId)
    if (catalog) {
      return catalog.input.includes('image')
    }

    const remote = this.remoteCapabilities.get(modelId)?.vision
    if (remote !== undefined) return remote

    const t = this.type.toLowerCase()
    if (t === 'anthropic' || t === 'anthropic_compatible') return true
    if (t === 'qwen') return modelId.endsWith('-plus') || /^qwen.*vl/i.test(modelId)
    if (t === 'zhipu' || t === 'zai') return /glm-(4v|5v)/i.test(modelId)
    return false
  }

  canUseVideo(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.video
    if (declared !== undefined) return declared
    const remote = this.remoteCapabilities.get(modelId)?.video
    if (remote !== undefined) return remote
    const t = this.type.toLowerCase()
    if (t === 'qwen' || t === 'qwen-token-plan-cn') {
      return QWEN_VIDEO_MODELS.has(modelId)
    }
    return false
  }

  canUseTools(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.tools
    if (declared !== undefined) return declared
    const remote = this.remoteCapabilities.get(modelId)?.tools
    if (remote !== undefined) return remote
    return true
  }

  listModels(): string[] {
    const ids = new Set<string>()
    for (const m of this.getCatalogModels()) {
      ids.add(m.id)
    }
    if (this.defaultModel) ids.add(this.defaultModel)
    for (const id of this.declaredCapabilities.keys()) {
      ids.add(id)
    }
    return [...ids].sort()
  }

  private buildSyntheticModel(modelId: string): Model<Api> {
    const t = this.type.toLowerCase()
    let api: Api = this.resolution.fallbackApi
    let baseUrl = this.resolution.forceBaseUrl || this.resolution.defaultBaseUrl

    if ((t === 'opencode-go' || t === 'opencode') && !this.baseUrl) {
      if (modelId.toLowerCase().startsWith('claude-')) {
        api = 'anthropic-messages'
        baseUrl =
          t === 'opencode-go'
            ? 'https://opencode.ai/inference/go/anthropic'
            : 'https://opencode.ai/inference/anthropic'
      } else {
        api = 'openai-completions'
        baseUrl =
          t === 'opencode-go'
            ? 'https://opencode.ai/inference/go/openai/v1'
            : 'https://opencode.ai/inference/v1'
      }
    }

    const input: Model<Api>['input'] = this.canUseVision(modelId) ? ['text', 'image'] : ['text']
    const baseModel: Model<Api> = {
      id: modelId,
      name: modelId,
      api,
      provider: this.name,
      baseUrl,
      reasoning: true,
      input,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
      type: 'chat',
    }
    if (api === 'openai-completions' && this.resolution.compat) {
      return { ...baseModel, compat: { ...this.resolution.compat } } as Model<'openai-completions'>
    }
    if (
      api === 'anthropic-messages' &&
      ((t === 'deepseek' && baseUrl.includes('/anthropic')) ||
        baseUrl.toLowerCase().includes('api.deepseek.com'))
    ) {
      return {
        ...baseModel,
        compat: { ...DEEPSEEK_ANTHROPIC_COMPAT },
      } as Model<'anthropic-messages'>
    }
    return baseModel
  }

  private resolveModel(modelId: string): Model<Api> {
    const catalog = this.findCatalogModel(modelId)
    const visionEnabled = this.canUseVision(modelId)
    const input: Model<Api>['input'] = visionEnabled ? ['text', 'image'] : ['text']
    if (!catalog) {
      return this.buildSyntheticModel(modelId)
    }

    const t = this.type.toLowerCase()
    // DeepSeek `/anthropic` endpoint uses Anthropic Messages API with safe compat
    // (the catalog entry defaults to `openai-completions`, which would otherwise win).
    if (t === 'deepseek' && this.baseUrl?.includes('/anthropic')) {
      return {
        ...catalog,
        id: modelId,
        api: 'anthropic-messages',
        provider: this.name,
        baseUrl: this.resolution.forceBaseUrl || this.resolution.defaultBaseUrl,
        input,
        compat: { ...DEEPSEEK_ANTHROPIC_COMPAT },
      } as Model<'anthropic-messages'>
    }

    // Legacy CoWorker minimax alias uses OpenAI chat completions unless /anthropic is in URL.
    if (t === 'minimax' && !this.baseUrl?.includes('/anthropic')) {
      return {
        ...catalog,
        id: modelId,
        api: 'openai-completions',
        provider: this.name,
        baseUrl: this.resolution.forceBaseUrl || this.resolution.defaultBaseUrl,
        input,
        compat: { ...this.resolution.compat },
      } as Model<'openai-completions'>
    }

    const resolvedBaseUrl = this.resolution.forceBaseUrl || catalog.baseUrl
    return {
      ...catalog,
      provider: this.name,
      baseUrl: resolvedBaseUrl,
      input,
    }
  }

  private convertWireMessages(
    messages: WireMessage[],
    model: Model<Api>,
    hasVision: boolean,
    hasVideo: boolean,
    options: {
      topLevelTools: readonly LLMToolSpec[]
      prefixEpochId?: string
      toolDeltaMode: ToolDeltaWireMode
    },
  ): {
    piMessages: PiMessage[]
    payloadReplacements: Map<string, unknown>
    deferredToolsToAppend: CapabilityDeltaTool[]
    deferredMessageReplacements: Map<string, string[]>
  } {
    const piMessages: PiMessage[] = []
    const payloadReplacements = new Map<string, unknown>()
    const deferredToolsToAppend: CapabilityDeltaTool[] = []
    const deferredMessageReplacements = new Map<string, string[]>()
    const toolCallNames = new Map<string, string>()
    const declaredToolNames = new Set<string>(options.topLevelTools.map((t) => t.name))
    const knownToolDefs = new Map<string, LLMToolSpec>(
      options.topLevelTools.map((t) => [t.name, t]),
    )
    let sentinelCounter = 0
    const nextSentinel = (kind: string) => `__COWORKER_${kind}_${++sentinelCounter}__`

    const convertUserOrToolBlocks = (
      content: string | ContentBlock[],
    ): Array<TextContent | ImageContent> => {
      if (typeof content === 'string') {
        return [{ type: 'text', text: content }]
      }
      const blocks: Array<TextContent | ImageContent> = []
      for (const block of content) {
        const btype = block['type']
        if (!hasVision && (btype === 'image' || btype === 'document' || btype === 'video')) {
          const text = nonVisionFallbackText(block)
          if (text) blocks.push({ type: 'text', text })
          continue
        }

        if (btype === 'image') {
          const src =
            block['source'] && typeof block['source'] === 'object'
              ? (block['source'] as Record<string, unknown>)
              : null
          if (src?.['type'] === 'base64' && src['media_type'] && src['data']) {
            blocks.push({
              type: 'image',
              mimeType: String(src['media_type']),
              data: String(src['data']),
            })
          } else {
            blocks.push({ type: 'text', text: tr('attachment_fallback.unsupported_image') })
          }
          continue
        }

        if (btype === 'document') {
          const src =
            block['source'] && typeof block['source'] === 'object'
              ? (block['source'] as Record<string, unknown>)
              : null
          if (
            model.api === 'anthropic-messages' &&
            src?.['type'] === 'base64' &&
            src['media_type'] &&
            src['data']
          ) {
            const sentinel = nextSentinel('DOC')
            payloadReplacements.set(sentinel, {
              type: 'document',
              source: {
                type: 'base64',
                media_type: String(src['media_type']),
                data: String(src['data']),
              },
            })
            blocks.push({ type: 'text', text: sentinel })
          } else {
            const filename = String(block['_filename'] ?? tr('attachment_fallback.document_name'))
            const savedPath = String(block['_saved_path'] ?? '')
            const saved = savedPath
              ? tr('attachment_fallback.document_saved', { path: savedPath })
              : ''
            blocks.push({
              type: 'text',
              text: tr('attachment_fallback.pdf', {
                filename,
                note: tr('attachment_fallback.openai_pdf_note'),
                saved,
              }),
            })
          }
          continue
        }

        if (btype === 'video') {
          const src =
            block['source'] && typeof block['source'] === 'object'
              ? (block['source'] as Record<string, unknown>)
              : null
          if (
            hasVideo &&
            model.api === 'openai-completions' &&
            src?.['type'] === 'base64' &&
            src['media_type'] &&
            src['data']
          ) {
            const sentinel = nextSentinel('VIDEO')
            payloadReplacements.set(sentinel, {
              type: 'video_url',
              video_url: {
                url: `data:${String(src['media_type'])};base64,${String(src['data'])}`,
              },
            })
            blocks.push({ type: 'text', text: sentinel })
          } else {
            blocks.push({ type: 'text', text: tr('attachment_fallback.unsupported_video') })
          }
          continue
        }

        if (btype === 'text' && typeof block['text'] === 'string') {
          blocks.push({ type: 'text', text: block['text'] })
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: 'text', text: '' })
      }
      return blocks
    }

    for (const msg of messages) {
      const parsedTs = msg.timestamp ? Date.parse(msg.timestamp) : NaN
      const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now()

      const isActiveNativeDelta =
        options.toolDeltaMode !== 'text_fallback' &&
        Boolean(msg.capability_delta) &&
        Boolean(options.prefixEpochId) &&
        msg.prefix_epoch_id === options.prefixEpochId

      if (isActiveNativeDelta && msg.capability_delta) {
        const delta = msg.capability_delta

        if (options.toolDeltaMode === 'changes') {
          const addedByName = new Map<string, LLMToolSpec>()
          for (const spec of delta.added_tools ?? []) {
            knownToolDefs.set(spec.name, spec)
            declaredToolNames.add(spec.name)
            addedByName.set(spec.name, spec)
          }
          for (const spec of delta.updated_tools ?? []) {
            knownToolDefs.set(spec.name, spec)
            declaredToolNames.add(spec.name)
            addedByName.set(spec.name, spec)
          }
          for (const name of delta.re_enabled_tools ?? []) {
            if (!addedByName.has(name)) {
              const known = knownToolDefs.get(name)
              if (known) addedByName.set(name, known)
            }
          }
          const toolsAdded = [...addedByName.values()]
          const toolsRemoved = (delta.removed_tools ?? [])
            .filter((name) => !addedByName.has(name))
            .map((name) => ({ name }))
          const supplement = delta.native_supplement_text?.trim() ?? ''
          if (toolsAdded.length > 0 || toolsRemoved.length > 0 || supplement.length > 0) {
            const sysMsg: SystemMessage = {
              role: 'system',
              content: supplement,
              ...(toolsAdded.length > 0 ? { toolsAdded } : {}),
              ...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
              timestamp: ts,
            }
            piMessages.push(sysMsg)
          }
          continue
        }

        if (options.toolDeltaMode === 'additions') {
          const toolsAdded: LLMToolSpec[] = []
          for (const spec of delta.added_tools ?? []) {
            if (declaredToolNames.has(spec.name)) continue
            declaredToolNames.add(spec.name)
            knownToolDefs.set(spec.name, spec)
            toolsAdded.push(spec)
          }
          const supplement = delta.additive_supplement_text?.trim() ?? ''
          if (toolsAdded.length > 0 || supplement.length > 0) {
            const sysMsg: SystemMessage = {
              role: 'system',
              content: supplement,
              ...(toolsAdded.length > 0 ? { toolsAdded } : {}),
              timestamp: ts,
            }
            piMessages.push(sysMsg)
          }
          continue
        }

        if (options.toolDeltaMode === 'deferred_refs') {
          const newRefNames: string[] = []
          for (const spec of delta.added_tools ?? []) {
            if (declaredToolNames.has(spec.name)) continue
            declaredToolNames.add(spec.name)
            knownToolDefs.set(spec.name, spec)
            deferredToolsToAppend.push(spec)
            newRefNames.push(spec.name)
          }
          if (newRefNames.length > 0) {
            const sentinel = nextSentinel('DEFERRED_TOOLS')
            deferredMessageReplacements.set(sentinel, newRefNames)
            piMessages.push({ role: 'user', content: sentinel, timestamp: ts })
          }
          const supplement = delta.additive_supplement_text?.trim() ?? ''
          if (supplement.length > 0) {
            piMessages.push({ role: 'user', content: supplement, timestamp: ts })
          }
          continue
        }
      }

      if (msg.role === 'user' || msg.role === 'system') {
        const converted: UserMessage =
          typeof msg.content === 'string'
            ? { role: 'user', content: msg.content, timestamp: ts }
            : { role: 'user', content: convertUserOrToolBlocks(msg.content), timestamp: ts }
        piMessages.push(converted)
        continue
      }

      if (msg.role === 'assistant') {
        const content: AssistantMessage['content'] = []
        if (msg.reasoning_content) {
          content.push({
            type: 'thinking',
            thinking: msg.reasoning_content,
            thinkingSignature: 'reasoning_content',
          })
        }
        const txt = extractTextContent(msg.content)
        if (txt) {
          content.push({ type: 'text', text: txt })
        }
        for (const tc of msg.tool_calls ?? []) {
          const id = String(tc['id'] ?? '')
          const fn =
            tc['function'] && typeof tc['function'] === 'object'
              ? (tc['function'] as Record<string, unknown>)
              : {}
          const name = String(fn['name'] ?? '')
          const rawArgs = String(fn['arguments'] ?? '{}')
          if (id && name) toolCallNames.set(id, name)
          const call: PiToolCall = {
            type: 'toolCall',
            id,
            name,
            arguments: safeParseJsonObject(rawArgs) as PiToolCall['arguments'],
          }
          content.push(call)
        }
        const assistantMsg: AssistantMessage = {
          role: 'assistant',
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyUsage(),
          stopReason: (msg.tool_calls?.length ?? 0) > 0 ? 'toolUse' : 'stop',
          timestamp: ts,
        }
        piMessages.push(assistantMsg)
        continue
      }

      if (msg.role === 'tool') {
        const toolCallId = msg.tool_call_id ?? ''
        const toolName = toolCallNames.get(toolCallId) ?? 'tool'
        const toolResult: ToolResultMessage = {
          role: 'toolResult',
          toolCallId,
          toolName,
          content: convertUserOrToolBlocks(msg.content),
          isError: false,
          timestamp: ts,
        }
        piMessages.push(toolResult)
      }
    }

    return {
      piMessages,
      payloadReplacements,
      deferredToolsToAppend,
      deferredMessageReplacements,
    }
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    const modelId = request.model?.trim() || this.defaultModel
    const model = this.resolveModel(modelId)
    const hasVision = this.canUseVision(modelId)
    const hasVideo = this.canUseVideo(modelId)
    const topLevelTools = request.tools ?? []
    const toolDeltaMode = resolveToolDeltaMode(this.type, model, topLevelTools.length)

    const { piMessages, payloadReplacements, deferredToolsToAppend, deferredMessageReplacements } =
      this.convertWireMessages(request.messages, model, hasVision, hasVideo, {
        topLevelTools,
        prefixEpochId: request.prefixEpochId,
        toolDeltaMode,
      })

    const context: Context = {
      ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
      messages: piMessages,
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          }
        : {}),
    }

    const headers: Record<string, string> = {
      'User-Agent': `Coworker/${coworkerVersion()}`,
      ...this.defaultHeaders,
      ...(this.type === 'opencode-go' || this.type === 'opencode'
        ? { 'x-opencode-session': this.sessionId }
        : {}),
    }

    // An unset effort sends no reasoning level at all, keeping the provider's
    // default request shape (Python `thinking.py:resolve_effort`); it used to
    // force `medium` on every reasoning model.
    const thinkingRequest = parseThinkingRequest(request.thinkingEffort)
    const reasoning = THINKING_LEVEL_SET.has(thinkingRequest.effort as ThinkingLevel)
      ? (thinkingRequest.effort as ThinkingLevel)
      : undefined
    const catalogModel = this.findCatalogModel(modelId)
    const toolsForCacheKey = (request.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
    let lastHttpStatus: number | null = null
    let lastRetryAfterMs: number | null = null
    const streamOpts: SimpleStreamOptions = {
      apiKey: this.apiKey || undefined,
      maxTokens: request.maxTokens,
      signal: request.signal,
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      sessionId: this.sessionId,
      headers,
      ...(reasoning ? { reasoning } : {}),
      onResponse: (response) => {
        if (typeof response.status === 'number' && Number.isFinite(response.status)) {
          lastHttpStatus = response.status
        }
        const parsedRetryAfter = parseRetryAfterMs(response.headers)
        if (parsedRetryAfter !== null) {
          lastRetryAfterMs = parsedRetryAfter
        }
      },
      onPayload: (payload) => {
        let next = payload
        if (payloadReplacements.size > 0) {
          next = replaceSentinelsDeep(next, payloadReplacements)
        }
        if (!next || typeof next !== 'object' || Array.isArray(next)) return next
        const body = next as Record<string, unknown>
        if (deferredToolsToAppend.length > 0 || deferredMessageReplacements.size > 0) {
          applyDeepSeekDeferredRefsPayload(body, deferredToolsToAppend, deferredMessageReplacements)
        }
        applyThinkingPolicy(body, {
          providerType: this.type.toLowerCase(),
          api: String(model.api),
          modelId,
          baseUrl: model.baseUrl,
          catalog: catalogModel
            ? {
                reasoning: Boolean(catalogModel.reasoning),
                hasThinkingLevelMap: catalogModel.thinkingLevelMap != null,
              }
            : null,
          request: thinkingRequest,
        })
        // Only where pi-ai itself would send a cache key (OpenAI family).
        if (body['prompt_cache_key'] !== undefined) {
          body['prompt_cache_key'] = stablePromptCacheKey({
            provider: this.name,
            model: modelId,
            systemPrompt: request.systemPrompt ?? '',
            tools: toolsForCacheKey,
          })
        }
        return body
      },
    }

    const res = await this.modelsHub.completeSimple(model, context, streamOpts)

    if (res.stopReason === 'aborted') {
      throw request.signal?.reason ?? new DOMException('Aborted', 'AbortError')
    }
    if (res.stopReason === 'error') {
      const rawMessage = res.errorMessage || `Provider ${this.name} request failed`
      const category = classifyProviderResponseError({
        message: rawMessage,
        statusCode: lastHttpStatus,
        isOverflow: isContextOverflow(res, model.contextWindow),
        isRetryable: isRetryableAssistantError(res),
      })
      throw new LLMRequestError(rawMessage, {
        category,
        statusCode: lastHttpStatus ?? undefined,
        retryAfterMs: lastRetryAfterMs ?? undefined,
        provider: this.name,
        model: modelId,
        rawMessage,
      })
    }

    const textParts: string[] = []
    const thinkingParts: string[] = []
    const toolCalls: ToolCall[] = []
    for (const block of res.content) {
      if (block.type === 'text') {
        textParts.push(block.text)
      } else if (block.type === 'thinking') {
        thinkingParts.push(block.thinking)
      } else if (block.type === 'toolCall') {
        if (block.argumentsError) {
          log.warn(`Failed to parse tool call arguments for '${block.name}':`, block.argumentsError)
        }
        const args = block.argumentsError
          ? { __parse_error__: block.argumentsError }
          : block.arguments &&
              typeof block.arguments === 'object' &&
              !Array.isArray(block.arguments)
            ? (block.arguments as Record<string, unknown>)
            : {}
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: args,
        })
      }
    }

    const inputTokens =
      (res.usage.input || 0) + (res.usage.cacheRead || 0) + (res.usage.cacheWrite || 0)
    const usage: Record<string, number> = {
      input_tokens: inputTokens,
      output_tokens: res.usage.output || 0,
      cached_tokens: res.usage.cacheRead || 0,
    }
    if (typeof res.usage.reasoning === 'number' && res.usage.reasoning > 0) {
      usage['reasoning_tokens'] = res.usage.reasoning
    }

    return {
      content: textParts.join(''),
      toolCalls,
      stopReason:
        toolCalls.length > 0 ? 'tool_use' : res.stopReason === 'length' ? 'max_tokens' : 'end_turn',
      model: res.responseModel || res.model || modelId,
      provider: this.name,
      usage,
      reasoningContent: thinkingParts.length > 0 ? thinkingParts.join('') : null,
    }
  }
}
