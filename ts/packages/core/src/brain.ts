import type { ToolCall, WireMessage } from '@coworker/contracts'
import type { ExtractedFact, MemoryFactExtractor } from '@coworker/memory'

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
  signal?: AbortSignal
}

export interface LLMProvider {
  readonly name: string
  readonly defaultModel: string
  complete(request: LLMCompleteRequest): Promise<LLMResponse>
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
    const messages = request.systemPrompt
      ? [{ role: 'system', content: request.systemPrompt }, ...request.messages]
      : request.messages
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
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...this.defaultHeaders,
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        ...(tools ? { tools } : {}),
        ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      }),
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
          tool_calls?: Array<{
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const choice = data.choices?.[0]
    const msg = choice?.message
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>
      } catch {
        args = {}
      }
      return {
        id: tc.id ?? '',
        name: tc.function?.name ?? '',
        arguments: args,
      }
    })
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
      usage: {
        input_tokens: data.usage?.prompt_tokens ?? 0,
        output_tokens: data.usage?.completion_tokens ?? 0,
      },
      reasoningContent: msg?.reasoning_content ?? null,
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

  constructor(defaultProvider = '', defaultModel = '') {
    this.activeProvider = defaultProvider
    this.activeModel = defaultModel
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
  ): Promise<LLMResponse> {
    const candidates: Array<{ provider: string; model: string }> = [
      { provider: this.activeProvider, model: this.activeModel },
    ]
    for (const fb of this.fallbacks) {
      const [p, m] = fb.split('/', 2)
      if (p) candidates.push({ provider: p, model: m ?? '' })
    }

    let lastError: unknown = new Error('No LLM provider configured')
    for (const candidate of candidates) {
      const provider = this.providers.get(candidate.provider)
      if (!provider) {
        lastError = new Error(`Provider not found: ${candidate.provider}`)
        continue
      }
      const controller = new AbortController()
      this.inflightController = controller
      const combined = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal
      try {
        return await provider.complete({
          messages,
          systemPrompt,
          tools,
          model: candidate.model || provider.defaultModel,
          signal: combined,
        })
      } catch (err) {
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
