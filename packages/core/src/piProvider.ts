import { randomUUID } from 'node:crypto'
import type { ContentBlock, ToolCall, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  clampThinkingLevel,
  createModels,
  createProvider,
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
  ModelCapabilityDeclaration,
} from './brain.js'
import { DEFAULT_PROVIDER_BASE_URLS } from './config.js'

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

const BUILTIN_PROVIDERS_BY_ID: Map<string, Provider> = (() => {
  const map = new Map<string, Provider>()
  for (const p of builtinProviders()) {
    map.set(p.id, p)
  }
  return map
})()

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
  ): { piMessages: PiMessage[]; payloadReplacements: Map<string, unknown> } {
    const piMessages: PiMessage[] = []
    const payloadReplacements = new Map<string, unknown>()
    const toolCallNames = new Map<string, string>()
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

    return { piMessages, payloadReplacements }
  }

  private resolveThinkingLevel(
    requestEffort: string | null | undefined,
    model: Model<Api>,
  ): ThinkingLevel | undefined {
    const effort = requestEffort?.trim().toLowerCase() || ''
    if (effort === 'none' || effort === 'off') {
      return undefined
    }
    if (THINKING_LEVEL_SET.has(effort as ThinkingLevel)) {
      return effort as ThinkingLevel
    }
    if ((effort === '' || effort === 'auto') && model.reasoning) {
      const clamped = clampThinkingLevel(model, 'medium')
      return clamped === 'off' ? undefined : clamped
    }
    return undefined
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    const modelId = request.model?.trim() || this.defaultModel
    const model = this.resolveModel(modelId)
    const hasVision = this.canUseVision(modelId)
    const hasVideo = this.canUseVideo(modelId)

    const { piMessages, payloadReplacements } = this.convertWireMessages(
      request.messages,
      model,
      hasVision,
      hasVideo,
    )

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
      'User-Agent': 'Coworker/0.4.9',
      ...this.defaultHeaders,
      ...(this.type === 'opencode-go' || this.type === 'opencode'
        ? { 'x-opencode-session': this.sessionId }
        : {}),
    }

    const reasoning = this.resolveThinkingLevel(request.thinkingEffort, model)
    const streamOpts: SimpleStreamOptions = {
      apiKey: this.apiKey || undefined,
      maxTokens: request.maxTokens,
      signal: request.signal,
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      sessionId: this.sessionId,
      headers,
      ...(reasoning ? { reasoning } : {}),
      ...(payloadReplacements.size > 0
        ? {
            onPayload: (payload) => replaceSentinelsDeep(payload, payloadReplacements),
          }
        : {}),
    }

    const res = await this.modelsHub.completeSimple(model, context, streamOpts)

    if (res.stopReason === 'aborted') {
      throw request.signal?.reason ?? new DOMException('Aborted', 'AbortError')
    }
    if (res.stopReason === 'error') {
      throw new Error(res.errorMessage || `Provider ${this.name} request failed`)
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
