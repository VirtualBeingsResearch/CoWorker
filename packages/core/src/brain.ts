import { existsSync, readFileSync } from 'node:fs'
import type { ContentBlock, MemoryRecord, ToolCall, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { ExtractedFact, MemoryFactExtractor, ReconciledMemoryOp } from '@coworker/memory'
import { DEFAULT_PROVIDER_BASE_URLS } from './config.js'
import { PiAIProvider, resolveProviderBaseUrl } from './piProvider.js'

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

export interface ModelCapabilityDeclaration {
  model: string
  tools?: boolean
  vision?: boolean
  video?: boolean
}

export function parseModelCapabilities(raw: unknown): ModelCapabilityDeclaration[] {
  if (!Array.isArray(raw)) return []
  const out: ModelCapabilityDeclaration[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const model = typeof rec['model'] === 'string' ? rec['model'].trim() : ''
    if (!model) continue
    out.push({
      model,
      ...(typeof rec['tools'] === 'boolean' ? { tools: rec['tools'] } : {}),
      ...(typeof rec['vision'] === 'boolean' ? { vision: rec['vision'] } : {}),
      ...(typeof rec['video'] === 'boolean' ? { video: rec['video'] } : {}),
    })
  }
  return out
}

export interface LLMProvider {
  readonly name: string
  readonly type?: string
  readonly defaultModel: string
  readonly apiKey?: string
  readonly baseUrl?: string
  complete(request: LLMCompleteRequest): Promise<LLMResponse>
  listModels?(): string[]
  canUseVision?(modelId: string): boolean
  canUseVideo?(modelId: string): boolean
  canUseTools?(modelId: string): boolean
  declareModelCapabilities?(
    modelId: string,
    caps: { tools?: boolean; vision?: boolean; video?: boolean },
  ): void
  mergeRemoteModelCapabilities?(caps: ModelCapabilityDeclaration[]): void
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

function adaptNonVisionBlock(block: ContentBlock): Record<string, unknown> | null {
  const btype = block['type']
  if (btype === 'image') {
    const filename = String(block['_filename'] ?? tr('attachment_fallback.image_name'))
    const savedPath = String(block['_saved_path'] ?? '')
    const saved = savedPath ? tr('attachment_fallback.image_saved', { path: savedPath }) : ''
    return { type: 'text', text: tr('attachment_fallback.image', { filename, saved }) }
  }
  if (btype === 'document') {
    const filename = String(block['_filename'] ?? tr('attachment_fallback.document_name'))
    const savedPath = String(block['_saved_path'] ?? '')
    const saved = savedPath ? tr('attachment_fallback.document_saved', { path: savedPath }) : ''
    return { type: 'text', text: tr('attachment_fallback.document', { filename, saved }) }
  }
  if (btype === 'video') {
    return { type: 'text', text: tr('attachment_fallback.unsupported_video') }
  }
  return null
}

function adaptOpenAIContent(
  content: string | ContentBlock[],
  canUseVision = true,
  canUseVideo = false,
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content
  const result: Array<Record<string, unknown>> = []
  for (const block of content) {
    const blockType = block['type']
    if (
      !canUseVision &&
      (blockType === 'image' || blockType === 'document' || blockType === 'video')
    ) {
      const fallback = adaptNonVisionBlock(block)
      if (fallback) result.push(fallback)
      continue
    }
    if (blockType === 'image') {
      const source =
        block['source'] && typeof block['source'] === 'object'
          ? (block['source'] as Record<string, unknown>)
          : null
      if (source?.['type'] === 'base64' && source['media_type'] && source['data']) {
        result.push({
          type: 'image_url',
          image_url: {
            url: `data:${String(source['media_type'])};base64,${String(source['data'])}`,
          },
        })
      } else {
        result.push({ type: 'text', text: tr('attachment_fallback.unsupported_image') })
      }
    } else if (blockType === 'video') {
      const source =
        block['source'] && typeof block['source'] === 'object'
          ? (block['source'] as Record<string, unknown>)
          : null
      if (canUseVideo && source?.['type'] === 'base64' && source['media_type'] && source['data']) {
        result.push({
          type: 'video_url',
          video_url: {
            url: `data:${String(source['media_type'])};base64,${String(source['data'])}`,
          },
        })
      } else {
        result.push({ type: 'text', text: tr('attachment_fallback.unsupported_video') })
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
  options: { canUseVision?: boolean; canUseVideo?: boolean } = {},
): Array<Record<string, unknown>> {
  const canUseVision = options.canUseVision ?? true
  const canUseVideo = options.canUseVideo ?? false
  const out: Array<Record<string, unknown>> = []
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt })
  }
  for (const msg of messages) {
    const apiMsg: Record<string, unknown> = {
      role: msg.role === 'system' ? 'user' : msg.role,
      content:
        msg.role === 'user' || msg.role === 'system' || msg.role === 'tool'
          ? adaptOpenAIContent(msg.content, canUseVision, canUseVideo)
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

export interface MockLLMProviderOptions {
  type?: string
  supportsVision?: boolean | ((modelId: string) => boolean)
  supportsVideo?: boolean | ((modelId: string) => boolean)
  supportsTools?: boolean | ((modelId: string) => boolean)
  models?: string[]
}

type MaybePromise<T> = T | Promise<T>

export class MockLLMProvider implements LLMProvider {
  readonly name: string
  readonly type: string
  readonly defaultModel: string
  private readonly responder: (req: LLMCompleteRequest) => MaybePromise<string | LLMResponse>
  private readonly supportsVisionFn: (modelId: string) => boolean
  private readonly supportsVideoFn: (modelId: string) => boolean
  private readonly supportsToolsFn: (modelId: string) => boolean
  private readonly staticModels: string[]
  private readonly declaredCapabilities = new Map<
    string,
    { tools?: boolean; vision?: boolean; video?: boolean }
  >()

  constructor(
    name = 'mock',
    defaultModel = 'mock-model',
    responder: (req: LLMCompleteRequest) => MaybePromise<string | LLMResponse> = () =>
      'mock response',
    options: MockLLMProviderOptions = {},
  ) {
    this.name = name
    this.type = options.type ?? name
    this.defaultModel = defaultModel
    this.responder = responder
    this.supportsVisionFn =
      typeof options.supportsVision === 'function'
        ? options.supportsVision
        : () => (typeof options.supportsVision === 'boolean' ? options.supportsVision : true)
    this.supportsVideoFn =
      typeof options.supportsVideo === 'function'
        ? options.supportsVideo
        : () => (typeof options.supportsVideo === 'boolean' ? options.supportsVideo : false)
    this.supportsToolsFn =
      typeof options.supportsTools === 'function'
        ? options.supportsTools
        : () => (typeof options.supportsTools === 'boolean' ? options.supportsTools : true)
    this.staticModels = options.models ? [...options.models] : [defaultModel]
  }

  declareModelCapabilities(
    modelId: string,
    caps: { tools?: boolean; vision?: boolean; video?: boolean },
  ): void {
    const key = modelId.trim()
    if (!key) return
    const prev = this.declaredCapabilities.get(key) ?? {}
    this.declaredCapabilities.set(key, { ...prev, ...caps })
  }

  canUseVision(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.vision
    return declared !== undefined ? declared : this.supportsVisionFn(modelId)
  }

  canUseVideo(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.video
    return declared !== undefined ? declared : this.supportsVideoFn(modelId)
  }

  canUseTools(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.tools
    return declared !== undefined ? declared : this.supportsToolsFn(modelId)
  }

  listModels(): string[] {
    return [
      ...new Set([this.defaultModel, ...this.staticModels, ...this.declaredCapabilities.keys()]),
    ].filter(Boolean)
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    if (request.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const out = await this.responder(request)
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
  supportsVision?: boolean | ((modelId: string) => boolean)
  supportsVideo?: boolean | ((modelId: string) => boolean)
  modelCapabilities?: ModelCapabilityDeclaration[]
}

export class OpenAICompatProvider implements LLMProvider {
  readonly name: string
  readonly defaultModel: string
  readonly apiKey: string
  readonly baseUrl: string
  private readonly defaultHeaders: Record<string, string>
  private readonly fetchImpl: typeof fetch
  private readonly supportsVisionFn: (modelId: string) => boolean
  private readonly supportsVideoFn: (modelId: string) => boolean
  private readonly declaredCapabilities = new Map<
    string,
    { tools?: boolean; vision?: boolean; video?: boolean }
  >()

  constructor(options: OpenAICompatProviderOptions) {
    this.name = options.name
    this.defaultModel = options.defaultModel
    this.apiKey = options.apiKey
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.supportsVisionFn =
      typeof options.supportsVision === 'function'
        ? options.supportsVision
        : () => (typeof options.supportsVision === 'boolean' ? options.supportsVision : false)
    this.supportsVideoFn =
      typeof options.supportsVideo === 'function'
        ? options.supportsVideo
        : () => (typeof options.supportsVideo === 'boolean' ? options.supportsVideo : false)
    for (const decl of options.modelCapabilities ?? []) {
      this.declareModelCapabilities(decl.model, decl)
    }
  }

  declareModelCapabilities(
    modelId: string,
    caps: { tools?: boolean; vision?: boolean; video?: boolean },
  ): void {
    const key = modelId.trim()
    if (!key) return
    const prev = this.declaredCapabilities.get(key) ?? {}
    this.declaredCapabilities.set(key, { ...prev, ...caps })
  }

  canUseVision(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.vision
    return declared !== undefined ? declared : this.supportsVisionFn(modelId)
  }

  canUseVideo(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.video
    return declared !== undefined ? declared : this.supportsVideoFn(modelId)
  }

  canUseTools(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.tools
    return declared !== undefined ? declared : true
  }

  listModels(): string[] {
    return [...new Set([this.defaultModel, ...this.declaredCapabilities.keys()])].filter(Boolean)
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    const model = request.model || this.defaultModel
    const messages = sanitizeMessagesForOpenAI(request.messages, request.systemPrompt, {
      canUseVision: this.canUseVision(model),
      canUseVideo: this.canUseVideo(model),
    })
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

const ANTHROPIC_ALWAYS_THINKING_MODELS = new Set([
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5',
  'claude-mythos-preview',
])

const ANTHROPIC_EFFORT_MODELS = new Set([
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-fable-5',
  'claude-mythos-preview',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-4-6',
  'claude-opus-4-5',
])

function adaptAnthropicContent(
  content: string | ContentBlock[],
  canUseVision = true,
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content
  const result: Array<Record<string, unknown>> = []
  for (const block of content) {
    const btype = block['type']
    if (!canUseVision && (btype === 'image' || btype === 'document' || btype === 'video')) {
      const fallback = adaptNonVisionBlock(block)
      if (fallback) result.push(fallback)
      continue
    }
    const cleaned: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(block)) {
      if (!k.startsWith('_')) cleaned[k] = v
    }
    result.push(cleaned)
  }
  return result
}

export function sanitizeMessagesForAnthropic(
  messages: WireMessage[],
  options: { canUseVision?: boolean } = {},
): Array<Record<string, unknown>> {
  const canUseVision = options.canUseVision ?? true
  const apiMessages: Array<Record<string, unknown>> = []
  let i = 0
  while (i < messages.length) {
    const m = messages[i]!
    if (m.role === 'system') {
      apiMessages.push({
        role: 'user',
        content: adaptAnthropicContent(m.content, canUseVision),
      })
      i += 1
      continue
    }

    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      const content: Array<Record<string, unknown>> = []
      if (typeof m.content === 'string' && m.content) {
        content.push({ type: 'text', text: m.content })
      } else if (Array.isArray(m.content) && m.content.length > 0) {
        const adapted = adaptAnthropicContent(m.content, canUseVision)
        if (Array.isArray(adapted)) content.push(...adapted)
      }
      for (const tc of m.tool_calls) {
        const fn =
          tc['function'] && typeof tc['function'] === 'object'
            ? (tc['function'] as Record<string, unknown>)
            : {}
        const rawArgs = String(fn['arguments'] ?? '{}')
        let input: Record<string, unknown> = {}
        try {
          const parsed = JSON.parse(rawArgs) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            input = parsed as Record<string, unknown>
          }
        } catch {
          input = { __raw_arguments__: rawArgs }
        }
        content.push({
          type: 'tool_use',
          id: String(tc['id'] ?? ''),
          name: String(fn['name'] ?? ''),
          input,
        })
      }
      apiMessages.push({ role: 'assistant', content })
      i += 1
      continue
    }

    if (m.role === 'tool') {
      const toolResults: Array<Record<string, unknown>> = []
      while (i < messages.length && messages[i]?.role === 'tool') {
        const tm = messages[i]!
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tm.tool_call_id ?? '',
          content: Array.isArray(tm.content)
            ? adaptAnthropicContent(tm.content, canUseVision)
            : [{ type: 'text', text: String(tm.content ?? '') }],
        })
        i += 1
      }
      apiMessages.push({ role: 'user', content: toolResults })
      continue
    }

    apiMessages.push({
      role: m.role,
      content: m.role === 'user' ? adaptAnthropicContent(m.content, canUseVision) : m.content,
    })
    i += 1
  }
  return apiMessages
}

export interface AnthropicProviderOptions {
  name: string
  apiKey: string
  baseUrl?: string
  defaultModel: string
  defaultHeaders?: Record<string, string>
  fetchImpl?: typeof fetch
  modelCapabilities?: ModelCapabilityDeclaration[]
}

/**
 * Native Anthropic Messages API provider (`POST /v1/messages`), aligned with
 * Python's `src/coworker/brain/anthropic_provider.py`.
 */
export class AnthropicProvider implements LLMProvider {
  readonly name: string
  readonly type = 'anthropic'
  readonly defaultModel: string
  readonly apiKey: string
  readonly baseUrl: string
  private readonly defaultHeaders: Record<string, string>
  private readonly fetchImpl: typeof fetch
  private readonly declaredCapabilities = new Map<
    string,
    { tools?: boolean; vision?: boolean; video?: boolean }
  >()

  constructor(options: AnthropicProviderOptions) {
    this.name = options.name
    this.defaultModel = options.defaultModel
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '')
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    for (const decl of options.modelCapabilities ?? []) {
      this.declareModelCapabilities(decl.model, decl)
    }
  }

  declareModelCapabilities(
    modelId: string,
    caps: { tools?: boolean; vision?: boolean; video?: boolean },
  ): void {
    const key = modelId.trim()
    if (!key) return
    const prev = this.declaredCapabilities.get(key) ?? {}
    this.declaredCapabilities.set(key, { ...prev, ...caps })
  }

  canUseVision(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.vision
    return declared !== undefined ? declared : true
  }

  canUseVideo(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.video
    return declared !== undefined ? declared : false
  }

  canUseTools(modelId: string): boolean {
    const declared = this.declaredCapabilities.get(modelId)?.tools
    return declared !== undefined ? declared : true
  }

  listModels(): string[] {
    return [...new Set([this.defaultModel, ...this.declaredCapabilities.keys()])].filter(Boolean)
  }

  async complete(request: LLMCompleteRequest): Promise<LLMResponse> {
    const model = request.model || this.defaultModel
    const messages = sanitizeMessagesForAnthropic(request.messages, {
      canUseVision: this.canUseVision(model),
    })
    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 8192,
      messages,
      ...(request.systemPrompt ? { system: request.systemPrompt } : {}),
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    }

    const effort = request.thinkingEffort?.trim().toLowerCase() || ''
    if (effort === 'none') {
      if (!ANTHROPIC_ALWAYS_THINKING_MODELS.has(model)) {
        body['thinking'] = { type: 'disabled' }
      }
    } else if (effort) {
      body['thinking'] = { type: 'adaptive' }
      if (ANTHROPIC_EFFORT_MODELS.has(model)) {
        let mapped = effort === 'minimal' ? 'low' : effort
        if (model === 'claude-opus-4-5' && (mapped === 'xhigh' || mapped === 'max')) {
          mapped = 'high'
        } else if (
          (model === 'claude-sonnet-4-6' || model === 'claude-mythos-preview') &&
          mapped === 'xhigh'
        ) {
          mapped = 'max'
        }
        body['output_config'] = { effort: mapped }
      }
    }

    const endpoint = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        ...this.defaultHeaders,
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
      stop_reason?: string
      content?: Array<{
        type?: string
        text?: string
        thinking?: string
        id?: string
        name?: string
        input?: Record<string, unknown>
      }>
      usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
      }
    }

    const textParts: string[] = []
    const thinkingParts: string[] = []
    const toolCalls: ToolCall[] = []
    for (const block of data.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        thinkingParts.push(block.thinking)
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id ?? '',
          name: block.name ?? '',
          arguments:
            block.input && typeof block.input === 'object' && !Array.isArray(block.input)
              ? block.input
              : {},
        })
      }
    }

    const usage: Record<string, number> = {
      input_tokens: data.usage?.input_tokens ?? 0,
      output_tokens: data.usage?.output_tokens ?? 0,
      cached_tokens: data.usage?.cache_read_input_tokens ?? 0,
    }

    return {
      content: textParts.join(''),
      toolCalls,
      stopReason:
        toolCalls.length > 0
          ? 'tool_use'
          : data.stop_reason === 'max_tokens'
            ? 'max_tokens'
            : 'end_turn',
      model: data.model ?? model,
      provider: this.name,
      usage,
      reasoningContent: thinkingParts.length > 0 ? thinkingParts.join('') : null,
    }
  }
}

