import type { ContentBlock, ToolCall, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { ExtractedFact, MemoryFactExtractor } from '@coworker/memory'

const WEEKDAY_KEYS = [
  'calendar.sunday',
  'calendar.monday',
  'calendar.tuesday',
  'calendar.wednesday',
  'calendar.thursday',
  'calendar.friday',
  'calendar.saturday',
] as const

export interface LLMResponse {
  content: string
  toolCalls: ToolCall[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
  model: string
  provider: string
  usage: Record<string, number>
  reasoningContent: string | null
}

export interface LLMToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface LLMCompleteRequest {
  messages: WireMessage[]
  systemPrompt?: string
  tools?: LLMToolSpec[]
  model?: string
  maxTokens?: number
  thinkingEffort?: string | null
  signal?: AbortSignal
}

export interface LLMProvider {
  readonly name: string
  readonly defaultModel: string
  complete(request: LLMCompleteRequest): Promise<LLMResponse>
}

export class ModelCallSuspendedError extends Error {
  constructor(message = 'Model call suspended by admin pause') {
    super(message)
    this.name = 'ModelCallSuspendedError'
  }
}

export function formatTimestampPrefix(isoOrDate?: string | Date): string {
  const d = isoOrDate instanceof Date ? isoOrDate : isoOrDate ? new Date(isoOrDate) : new Date()
  const safe = Number.isNaN(d.getTime()) ? new Date() : d
  const pad = (n: number) => String(n).padStart(2, '0')
  const datePart = `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}`
  const timePart = `${pad(safe.getHours())}:${pad(safe.getMinutes())}:${pad(safe.getSeconds())}`
  const weekdayKey = WEEKDAY_KEYS[safe.getDay()] ?? 'calendar.monday'
  return `[${datePart} ${timePart} ${tr(weekdayKey)}] `
}

export function prependMessageTimestamps(messages: WireMessage[]): WireMessage[] {
  return messages.map((m) => {
    if (m.role !== 'user') return m
    const prefix = formatTimestampPrefix(m.timestamp)
    if (typeof m.content === 'string') {
      return { ...m, content: `${prefix}${m.content}` }
    }
    const blocks: ContentBlock[] = [{ type: 'text', text: prefix.trimEnd() }, ...m.content]
    return { ...m, content: blocks }
  })
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { __parse_error__: 'Tool arguments must be a JSON object', __raw_arguments__: raw }
  } catch (err) {
    return {
      __parse_error__: err instanceof Error ? err.message : String(err),
      __raw_arguments__: raw,
    }
  }
}

function adaptOpenAIContent(content: string | ContentBlock[]): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content
  const result: Array<Record<string, unknown>> = []
  for (const block of content) {
    const blockType = block['type']
    if (blockType === 'image') {
      const source =
        block['source'] && typeof block['source'] === 'object'
          ? (block['source'] as Record<string, unknown>)
          : null
      if (source?.['type'] === 'base64' && source['media_type'] && source['data']) {
        result.push({
          type: 'image_url',
          image_url: { url: `data:${String(source['media_type'])};base64,${String(source['data'])}` },
        })
      } else {
        result.push({ type: 'text', text: tr('attachment_fallback.unsupported_image') })
      }
    } else if (blockType === 'document') {
      const filename = String(block['_filename'] ?? tr('attachment_fallback.document_name'))
      const savedPath = String(block['_saved_path'] ?? '')
      const saved = savedPath ? tr('attachment_fallback.document_saved', { path: savedPath }) : ''
      result.push({
        type: 'text',
        text: tr('attachment_fallback.pdf', {
          filename,
          note: tr('attachment_fallback.openai_pdf_note'),
          saved,
        }),
      })
    } else {
      const cleaned: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(block)) {
        if (!k.startsWith('_')) cleaned[k] = v
      }
      result.push(cleaned)
    }
  }
  return result
}

export function sanitizeMessagesForOpenAI(
  messages: WireMessage[],
  systemPrompt?: string,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt })
  }
  for (const msg of messages) {
    const apiMsg: Record<string, unknown> = {
      role: msg.role === 'system' ? 'user' : msg.role,
      content:
        msg.role === 'user' || msg.role === 'system' || msg.role === 'tool'
          ? adaptOpenAIContent(msg.content)
          : msg.content,
    }
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      apiMsg['tool_calls'] = msg.tool_calls
    }
    if (msg.tool_call_id) {
      apiMsg['tool_call_id'] = msg.tool_call_id
    }
    if (msg.reasoning_content) {
      apiMsg['reasoning_content'] = msg.reasoning_content
    }
    out.push(apiMsg)
  }
  return out
}

export function splitProviderModel(entry: string): { provider: string; model: string } {
  const trimmed = entry.trim()
  const slashIdx = trimmed.indexOf('/')
  if (slashIdx < 0) return { provider: trimmed, model: '' }
  return {
    provider: trimmed.slice(0, slashIdx).trim(),
    model: trimmed.slice(slashIdx + 1).trim(),
  }
}