export async function fetchProviderRemoteModels(options: {
  providerType: string
  apiKey: string
  baseUrl?: string
  fetchImpl?: typeof fetch
}): Promise<string[]> {
  return (await fetchProviderRemoteModelsDetailed(options)).models
}

export async function fetchProviderRemoteModelsDetailed(options: {
  providerType: string
  apiKey: string
  baseUrl?: string
  fetchImpl?: typeof fetch
}): Promise<{ models: string[]; capabilities: ModelCapabilityDeclaration[] }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const type = options.providerType.trim().toLowerCase()
  const rawBase =
    resolveProviderBaseUrl(type, options.baseUrl) || DEFAULT_PROVIDER_BASE_URLS[type] || ''
  if (!rawBase) {
    throw new Error(`Missing base URL for provider '${options.providerType}'`)
  }
  const cleanBase = rawBase.replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 15_000)
  timer.unref?.()
  try {
    let endpoint: string
    const headers: Record<string, string> = {}
    const isAnthropic = type === 'anthropic' || type === 'anthropic_compatible'
    const isGoogle = type === 'google'
    if (isAnthropic) {
      endpoint = cleanBase.endsWith('/v1') ? `${cleanBase}/models` : `${cleanBase}/v1/models`
      if (options.apiKey) headers['x-api-key'] = options.apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else if (isGoogle) {
      endpoint = `${cleanBase}/models`
      if (options.apiKey) headers['x-goog-api-key'] = options.apiKey
    } else {
      endpoint = `${cleanBase}/models`
      if (options.apiKey) headers['authorization'] = `Bearer ${options.apiKey}`
    }
    const res = await fetchFn(endpoint, { headers, signal: controller.signal })
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText)
      throw new Error(`HTTP ${res.status}: ${detail.slice(0, 200)}`)
    }
    const payload = (await res.json()) as {
      data?: Array<Record<string, unknown>>
      models?: Array<Record<string, unknown>>
    }
    const ids = new Set<string>()
    const capabilities: ModelCapabilityDeclaration[] = []
    if (isGoogle) {
      for (const item of payload.models ?? []) {
        const rawName = typeof item?.['name'] === 'string' ? item['name'].trim() : ''
        const id = rawName.replace(/^models\//, '')
        if (id) ids.add(id)
      }
    } else {
      for (const item of payload.data ?? []) {
        const id = typeof item?.['id'] === 'string' ? item['id'].trim() : ''
        if (!id) continue
        ids.add(id)
        const arch =
          item['architecture'] && typeof item['architecture'] === 'object'
            ? (item['architecture'] as Record<string, unknown>)
            : null
        const modalitiesRaw =
          (Array.isArray(arch?.['input_modalities']) ? arch['input_modalities'] : null) ??
          (item['modalities'] &&
          typeof item['modalities'] === 'object' &&
          Array.isArray((item['modalities'] as Record<string, unknown>)['input'])
            ? ((item['modalities'] as Record<string, unknown>)['input'] as unknown[])
            : null)
        if (modalitiesRaw) {
          const modalities = modalitiesRaw.map((m) => String(m).toLowerCase())
          capabilities.push({
            model: id,
            tools: true,
            vision: modalities.includes('image'),
            video: modalities.includes('video'),
          })
        }
      }
    }
    return { models: [...ids].sort(), capabilities }
  } finally {
    clearTimeout(timer)
  }
}