export class MockLLMProvider implements LLMProvider {
  readonly name: string
  readonly defaultModel: string
  private readonly responder: (req: LLMCompleteRequest) => string | LLMResponse

  constructor(
    name = 'mock',
    defaultModel = 'mock-model',
    responder: (req: LLMCompleteRequest) => string | LLMResponse = () => 'mock response',
  ) {
    this.name = name
    this.defaultModel = defaultModel
    this.responder = responder
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    if (request.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const out = this.responder(request)
    if (typeof out !== 'string') return out
    return {
      content: out,
      toolCalls: [],
      stopReason: 'end_turn',
      model: request.model ?? this.defaultModel,
      provider: this.name,
      usage: { input_tokens: 10, output_tokens: 10 },
      reasoningContent: null,
    }
  }
}

export interface OpenAICompatProviderOptions {
  name: string
  apiKey: string
  baseUrl: string
  defaultModel: string
  defaultHeaders?: Record<string, string>
  fetchImpl?: typeof fetch
}

export class OpenAICompatProvider implements LLMProvider {
  readonly name: string
  readonly defaultModel: string
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly defaultHeaders: Record<string, string>
  private readonly fetchImpl: typeof fetch

  constructor(options: OpenAICompatProviderOptions) {
    this.name = options.name
    this.defaultModel = options.defaultModel
    this.apiKey = options.apiKey
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    const model = request.model || this.defaultModel
    const messages = sanitizeMessagesForOpenAI(request.messages, request.systemPrompt)
    const tools =
      request.tools && request.tools.length > 0
        ? request.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }))
        : undefined
    const body: Record<string, unknown> = {
      model,
      messages,
      ...(tools ? { tools } : {}),
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
    }
    if (
      request.thinkingEffort &&
      request.thinkingEffort !== 'none' &&
      request.thinkingEffort !== 'auto'
    ) {
      body['reasoning_effort'] = request.thinkingEffort
    }
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...this.defaultHeaders,
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: request.signal,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText)
      throw new Error(`Provider ${this.name} HTTP ${res.status}: ${detail}`)
    }
    const data = (await res.json()) as {
      model?: string
      choices?: Array<{
        finish_reason?: string
        message?: {
          content?: string | null
          reasoning_content?: string | null
          reasoning?: string | null
          tool_calls?: Array<{
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
        completion_tokens_details?: { reasoning_tokens?: number }
      }
    }
    const choice = data.choices?.[0]
    const msg = choice?.message
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id ?? '',
      name: tc.function?.name ?? '',
      arguments: parseToolArguments(tc.function?.arguments ?? '{}'),
    }))
    const usage: Record<string, number> = {
      input_tokens: data.usage?.prompt_tokens ?? 0,
      output_tokens: data.usage?.completion_tokens ?? 0,
      cached_tokens: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    }
    const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens
    if (typeof reasoningTokens === 'number') {
      usage['reasoning_tokens'] = reasoningTokens
    }
    const reasoningContent =
      (typeof msg?.reasoning_content === 'string' && msg.reasoning_content) ||
      (typeof msg?.reasoning === 'string' && msg.reasoning) ||
      null
    return {
      content: msg?.content ?? '',
      toolCalls,
      stopReason:
        toolCalls.length > 0
          ? 'tool_use'
          : choice?.finish_reason === 'length'
            ? 'max_tokens'
            : 'end_turn',
      model: data.model ?? model,
      provider: this.name,
      usage,
      reasoningContent,
    }
  }
}

export interface ModelConfigSnapshot {
  provider: string
  model: string
  thinking_effort: string | null
  fallbacks: string[]
  summary: {
    provider: string | null
    model: string | null
    thinking: boolean | null
    thinking_effort: string | null
  }
  vision: {
    provider: string | null
    model: string | null
    thinking: boolean | null
    thinking_effort: string | null
  }
}

export type UsageListener = (event: {
  scope: string
  provider: string
  model: string
  usage: Record<string, number>
  durationMs: number
}) => void

export class Brain implements MemoryFactExtractor {
  private readonly providers = new Map<string, LLMProvider>()
  private activeProvider: string
  private activeModel: string
  private thinkingEffort: string | null = null
  private fallbacks: string[] = []
  private summaryConfig: ModelConfigSnapshot['summary'] = {
    provider: null,
    model: null,
    thinking: null,
    thinking_effort: null,
  }
  private visionConfig: ModelConfigSnapshot['vision'] = {
    provider: null,
    model: null,
    thinking: null,
    thinking_effort: null,
  }
  private inflightController: AbortController | null = null
  private mainCallsSuspended = false
  private readonly usageListeners = new Set<UsageListener>()
  messageTimePrefix: boolean

  constructor(defaultProvider = '', defaultModel = '', options: { messageTimePrefix?: boolean } = {}) {
    this.activeProvider = defaultProvider
    this.activeModel = defaultModel
    this.messageTimePrefix = options.messageTimePrefix ?? true
  }

  onUsage(listener: UsageListener): () => void {
    this.usageListeners.add(listener)
    return () => {
      this.usageListeners.delete(listener)
    }
  }