export function createLLMProvider(spec: {
  name: string
  type: string
  apiKey: string
  baseUrl?: string
  defaultModel: string
  modelCapabilities?: ModelCapabilityDeclaration[]
  fetchImpl?: typeof fetch
}): LLMProvider {
  const type = spec.type.trim() || spec.name.trim()
  return new PiAIProvider({
    name: spec.name,
    type,
    apiKey: spec.apiKey,
    baseUrl: spec.baseUrl,
    defaultModel: spec.defaultModel,
    modelCapabilities: spec.modelCapabilities,
    fetchImpl: spec.fetchImpl,
  })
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

export interface MemoryExtractConfig {
  provider: string | null
  model: string | null
  thinking: boolean
}

export class Brain implements MemoryFactExtractor {
  private readonly providers = new Map<string, LLMProvider>()
  private activeProvider: string
  private activeModel: string
  private maxTokens = 8192
  private thinkingEffort: string | null = null
  private fallbacks: string[] = []
  private fallbackRecoverySeconds: number
  private recoveryTarget: { provider: string; model: string } | null = null
  private recoveryNotBeforeMs = 0
  private recoveryAttempts = 0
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
  private memoryExtractConfig: MemoryExtractConfig = {
    provider: null,
    model: null,
    thinking: false,
  }
  private inflightController: AbortController | null = null
  private mainCallsSuspended = false
  private readonly usageListeners = new Set<UsageListener>()
  messageTimePrefix: boolean

  constructor(
    defaultProvider = '',
    defaultModel = '',
    options: { messageTimePrefix?: boolean; fallbackRecoverySeconds?: number } = {},
  ) {
    this.activeProvider = defaultProvider
    this.activeModel = defaultModel
    this.messageTimePrefix = options.messageTimePrefix ?? true
    this.fallbackRecoverySeconds =
      typeof options.fallbackRecoverySeconds === 'number' &&
      Number.isFinite(options.fallbackRecoverySeconds)
        ? options.fallbackRecoverySeconds
        : 300
  }

  setFallbackRecoverySeconds(seconds: number): void {
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      this.fallbackRecoverySeconds = seconds
    }
  }

  setMemoryExtractConfig(patch: Partial<MemoryExtractConfig>): MemoryExtractConfig {
    if (patch.provider !== undefined) {
      this.memoryExtractConfig.provider = patch.provider
        ? String(patch.provider).trim() || null
        : null
    }
    if (patch.model !== undefined) {
      this.memoryExtractConfig.model = patch.model ? String(patch.model).trim() || null : null
    }
    if (typeof patch.thinking === 'boolean') {
      this.memoryExtractConfig.thinking = patch.thinking
    }
    return { ...this.memoryExtractConfig }
  }

  getMemoryExtractConfig(): MemoryExtractConfig {
    return { ...this.memoryExtractConfig }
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

  get currentModelHasVision(): boolean {
    const provider = this.providers.get(this.activeProvider)
    if (!provider) return false
    const modelId = this.activeModel || provider.defaultModel
    return provider.canUseVision ? provider.canUseVision(modelId) : true
  }

  canUseVision(providerName: string, modelId?: string): boolean {
    const provider = this.providers.get(providerName)
    if (!provider) return false
    const resolved = modelId?.trim() || provider.defaultModel
    return provider.canUseVision ? provider.canUseVision(resolved) : true
  }

  canUseVideo(providerName: string, modelId?: string): boolean {
    const provider = this.providers.get(providerName)
    if (!provider) return false
    const resolved = modelId?.trim() || provider.defaultModel
    return provider.canUseVideo ? provider.canUseVideo(resolved) : false
  }

  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.name, provider)
    if (!this.activeProvider) {
      this.activeProvider = provider.name
      this.activeModel = provider.defaultModel
    }
  }

  upsertProvider(provider: LLMProvider): void {
    const isActive = this.activeProvider === provider.name
    this.providers.set(provider.name, provider)
    if (!this.activeProvider) {
      this.activeProvider = provider.name
      this.activeModel = provider.defaultModel
    } else if (isActive && !this.activeModel) {
      this.activeModel = provider.defaultModel
    }
  }

  removeProvider(name: string): boolean {
    return this.providers.delete(name)
  }

  getMaxTokens(): number {
    return this.maxTokens
  }

  setMaxTokens(value: number): void {
    if (Number.isInteger(value) && value > 0) {
      this.maxTokens = value
    }
  }

  loadRuntimeModelConfigFile(filePath: string): boolean {
    if (!filePath || !existsSync(filePath)) return false
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      const rec = parsed as Record<string, unknown>
      const provider = typeof rec['provider'] === 'string' ? rec['provider'].trim() : ''
      const model = typeof rec['model'] === 'string' ? rec['model'].trim() : ''
      if (provider && this.providers.has(provider)) {
        this.activeProvider = provider
        const registered = this.providers.get(provider)
        this.activeModel = model || registered?.defaultModel || this.activeModel
      }
      this.updateModelConfig({
        ...(rec['thinking_effort'] !== undefined
          ? {
              thinking_effort:
                rec['thinking_effort'] === null ? null : String(rec['thinking_effort']),
            }
          : {}),
        ...(Array.isArray(rec['fallbacks'])
          ? { fallbacks: rec['fallbacks'].map((x) => String(x)).filter(Boolean) }
          : {}),
        ...(rec['summary'] && typeof rec['summary'] === 'object' && !Array.isArray(rec['summary'])
          ? { summary: rec['summary'] as Partial<ModelConfigSnapshot['summary']> }
          : {}),
        ...(rec['vision'] && typeof rec['vision'] === 'object' && !Array.isArray(rec['vision'])
          ? { vision: rec['vision'] as Partial<ModelConfigSnapshot['vision']> }
          : {}),
      })
      return true
    } catch {
      return false
    }
  }

  listProviders(): string[] {
    return [...this.providers.keys()]
  }

  getProvider(name: string): LLMProvider | undefined {
    return this.providers.get(name)
  }

  getProviders(): LLMProvider[] {
    return [...this.providers.values()]
  }

  cloneForBubble(options: { provider?: string; model?: string; thinking?: boolean } = {}): Brain {
    const chosenProvider = options.provider?.trim() || this.activeProvider
    const providerObj = this.providers.get(chosenProvider)
    const chosenModel =
      options.model?.trim() ||
      (chosenProvider === this.activeProvider ? this.activeModel : providerObj?.defaultModel || '')
    const clone = new Brain(chosenProvider, chosenModel, {
      messageTimePrefix: this.messageTimePrefix,
      fallbackRecoverySeconds: this.fallbackRecoverySeconds,
    })
    for (const p of this.providers.values()) {
      clone.registerProvider(p)
    }
    clone.setMaxTokens(this.maxTokens)
    clone.updateModelConfig({
      thinking_effort: options.thinking === false ? 'none' : this.thinkingEffort,
      fallbacks: this.fallbacks,
      summary: { ...this.summaryConfig },
      vision: { ...this.visionConfig },
    })
    clone.setMemoryExtractConfig({ ...this.memoryExtractConfig })
    clone.onUsage((evt) => {
      for (const listener of this.usageListeners) {
        try {
          listener(evt)
        } catch {
          // ignore listener error
        }
      }
    })
    return clone
  }

  async summarize(
    messages: WireMessage[],
    options: { contextHint?: string; signal?: AbortSignal } = {},
  ): Promise<string> {
    const prompt = options.contextHint
      ? `${tr('brain.summary.objective_prompt')}\n\n${options.contextHint}`
      : tr('brain.summary.objective_prompt')
    const transcript = messages
      .map((m) => {
        const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        return `[${m.role}] ${txt.slice(0, 800)}`
      })
      .join('\n')
    const res = await this.think(
      [{ role: 'user', content: transcript || '(empty)' }],
      prompt,
      options.signal,
      undefined,
      'summary',
    )
    return res.content.trim()
  }

  async queryWithVision(
    messages: WireMessage[],
    options: {
      visionProvider?: string
      visionModel?: string
      requireVideo?: boolean
      signal?: AbortSignal
      maxTokens?: number
    } = {},
  ): Promise<string> {
    const visionProvider = (options.visionProvider ?? this.visionConfig.provider ?? '').trim()
    const visionModel = (options.visionModel ?? this.visionConfig.model ?? '').trim()
    if (!visionProvider || !visionModel) {
      throw new Error(tr('brain.validation.vision_unconfigured'))
    }
    const provider = this.providers.get(visionProvider)
    if (!provider) {
      throw new Error(tr('brain.validation.vision_provider_missing', { provider: visionProvider }))
    }
    if (provider.canUseVision && !provider.canUseVision(visionModel)) {
      throw new Error(
        tr('brain.validation.vision_unsupported', {
          model: visionModel,
          provider: visionProvider,
        }),
      )
    }
    if (options.requireVideo && provider.canUseVideo && !provider.canUseVideo(visionModel)) {
      throw new Error(
        tr('brain.validation.video_unsupported', {
          model: visionModel,
          provider: visionProvider,
        }),
      )
    }
    const effort =
      this.visionConfig.thinking === false
        ? 'none'
        : this.visionConfig.thinking_effort || this.thinkingEffort
    const started = Date.now()
    const response = await provider.complete({
      messages,
      model: visionModel,
      maxTokens: options.maxTokens ?? this.maxTokens,
      thinkingEffort: effort,
      signal: options.signal,
    })
    const durationMs = Math.max(0, Date.now() - started)
    for (const listener of this.usageListeners) {
      try {
        listener({
          scope: 'vision',
          provider: visionProvider,
          model: response.model || visionModel,
          usage: response.usage,
          durationMs,
        })
      } catch {
        // ignore listener error
      }
    }
    return response.content
  }

  switchModel(providerName: string, modelId = ''): void {
    const provider = this.providers.get(providerName)
    if (!provider) {
      throw new Error(`Unknown provider: ${providerName}`)
    }
    this.activeProvider = provider.name
    this.activeModel = modelId.trim() || provider.defaultModel
    this.recoveryTarget = null
    this.recoveryNotBeforeMs = 0
    this.recoveryAttempts = 0
    this.inflightController?.abort(new Error('model switched'))
  }

  getRecoveryTarget(): { provider: string; model: string } | null {
    return this.recoveryTarget ? { ...this.recoveryTarget } : null
  }

  restoreFallbackState(provider: string, model: string): void {
    const p = provider.trim()
    const m = model.trim()
    if (!p || !m) return
    this.recoveryTarget = { provider: p, model: m }
    this.recoveryNotBeforeMs = 0
    this.recoveryAttempts = 0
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

  private resolveScopedCandidate(scope: string): {
    candidates: Array<{ provider: string; model: string; isRecoveryProbe?: boolean }>
    thinkingEffort: string | null
  } {
    const resolveScoped = (
      cfgProvider: string | null,
      cfgModel: string | null,
      cfgThinking: boolean | null,
      cfgEffort: string | null,
    ) => {
      const preferredProv =
        cfgProvider && this.providers.has(cfgProvider) ? cfgProvider : this.activeProvider
      const provObj = this.providers.get(preferredProv)
      const resolvedModel =
        cfgModel ||
        (preferredProv === this.activeProvider ? this.activeModel : provObj?.defaultModel || '')
      const effort = cfgThinking === false ? 'none' : cfgEffort || this.thinkingEffort
      const list: Array<{ provider: string; model: string; isRecoveryProbe?: boolean }> = [
        { provider: preferredProv, model: resolvedModel },
      ]
      if (preferredProv !== this.activeProvider && this.activeProvider) {
        list.push({ provider: this.activeProvider, model: this.activeModel })
      }
      return { candidates: list, thinkingEffort: effort }
    }

    if (scope === 'summary') {
      return resolveScoped(
        this.summaryConfig.provider,
        this.summaryConfig.model,
        this.summaryConfig.thinking,
        this.summaryConfig.thinking_effort,
      )
    }
    if (scope === 'vision') {
      return resolveScoped(
        this.visionConfig.provider,
        this.visionConfig.model,
        this.visionConfig.thinking,
        this.visionConfig.thinking_effort,
      )
    }
    if (scope === 'memory_extract') {
      return resolveScoped(
        this.memoryExtractConfig.provider,
        this.memoryExtractConfig.model,
        this.memoryExtractConfig.thinking ? null : false,
        null,
      )
    }

    const candidates: Array<{ provider: string; model: string; isRecoveryProbe?: boolean }> = []
    const now = Date.now()
    if (
      this.recoveryTarget &&
      this.fallbackRecoverySeconds >= 0 &&
      now >= this.recoveryNotBeforeMs
    ) {
      candidates.push({
        provider: this.recoveryTarget.provider,
        model: this.recoveryTarget.model,
        isRecoveryProbe: true,
      })
    }
    candidates.push({ provider: this.activeProvider, model: this.activeModel })
    for (const fb of this.fallbacks) {
      const parsed = splitProviderModel(fb)
      if (parsed.provider) candidates.push(parsed)
    }
    return { candidates, thinkingEffort: this.thinkingEffort }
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
    const preparedMessages =
      this.messageTimePrefix && scope !== 'memory_extract'
        ? prependMessageTimestamps(messages)
        : messages

    const { candidates, thinkingEffort } = this.resolveScopedCandidate(scope)
    const primaryBefore = { provider: this.activeProvider, model: this.activeModel }

    let lastError: unknown = new Error('No LLM provider configured')
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx]!
      const provider = this.providers.get(candidate.provider)
      if (!provider) {
        lastError = new Error(`Provider not found: ${candidate.provider}`)
        continue
      }
      const controller = new AbortController()
      if (scope === 'main') {
        this.inflightController = controller
      }
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const started = Date.now()
      try {
        const resolvedModel = candidate.model || provider.defaultModel
        const response = await provider.complete({
          messages: preparedMessages,
          systemPrompt,
          tools,
          model: resolvedModel,
          maxTokens: this.maxTokens,
          thinkingEffort,
          signal: combined,
        })
        if (scope === 'main') {
          if (candidate.isRecoveryProbe) {
            this.activeProvider = candidate.provider
            this.activeModel = resolvedModel
            this.recoveryTarget = null
            this.recoveryAttempts = 0
            this.recoveryNotBeforeMs = 0
          } else if (
            !candidate.isRecoveryProbe &&
            (candidate.provider !== primaryBefore.provider ||
              resolvedModel !==
                (primaryBefore.model ||
                  this.providers.get(primaryBefore.provider)?.defaultModel ||
                  ''))
          ) {
            if (!this.recoveryTarget && primaryBefore.provider) {
              this.recoveryTarget = { ...primaryBefore }
              this.recoveryAttempts = 0
              this.recoveryNotBeforeMs =
                Date.now() + Math.max(0, this.fallbackRecoverySeconds) * 1000
            }
            this.activeProvider = candidate.provider
            this.activeModel = resolvedModel
          }
        }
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
        if (scope === 'main' && candidate.isRecoveryProbe && this.recoveryTarget) {
          this.recoveryAttempts += 1
          const baseSec = Math.max(this.fallbackRecoverySeconds, 5)
          const backoffSec = Math.min(baseSec * 2 ** Math.max(0, this.recoveryAttempts - 1), 3600)
          this.recoveryNotBeforeMs = Date.now() + backoffSec * 1000
        }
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
      'Extract durable factual statements as a JSON array of strings (or objects with content, category, tags). Return [] if none.',
      signal,
      undefined,
      'memory_extract',
    )
    let facts: ExtractedFact[] = []
    try {
      const cleaned = stripJsonCodeFence(res.content)
      const parsed = JSON.parse(cleaned) as unknown
      const rawItems = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { facts?: unknown[] }).facts)
          ? (parsed as { facts: unknown[] }).facts
          : []
      for (const item of rawItems) {
        if (typeof item === 'string' && item.trim()) {
          facts.push({ content: item.trim() })
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>
          const text = String(rec['content'] ?? rec['fact'] ?? '').trim()
          if (!text) continue
          facts.push({
            content: text,
            ...(typeof rec['category'] === 'string' && rec['category'].trim()
              ? { category: rec['category'].trim() }
              : {}),
            ...(Array.isArray(rec['tags'])
              ? { tags: rec['tags'].map((t) => String(t).trim()).filter(Boolean) }
              : {}),
          })
        }
      }
    } catch {
      if (res.content.trim()) {
        facts = [{ content: res.content.trim() }]
      }
    }
    return { facts, usage: res.usage }
  }

  async reconcileFacts(
    facts: ExtractedFact[],
    existing: MemoryRecord[],
    signal?: AbortSignal,
  ): Promise<{ ops: ReconciledMemoryOp[]; usage?: Record<string, number> }> {
    if (facts.length === 0) return { ops: [] }
    if (existing.length === 0) {
      return {
        ops: facts.map((f) => ({
          action: 'ADD',
          content: f.content,
          ...(f.category ? { category: f.category } : {}),
          ...(f.tags ? { tags: f.tags } : {}),
        })),
      }
    }
    const promptPayload = {
      existing: existing.map((m) => ({
        id: m.id,
        category: m.category,
        tags: m.tags,
        content: m.content,
      })),
      new_facts: facts,
    }
    const res = await this.think(
      [{ role: 'user', content: JSON.stringify(promptPayload) }],
      [
        'You are a long-term memory reconciliation engine.',
        'Compare new_facts against existing memories and return strict JSON: {"ops": [...]}.',
        'Each item in ops must have "action" in ["ADD", "UPDATE", "DELETE", "NONE"].',
        '- ADD: new fact not already covered. Provide "content", optional "category", optional "tags".',
        '- UPDATE: existing memory needs updating/merging. Provide existing "id", updated "content", optional "category", optional "tags".',
        '- DELETE: existing memory is contradicted or obsolete. Provide existing "id".',
        '- NONE: fact already exists identically or is redundant. Optionally provide existing "id".',
        'Use only IDs present in existing.',
      ].join('\n'),
      signal,
      undefined,
      'memory_extract',
    )
    const validIds = new Set(existing.map((m) => m.id))
    try {
      const parsed = JSON.parse(stripJsonCodeFence(res.content)) as unknown
      const rawOps = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { ops?: unknown[] }).ops)
          ? (parsed as { ops: unknown[] }).ops
          : []
      const ops: ReconciledMemoryOp[] = []
      for (const item of rawOps) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const action = String(rec['action'] ?? rec['event'] ?? '')
          .trim()
          .toUpperCase()
        const id = typeof rec['id'] === 'string' ? rec['id'].trim() : undefined
        const content =
          typeof rec['content'] === 'string'
            ? rec['content'].trim()
            : typeof rec['text'] === 'string'
              ? rec['text'].trim()
              : undefined
        const category =
          typeof rec['category'] === 'string' && rec['category'].trim()
            ? rec['category'].trim()
            : undefined
        const tags = Array.isArray(rec['tags'])
          ? rec['tags'].map((t) => String(t).trim()).filter(Boolean)
          : undefined
        if (action === 'ADD') {
          if (content) ops.push({ action: 'ADD', content, category, tags })
        } else if (action === 'UPDATE') {
          if (id && validIds.has(id) && content) {
            ops.push({ action: 'UPDATE', id, content, category, tags })
          } else if (content) {
            ops.push({ action: 'ADD', content, category, tags })
          }
        } else if (action === 'DELETE') {
          if (id && validIds.has(id)) ops.push({ action: 'DELETE', id })
        } else if (action === 'NONE') {
          ops.push({ action: 'NONE', ...(id && validIds.has(id) ? { id } : {}) })
        }
      }
      if (ops.length > 0) {
        return { ops, usage: res.usage }
      }
    } catch {
      // fall through to ADD fallback
    }
    return {
      ops: facts.map((f) => ({
        action: 'ADD',
        content: f.content,
        ...(f.category ? { category: f.category } : {}),
        ...(f.tags ? { tags: f.tags } : {}),
      })),
      usage: res.usage,
    }
  }
}

function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}