  suspendMainCalls(): number {
    this.mainCallsSuspended = true
    if (this.inflightController) {
      this.inflightController.abort(new ModelCallSuspendedError())
      return 1
    }
    return 0
  }

  resumeMainCalls(): void {
    this.mainCallsSuspended = false
  }

  get currentProvider(): string {
    return this.activeProvider
  }

  get currentModel(): string {
    return this.activeModel
  }

  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.name, provider)
    if (!this.activeProvider) {
      this.activeProvider = provider.name
      this.activeModel = provider.defaultModel
    }
  }

  listProviders(): string[] {
    return [...this.providers.keys()]
  }

  switchModel(providerName: string, modelId = ''): void {
    const provider = this.providers.get(providerName)
    if (!provider) {
      throw new Error(`Unknown provider: ${providerName}`)
    }
    this.activeProvider = provider.name
    this.activeModel = modelId.trim() || provider.defaultModel
    this.inflightController?.abort(new Error('model switched'))
  }

  updateModelConfig(patch: {
    thinking_effort?: string | null
    fallbacks?: string[] | null
    summary?: Partial<ModelConfigSnapshot['summary']> | null
    vision?: Partial<ModelConfigSnapshot['vision']> | null
  }): ModelConfigSnapshot {
    if (patch.thinking_effort !== undefined) this.thinkingEffort = patch.thinking_effort
    if (patch.fallbacks !== undefined && patch.fallbacks !== null) {
      this.fallbacks = [...patch.fallbacks]
    }
    if (patch.summary) {
      this.summaryConfig = { ...this.summaryConfig, ...patch.summary }
    }
    if (patch.vision) {
      this.visionConfig = { ...this.visionConfig, ...patch.vision }
    }
    return this.modelConfigSnapshot()
  }

  modelConfigSnapshot(): ModelConfigSnapshot {
    return {
      provider: this.activeProvider,
      model: this.activeModel,
      thinking_effort: this.thinkingEffort,
      fallbacks: [...this.fallbacks],
      summary: { ...this.summaryConfig },
      vision: { ...this.visionConfig },
    }
  }

  async think(
    messages: WireMessage[],
    systemPrompt = '',
    signal?: AbortSignal,
    tools?: LLMToolSpec[],
    scope = 'main',
  ): Promise<LLMResponse> {
    if (scope === 'main' && this.mainCallsSuspended) {
      throw new ModelCallSuspendedError()
    }
    const preparedMessages = this.messageTimePrefix
      ? prependMessageTimestamps(messages)
      : messages

    const candidates: Array<{ provider: string; model: string }> = [
      { provider: this.activeProvider, model: this.activeModel },
    ]
    for (const fb of this.fallbacks) {
      const parsed = splitProviderModel(fb)
      if (parsed.provider) candidates.push(parsed)
    }

    let lastError: unknown = new Error('No LLM provider configured')
    for (const candidate of candidates) {
      const provider = this.providers.get(candidate.provider)
      if (!provider) {
        lastError = new Error(`Provider not found: ${candidate.provider}`)
        continue
      }
      const controller = new AbortController()
      if (scope === 'main') {
        this.inflightController = controller
      }
      const combined = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal
      const started = Date.now()
      try {
        const response = await provider.complete({
          messages: preparedMessages,
          systemPrompt,
          tools,
          model: candidate.model || provider.defaultModel,
          thinkingEffort: this.thinkingEffort,
          signal: combined,
        })
        const durationMs = Math.max(0, Date.now() - started)
        for (const listener of this.usageListeners) {
          try {
            listener({
              scope,
              provider: response.provider,
              model: response.model,
              usage: response.usage,
              durationMs,
            })
          } catch {
            // ignore listener error
          }
        }
        return response
      } catch (err) {
        if (
          controller.signal.aborted &&
          controller.signal.reason instanceof ModelCallSuspendedError
        ) {
          throw controller.signal.reason
        }
        if (signal?.aborted) throw err
        lastError = err
      } finally {
        if (this.inflightController === controller) {
          this.inflightController = null
        }
      }
    }
    throw lastError
  }

  /**
   * Implements MemoryFactExtractor so @coworker/memory reuses Coworker's own Brain
   * with exact usage accounting and AbortSignal cancellation.
   */
  async extractFacts(
    input: string,
    signal?: AbortSignal,
  ): Promise<{ facts: ExtractedFact[]; usage?: Record<string, number> }> {
    const res = await this.think(
      [{ role: 'user', content: input }],
      'Extract durable factual statements as a JSON array of strings. Return [] if none.',
      signal,
      undefined,
      'memory_extract',
    )
    let facts: ExtractedFact[] = []
    try {
      const parsed = JSON.parse(res.content) as unknown
      if (Array.isArray(parsed)) {
        facts = parsed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((content) => ({ content: content.trim() }))
      }
    } catch {
      if (res.content.trim()) {
        facts = [{ content: res.content.trim() }]
      }
    }
    return { facts, usage: res.usage }
  }
}
