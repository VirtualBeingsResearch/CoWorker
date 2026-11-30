import { existsSync, readFileSync } from 'node:fs'
import type { ContentBlock, MemoryRecord, ToolCall, WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { ExtractedFact, MemoryFactExtractor, ReconciledMemoryOp } from '@coworker/memory'
import { DEFAULT_PROVIDER_BASE_URLS } from './config.js'
import { getLogger } from './logger.js'
import { PiAIProvider, resolveProviderBaseUrl } from './piProvider.js'

const log = getLogger('core.brain')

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

/** An admin pause aborted this provider call; the turn must not retry. */
export class ModelCallSuspendedError extends Error {
  constructor(
    readonly provider = '',
    readonly model = '',
  ) {
    super(
      provider
        ? tr('brain.pause.call_suspended', { provider, model })
        : tr('brain.pause.calls_suspended'),
    )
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

export function parseToolArguments(raw: string, toolName = ''): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { __parse_error__: 'Tool arguments must be a JSON object', __raw_arguments__: raw }
  } catch (err) {
    // The console gets a preview of the arguments; the file keeps all of them.
    log.warn(
      `Failed to parse tool call arguments for '${toolName}':`,
      `${trimmed.slice(0, 200)}${trimmed.length > 200 ? '…' : ''}`,
      {
        raw,
      },
    )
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
      arguments: parseToolArguments(tc.function?.arguments ?? '{}', tc.function?.name),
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

/** Most pages of a remote model listing that are followed. */
const REMOTE_MODEL_LIST_MAX_PAGES = 20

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
    const ids = new Set<string>()
    const capabilities: ModelCapabilityDeclaration[] = []
    // Anthropic and some compatible gateways return the listing in cursor
    // pages (`has_more` + `last_id`); follow them like the SDKs do in Python
    // (`brain/model_fetch.py`), with a bound against a server that never ends.
    const seenCursors = new Set<string>()
    let pageParams = new URLSearchParams(isAnthropic ? { limit: '1000' } : {})
    for (let page = 0; page < REMOTE_MODEL_LIST_MAX_PAGES; page += 1) {
      const query = pageParams.toString()
      const res = await fetchFn(query ? `${endpoint}?${query}` : endpoint, {
        headers,
        signal: controller.signal,
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => res.statusText)
        throw new Error(`HTTP ${res.status}: ${detail.slice(0, 200)}`)
      }
      const payload = (await res.json()) as {
        data?: Array<Record<string, unknown>>
        models?: Array<Record<string, unknown>>
        has_more?: boolean | number
        last_id?: unknown
      }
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
      const cursor = typeof payload.last_id === 'string' ? payload.last_id : ''
      const hasMore = payload.has_more === true || payload.has_more === 1
      if (!hasMore || !cursor || seenCursors.has(cursor)) break
      seenCursors.add(cursor)
      pageParams = new URLSearchParams(
        isAnthropic ? { limit: '1000', after_id: cursor } : { after: cursor },
      )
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

/**
 * Thinking-effort levels the runtime understands. Providers map them to their
 * native controls (and may ignore unsupported levels); `none` turns thinking
 * off and `auto` leaves the provider's default in place.
 */
export const THINKING_EFFORT_LEVELS = [
  'none',
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type ThinkingEffortLevel = (typeof THINKING_EFFORT_LEVELS)[number]

/** Normalizes a user-supplied effort level, or returns `null` when invalid. */
export function normalizeThinkingEffort(value: unknown): ThinkingEffortLevel | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (THINKING_EFFORT_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ThinkingEffortLevel)
    : null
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

export interface ModelConfigPatch {
  thinking_effort?: string | null
  fallbacks?: string[] | null
  summary?: Partial<ModelConfigSnapshot['summary']> | null
  vision?: Partial<ModelConfigSnapshot['vision']> | null
}

/**
 * Usage of one provider call. The optional fields describe background roles
 * (summary / vision / long-term extraction) so observers can log them the way
 * Python's summary and vision usage listeners do.
 */
export interface LlmUsageEvent {
  scope: string
  provider: string
  model: string
  usage: Record<string, number>
  durationMs: number
  reasoningContent?: string | null
  /** Summary role: the context hint the summarizer was given. */
  contextHint?: string
  /** Whether thinking was requested for this call. */
  thinking?: boolean | null
  thinkingEffort?: string | null
  /** Vision role: a caller-supplied label, for example the analyzed file path. */
  label?: string
  /** Set when a bubble's cloned brain made the call and forwarded it to this brain. */
  origin?: 'bubble'
}

export type UsageListener = (event: LlmUsageEvent) => void

export interface MemoryExtractConfig {
  provider: string | null
  model: string | null
  thinking: boolean
}

/** A provider name in the model chain is not registered. Deterministic, never retried. */
export class ProviderNotFoundError extends Error {
  constructor(readonly provider: string) {
    super(tr('brain.validation.provider_not_found', { provider }))
    this.name = 'ProviderNotFoundError'
  }
}

/** A model cannot serve the requested capability. Deterministic, never retried. */
export class ModelNotSupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelNotSupportedError'
  }
}

/** An explicit model switch aborted this in-flight call; the turn retries on the new model. */
export class ModelCallInterruptedError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
  ) {
    super(tr('brain.switch.call_interrupted', { provider, model }))
    this.name = 'ModelCallInterruptedError'
  }
}

/**
 * No model was ever selected: providers may be registered, but the default
 * provider was not configured or is not among them, so the instance is
 * waiting for its first-run setup (`setup_required` in Python).
 */
export class NoActiveModelError extends Error {
  constructor() {
    super(tr('brain.validation.no_active_model'))
    this.name = 'NoActiveModelError'
  }
}

export interface BrainSummaryResult {
  content: string
  usage: Record<string, number>
  reasoningContent: string | null
}

export interface SummarizeOptions {
  /** Classification of the compression, rendered into the summarizer's hint. */
  contextHint?: string
  /**
   * The agent's own system prompt. When present the agent summarizes in first
   * person (subjective mode); otherwise a neutral third-party summary is made.
   */
  agentSystemPrompt?: string
  /** Rendered memory-tree spine injected before the slice for context. */
  stmContext?: WireMessage[]
  signal?: AbortSignal
}

function blockText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content
  return content
    .filter((b) => b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => String(b['text']))
    .join(' ')
}

/**
 * Replaces binary blocks (images, documents) with short text placeholders so a
 * summary request never carries base64 payloads (`brain.py:_sanitize_for_summary`).
 */
export function sanitizeContentForSummary(
  content: string | ContentBlock[],
): string | ContentBlock[] {
  if (typeof content === 'string') return content
  const out: ContentBlock[] = []
  for (const block of content) {
    const btype = String(block['type'] ?? '')
    if (btype === 'image' || btype === 'document') {
      const source =
        block['source'] && typeof block['source'] === 'object' && !Array.isArray(block['source'])
          ? (block['source'] as Record<string, unknown>)
          : {}
      const filename = Object.prototype.hasOwnProperty.call(block, '_filename')
        ? String(block['_filename'] ?? '')
        : source['media_type'] !== undefined && source['media_type'] !== null
          ? String(source['media_type'])
          : btype
      const label = tr(btype === 'image' ? 'brain.summary.image' : 'brain.summary.file')
      out.push({ type: 'text', text: tr('brain.summary.attachment', { kind: label, filename }) })
    } else {
      out.push(block)
    }
  }
  return out
}

const SUMMARY_ROLE_LABELS: Record<string, string> = {
  user: '[user]',
  assistant: '[assistant]',
  tool: '[tool_result]',
}

/**
 * Renders a message slice as natural `[role] text` lines with the complete
 * body of every message, matching Python `brain.summarize`.
 */
export function renderSummaryTranscript(messages: WireMessage[]): string {
  return messages
    .map((message) => {
      const text = blockText(sanitizeContentForSummary(message.content))
      return `${SUMMARY_ROLE_LABELS[message.role] ?? `[${message.role}]`} ${text}`
    })
    .join('\n')
}

/**
 * Unwraps a summary the model may have wrapped in a ```json fence or in a
 * `{"summary": ...}` object (`short_term.py:_parse_summary`).
 */
export function parseSummaryText(raw: string): string {
  let text = raw
  if (text.startsWith('```json')) {
    text = text
      .replace(/^```json/, '')
      .replace(/```$/, '')
      .trim()
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const inner = (parsed as Record<string, unknown>)['summary']
      if (typeof inner === 'string') return inner
    }
  } catch (err) {
    // Plain text summary
    log.debug('Summary parsing failed, using raw text:', err, { raw })
  }
  return text
}

const MAX_MODEL_SWITCH_INTERRUPTS = 8
const ACTIVE_CANDIDATE_TRIES = 3
const FALLBACK_CANDIDATE_TRIES = 2
const DEDICATED_SUMMARY_TRIES = 3
export const DEFAULT_FALLBACK_RECOVERY_SECONDS = 300
/** Failed recovery probes back off from at least this interval (`brain.py`). */
export const FALLBACK_RECOVERY_MIN_DELAY_SECONDS = 60
/** Upper bound of the exponential recovery-probe backoff (`brain.py`). */
export const FALLBACK_RECOVERY_MAX_DELAY_SECONDS = 1800

/** Why the active model last changed automatically: `fallback` after a failure, `recovery` when switching back. */
export type ModelSwitchCause = 'fallback' | 'recovery'

export interface BrainOptions {
  messageTimePrefix?: boolean
  fallbackRecoverySeconds?: number
  /**
   * Activate the first registered provider when no default provider was
   * configured. The application wiring disables this so an instance without an
   * explicit default provider stays in first-run setup mode, like Python
   * (`setup_required = brain.active_provider is None`).
   */
  autoActivateProvider?: boolean
  /** Base of the exponential backoff between attempts of one candidate, in ms. */
  retryBackoffMs?: number
}

export interface ThinkOptions {
  /**
   * Whether a successful call may persist a model switch (fallback adoption,
   * recovery). Background summaries that follow the main model pass `false`.
   */
  persistSwitch?: boolean
  thinking?: boolean | null
  thinkingEffort?: string | null
  /** `false` keeps the call running across explicit model switches. */
  interruptible?: boolean
  maxTokens?: number
  usageMeta?: { contextHint?: string; label?: string }
}

type CandidateKind = 'active' | 'fallback' | 'recovery' | 'scoped'

interface ModelCandidate {
  provider: string
  model: string
  tries: number
  kind: CandidateKind
}

interface InflightCall {
  controller: AbortController
  provider: string
  model: string
  /** Owned by the main loop: aborted by an admin pause. */
  mainOwned: boolean
  /** Runs on the main model chain: aborted by an explicit model switch. */
  interruptible: boolean
}

interface ResolvedModelConfig {
  thinkingEffort: string | null
  fallbacks: string[]
  summary: ModelConfigSnapshot['summary']
  vision: ModelConfigSnapshot['vision']
}

export class Brain implements MemoryFactExtractor {
  private readonly providers = new Map<string, LLMProvider>()
  /** A bubble clone registers what its parent already reported on every spawn. */
  private bubbleClone = false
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
  private readonly inflight = new Set<InflightCall>()
  private switchGeneration = 0
  private mainCallsSuspended = false
  private lastSwitchCause: ModelSwitchCause | null = null
  private readonly autoActivateProvider: boolean
  private readonly retryBackoffMs: number
  private readonly usageListeners = new Set<UsageListener>()
  messageTimePrefix: boolean

  constructor(defaultProvider = '', defaultModel = '', options: BrainOptions = {}) {
    this.activeProvider = defaultProvider
    this.activeModel = defaultModel
    this.messageTimePrefix = options.messageTimePrefix ?? true
    this.fallbackRecoverySeconds =
      typeof options.fallbackRecoverySeconds === 'number' &&
      Number.isFinite(options.fallbackRecoverySeconds)
        ? options.fallbackRecoverySeconds
        : DEFAULT_FALLBACK_RECOVERY_SECONDS
    this.autoActivateProvider = options.autoActivateProvider ?? true
    this.retryBackoffMs =
      typeof options.retryBackoffMs === 'number' && Number.isFinite(options.retryBackoffMs)
        ? Math.max(0, options.retryBackoffMs)
        : 1000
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

  private emitUsage(
    scope: string,
    response: LLMResponse,
    startedAt: number,
    meta: {
      thinking?: boolean | null
      thinkingEffort?: string | null
      contextHint?: string
      label?: string
    },
  ): void {
    const event: LlmUsageEvent = {
      scope,
      provider: response.provider,
      model: response.model,
      usage: response.usage,
      durationMs: Math.max(0, Date.now() - startedAt),
      reasoningContent: response.reasoningContent ?? null,
      ...(meta.thinking !== undefined && meta.thinking !== null ? { thinking: meta.thinking } : {}),
      ...(meta.thinkingEffort ? { thinkingEffort: meta.thinkingEffort } : {}),
      ...(meta.contextHint !== undefined ? { contextHint: meta.contextHint } : {}),
      ...(meta.label !== undefined ? { label: meta.label } : {}),
    }
    for (const listener of this.usageListeners) {
      try {
        listener(event)
      } catch (err) {
        log.warn('Brain usage listener raised, ignored:', err)
      }
    }
  }

  /**
   * Aborts in-flight main-loop calls and refuses new ones until
   * `resumeMainCalls()`. Background owners (bubbles, compression) keep theirs.
   */
  suspendMainCalls(): number {
    this.mainCallsSuspended = true
    let cancelled = 0
    for (const call of [...this.inflight]) {
      if (!call.mainOwned) continue
      this.inflight.delete(call)
      call.controller.abort(new ModelCallSuspendedError(call.provider, call.model))
      cancelled += 1
    }
    return cancelled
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

  /**
   * Reads and resets the cause of the last automatic active-model change. The
   * main loop uses it to word the switch notice (`brain.py:consume_switch_cause`).
   * Manual switches do not record a cause.
   */
  consumeSwitchCause(): ModelSwitchCause | null {
    const cause = this.lastSwitchCause
    this.lastSwitchCause = null
    return cause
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

  private providerSupportsTools(provider: LLMProvider, modelId: string): boolean {
    return provider.canUseTools ? provider.canUseTools(modelId) : true
  }

  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.name, provider)
    const line = `Registered LLM provider: ${provider.name}`
    if (this.bubbleClone) log.debug(line)
    else log.info(line)
    if (this.autoActivateProvider && !this.activeProvider) {
      this.activeProvider = provider.name
      this.activeModel = provider.defaultModel
    }
  }

  upsertProvider(provider: LLMProvider): void {
    const isActive = this.activeProvider === provider.name
    this.providers.set(provider.name, provider)
    log.info(`Hot-updated LLM provider: ${provider.name}`)
    if (this.autoActivateProvider && !this.activeProvider) {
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

  /**
   * `options.migrateRuntimeModelConfig`, when given, rewrites legacy model
   * IDs in the loaded record before it is applied (it returns whether
   * anything changed and is otherwise ignored).
   */
  loadRuntimeModelConfigFile(
    filePath: string,
    options: { migrateRuntimeModelConfig?: (raw: Record<string, unknown>) => boolean } = {},
  ): boolean {
    if (!filePath || !existsSync(filePath)) return false
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      const rec = parsed as Record<string, unknown>
      options.migrateRuntimeModelConfig?.(rec)
      const patch: ModelConfigPatch = {
        ...(rec['thinking_effort'] !== undefined
          ? {
              thinking_effort:
                rec['thinking_effort'] === null ? null : String(rec['thinking_effort']),
            }
          : {}),
        ...(rec['summary'] && typeof rec['summary'] === 'object' && !Array.isArray(rec['summary'])
          ? { summary: rec['summary'] as Partial<ModelConfigSnapshot['summary']> }
          : {}),
        ...(rec['vision'] && typeof rec['vision'] === 'object' && !Array.isArray(rec['vision'])
          ? { vision: rec['vision'] as Partial<ModelConfigSnapshot['vision']> }
          : {}),
      }
      // Resolve first so an invalid value leaves the brain untouched.
      const next = this.computeModelConfig(patch)
      // A startup file may name a provider that is currently missing its key:
      // keep the entries that resolve now instead of discarding the whole file.
      next.fallbacks = Array.isArray(rec['fallbacks'])
        ? this.resolveFallbacksLenient(rec['fallbacks'].map((x) => String(x)))
        : next.fallbacks
      const provider = typeof rec['provider'] === 'string' ? rec['provider'].trim() : ''
      const model = typeof rec['model'] === 'string' ? rec['model'].trim() : ''
      const registered = provider ? this.providers.get(provider) : undefined
      this.applyModelConfig(next)
      if (registered) {
        const resolved = model || registered.defaultModel
        if (resolved && this.providerSupportsTools(registered, resolved)) {
          this.activeProvider = registered.name
          this.activeModel = resolved
        }
      }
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

  cloneForBubble(
    options: {
      provider?: string
      model?: string
      thinking?: boolean
      thinkingEffort?: string | null
    } = {},
  ): Brain {
    const chosenProvider = options.provider?.trim() || this.activeProvider
    const providerObj = this.providers.get(chosenProvider)
    const chosenModel =
      options.model?.trim() ||
      (chosenProvider === this.activeProvider ? this.activeModel : providerObj?.defaultModel || '')
    const clone = new Brain(chosenProvider, chosenModel, {
      messageTimePrefix: this.messageTimePrefix,
      fallbackRecoverySeconds: this.fallbackRecoverySeconds,
      autoActivateProvider: this.autoActivateProvider,
      retryBackoffMs: this.retryBackoffMs,
    })
    clone.bubbleClone = true
    for (const p of this.providers.values()) {
      clone.registerProvider(p)
    }
    clone.setMaxTokens(this.maxTokens)
    // `thinking: false` stays the coarse override. Otherwise an explicit,
    // valid effort (including a snapshot-restored one) wins; omitting it, or
    // passing null, keeps the parent's configured effort as before.
    const explicitEffort =
      options.thinkingEffort !== undefined && options.thinkingEffort !== null
        ? normalizeThinkingEffort(options.thinkingEffort)
        : null
    const effort = options.thinking === false ? 'none' : (explicitEffort ?? this.thinkingEffort)
    clone.updateModelConfig({
      thinking_effort: effort,
      summary: { ...this.summaryConfig },
      vision: { ...this.visionConfig },
    })
    // The parent's chain is copied as configured: entries whose provider is
    // temporarily unregistered are skipped at call time.
    clone.fallbacks = [...this.fallbacks]
    clone.setMemoryExtractConfig({ ...this.memoryExtractConfig })
    clone.onUsage((evt) => {
      for (const listener of this.usageListeners) {
        try {
          listener({ ...evt, origin: 'bubble' })
        } catch (err) {
          log.warn('Brain usage listener raised, ignored:', err)
        }
      }
    })
    return clone
  }

  private hasDedicatedSummaryModel(): boolean {
    return Boolean(this.summaryConfig.provider || this.summaryConfig.model)
  }

  /**
   * Compresses a message slice into a plain-text summary (`brain.py:summarize`).
   *
   * With `agentSystemPrompt` the agent summarizes in first person using its own
   * identity prompt and the rendered memory-tree spine for context. Without it a
   * neutral third-party summary is produced.
   */
  async summarize(messages: WireMessage[], options: SummarizeOptions = {}): Promise<string> {
    return (await this.summarizeDetailed(messages, options)).content
  }

  async summarizeDetailed(
    messages: WireMessage[],
    options: SummarizeOptions = {},
  ): Promise<BrainSummaryResult> {
    const transcript = renderSummaryTranscript(messages)
    const contextHint = options.contextHint ?? ''
    const thinking = this.summaryConfig.thinking ?? false
    const thinkingEffort = thinking ? (this.summaryConfig.thinking_effort ?? null) : 'none'

    let thinkMessages: WireMessage[]
    let systemPrompt: string
    if (options.agentSystemPrompt) {
      const hintLine = contextHint ? tr('brain.summary.context_hint', { hint: contextHint }) : ''
      const sliceMsg = tr('brain.summary.subjective_slice', {
        hint: hintLine,
        content: transcript,
      })
      systemPrompt = options.agentSystemPrompt
      thinkMessages = [
        ...(options.stmContext ?? []),
        { role: 'system', content: sliceMsg },
        { role: 'user', content: tr('brain.summary.subjective_instruction') },
      ]
    } else {
      systemPrompt =
        tr('brain.summary.objective_prompt') +
        (contextHint ? tr('brain.summary.objective_hint', { hint: contextHint }) : '')
      thinkMessages = [{ role: 'user', content: transcript }]
    }

    const response = await this.think(
      thinkMessages,
      systemPrompt,
      options.signal,
      undefined,
      'summary',
      {
        thinking,
        thinkingEffort,
        // A dedicated summary model does not run on the main chain, so a model
        // switch must not abort it. A summary that follows the main model does.
        interruptible: this.hasDedicatedSummaryModel() ? false : undefined,
        usageMeta: { contextHint },
      },
    )
    return {
      content: parseSummaryText(response.content),
      usage: response.usage,
      reasoningContent: response.reasoningContent,
    }
  }

  async queryWithVision(
    messages: WireMessage[],
    options: {
      visionProvider?: string
      visionModel?: string
      requireVideo?: boolean
      signal?: AbortSignal
      maxTokens?: number
      /** Label of the analyzed material (for example a file path), reported with usage. */
      label?: string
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
    const thinking = this.visionConfig.thinking !== false
    const effort = thinking ? this.visionConfig.thinking_effort || this.thinkingEffort : 'none'
    const started = Date.now()
    const response = await provider.complete({
      messages,
      model: visionModel,
      maxTokens: options.maxTokens ?? this.maxTokens,
      thinkingEffort: effort,
      signal: options.signal,
    })
    this.emitUsage('vision', response, started, {
      thinking,
      thinkingEffort: effort,
      label: options.label,
    })
    return response.content
  }

  /**
   * Validates and applies an explicit model switch. The provider must be
   * registered and the model must support tool use (`brain.py:switch_model`).
   * In-flight calls on the previous model are aborted; their turns retry on the
   * new active model.
   */
  switchModel(providerName: string, modelId = ''): void {
    const provider = this.providers.get(providerName)
    if (!provider) {
      throw new ProviderNotFoundError(providerName)
    }
    const model = modelId.trim() || provider.defaultModel
    if (!model) {
      throw new ModelNotSupportedError(
        tr('brain.validation.model_missing', { provider: providerName }),
      )
    }
    if (!this.providerSupportsTools(provider, model)) {
      throw new ModelNotSupportedError(
        tr('brain.validation.model_tool_unsupported', {
          model,
          provider: providerName,
        }),
      )
    }
    const previous = { provider: this.activeProvider, model: this.activeModel }
    this.activeProvider = provider.name
    this.activeModel = model
    // A manual selection is the new primary model: stop probing the old one.
    this.recoveryTarget = null
    this.recoveryNotBeforeMs = 0
    this.recoveryAttempts = 0
    this.lastSwitchCause = null
    log.info(`Switched model: ${previous.provider}/${previous.model} → ${provider.name}/${model}`)
    // Bumping the generation also makes retry loops abandon stale candidate lists.
    this.switchGeneration += 1
    let interrupted = 0
    for (const call of [...this.inflight]) {
      if (!call.interruptible) continue
      this.inflight.delete(call)
      call.controller.abort(new ModelCallInterruptedError(call.provider, call.model))
      interrupted += 1
    }
    if (interrupted > 0) {
      log.info(
        tr('brain.switch.interrupted_calls', {
          count: interrupted,
          provider: provider.name,
          model,
        }),
      )
    }
  }

  getRecoveryTarget(): { provider: string; model: string } | null {
    return this.recoveryTarget ? { ...this.recoveryTarget } : null
  }

  /**
   * Restores the "running on a fallback" state after a restart so the automatic
   * switch-back continues across processes.
   */
  restoreFallbackState(provider: string, model: string): void {
    const p = provider.trim()
    const m = model.trim()
    if (!p || !m) return
    if (p === this.activeProvider && m === this.activeModel) return
    this.recoveryTarget = { provider: p, model: m }
    this.recoveryNotBeforeMs = 0
    this.recoveryAttempts = 0
  }

  /** Resolves one fallback entry against the current registry (`brain.py:_fallback_model_for`). */
  private resolveFallbackEntry(entry: string): string {
    const text = String(entry).trim()
    if (!text) {
      throw new Error(tr('brain.validation.fallback_empty'))
    }
    const slashIdx = text.indexOf('/')
    const name = slashIdx < 0 ? text : text.slice(0, slashIdx)
    const model = slashIdx < 0 ? '' : text.slice(slashIdx + 1)
    if (!name || (slashIdx >= 0 && !model)) {
      throw new Error(tr('brain.validation.fallback_invalid', { entry: text }))
    }
    const provider = this.providers.get(name)
    if (!provider) {
      throw new ProviderNotFoundError(name)
    }
    const resolved = model || provider.defaultModel
    if (!resolved) {
      throw new ModelNotSupportedError(
        tr('brain.validation.fallback_model_missing', { provider: name }),
      )
    }
    if (!this.providerSupportsTools(provider, resolved)) {
      throw new ModelNotSupportedError(
        tr('brain.validation.fallback_tool_unsupported', { model: resolved, provider: name }),
      )
    }
    return text
  }

  /** Keeps only the fallback entries that resolve against the current registry. */
  private resolveFallbacksLenient(entries: readonly string[]): string[] {
    const kept: string[] = []
    for (const entry of entries) {
      try {
        kept.push(this.resolveFallbackEntry(entry))
      } catch {
        // Unregistered provider or unusable model.
      }
    }
    return kept
  }

  /**
   * Replaces the fallback chain, dropping entries that cannot be resolved yet.
   * Meant for startup configuration, where a provider may still be waiting for
   * its key and one bad entry must not abort the start.
   */
  configureFallbacks(entries: readonly string[]): string[] {
    this.fallbacks = this.resolveFallbacksLenient(entries)
    return [...this.fallbacks]
  }

  private computeModelConfig(patch: ModelConfigPatch): ResolvedModelConfig {
    const fallbacks =
      patch.fallbacks !== undefined && patch.fallbacks !== null
        ? patch.fallbacks.map((entry) => this.resolveFallbackEntry(entry))
        : [...this.fallbacks]
    return {
      thinkingEffort:
        patch.thinking_effort !== undefined ? patch.thinking_effort : this.thinkingEffort,
      fallbacks,
      summary: patch.summary ? { ...this.summaryConfig, ...patch.summary } : this.summaryConfig,
      vision: patch.vision ? { ...this.visionConfig, ...patch.vision } : this.visionConfig,
    }
  }

  private applyModelConfig(next: ResolvedModelConfig): void {
    this.thinkingEffort = next.thinkingEffort
    this.fallbacks = next.fallbacks
    this.summaryConfig = next.summary
    this.visionConfig = next.vision
  }

  /**
   * Validates and applies a model configuration change. Fallback entries are
   * checked against the registered providers first, so an invalid entry throws
   * and changes nothing (`brain.py:update_model_config`).
   */
  updateModelConfig(patch: ModelConfigPatch): ModelConfigSnapshot {
    const next = this.computeModelConfig(patch)
    this.applyModelConfig(next)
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

  private mainCandidates(options: { includeRecovery: boolean }): ModelCandidate[] {
    const candidates: ModelCandidate[] = []
    if (
      options.includeRecovery &&
      this.recoveryTarget &&
      this.fallbackRecoverySeconds >= 0 &&
      Date.now() >= this.recoveryNotBeforeMs
    ) {
      const target = this.recoveryTarget
      const provider = this.providers.get(target.provider)
      if (provider && this.providerSupportsTools(provider, target.model)) {
        candidates.push({
          provider: target.provider,
          model: target.model,
          tries: 1,
          kind: 'recovery',
        })
      }
    }
    candidates.push({
      provider: this.activeProvider,
      model: this.activeModel,
      tries: ACTIVE_CANDIDATE_TRIES,
      kind: 'active',
    })
    const seen = new Set([`${this.activeProvider}\0${this.activeModel}`])
    for (const entry of this.fallbacks) {
      const { provider: name, model } = splitProviderModel(entry)
      const provider = name ? this.providers.get(name) : undefined
      if (!provider) continue
      const resolved = model || provider.defaultModel
      if (!resolved || !this.providerSupportsTools(provider, resolved)) continue
      const key = `${provider.name}\0${resolved}`
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push({
        provider: provider.name,
        model: resolved,
        tries: FALLBACK_CANDIDATE_TRIES,
        kind: 'fallback',
      })
    }
    return candidates
  }

  private resolveScopedCandidate(scope: string): {
    candidates: ModelCandidate[]
    thinkingEffort: string | null
    thinking: boolean | null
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
      const list: ModelCandidate[] = [
        { provider: preferredProv, model: resolvedModel, tries: 1, kind: 'scoped' },
      ]
      if (preferredProv !== this.activeProvider && this.activeProvider) {
        list.push({
          provider: this.activeProvider,
          model: this.activeModel,
          tries: 1,
          kind: 'scoped',
        })
      }
      return { candidates: list, thinkingEffort: effort, thinking: cfgThinking }
    }

    if (scope === 'summary') {
      // Python `summary_thinking` defaults to off.
      const thinking = this.summaryConfig.thinking ?? false
      const thinkingEffort = thinking ? (this.summaryConfig.thinking_effort ?? null) : 'none'
      if (this.hasDedicatedSummaryModel()) {
        const providerName = this.summaryConfig.provider || this.activeProvider
        const provider = this.providers.get(providerName)
        if (!provider) throw new ProviderNotFoundError(providerName)
        const model = this.summaryConfig.model || provider.defaultModel
        if (!model) {
          throw new ModelNotSupportedError(
            tr('brain.validation.summary_model_missing', { provider: providerName }),
          )
        }
        return {
          candidates: [
            { provider: providerName, model, tries: DEDICATED_SUMMARY_TRIES, kind: 'scoped' },
          ],
          thinkingEffort,
          thinking,
        }
      }
      // Follows the main model chain, but must not steal the active slot.
      return {
        candidates: this.mainCandidates({ includeRecovery: false }).map((candidate) => ({
          ...candidate,
          kind: 'scoped' as const,
        })),
        thinkingEffort,
        thinking,
      }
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

    return {
      candidates: this.mainCandidates({ includeRecovery: true }),
      thinkingEffort: this.thinkingEffort,
      thinking: null,
    }
  }

  private noteRecoveryFailure(): void {
    if (!this.recoveryTarget) return
    this.recoveryAttempts += 1
    const baseSec = Math.max(this.fallbackRecoverySeconds, FALLBACK_RECOVERY_MIN_DELAY_SECONDS)
    const backoffSec = Math.min(
      baseSec * 2 ** Math.max(0, this.recoveryAttempts - 1),
      FALLBACK_RECOVERY_MAX_DELAY_SECONDS,
    )
    this.recoveryNotBeforeMs = Date.now() + backoffSec * 1000
  }

  private adoptMainResult(candidate: ModelCandidate, resolvedModel: string): void {
    const previous = { provider: this.activeProvider, model: this.activeModel }
    const changed = previous.provider !== candidate.provider || previous.model !== resolvedModel
    if (candidate.kind === 'recovery') {
      this.activeProvider = candidate.provider
      this.activeModel = resolvedModel
      this.recoveryTarget = null
      this.recoveryAttempts = 0
      this.recoveryNotBeforeMs = 0
      if (changed) {
        this.lastSwitchCause = 'recovery'
        log.warn(
          `Recovered to ${candidate.provider}/${resolvedModel} after running on ${previous.provider}/${previous.model}`,
        )
      }
      return
    }
    if (candidate.kind !== 'fallback') return
    if (!this.recoveryTarget && previous.provider) {
      // First degradation: remember the primary model that was left behind.
      this.recoveryTarget = { ...previous }
      this.recoveryAttempts = 0
      this.recoveryNotBeforeMs = Date.now() + Math.max(0, this.fallbackRecoverySeconds) * 1000
    }
    this.activeProvider = candidate.provider
    this.activeModel = resolvedModel
    this.lastSwitchCause = 'fallback'
    if (changed) {
      log.warn(
        `Fell back to ${candidate.provider}/${resolvedModel} after ${previous.provider}/${previous.model} failed`,
      )
    }
  }

  /**
   * Retries one candidate with exponential backoff. Admin pauses, caller
   * aborts and model-switch interruptions are never retried (`brain.py:_attempt`).
   */
  private async attemptCandidate(
    candidate: ModelCandidate,
    provider: LLMProvider,
    model: string,
    ctx: {
      messages: WireMessage[]
      systemPrompt: string
      tools?: LLMToolSpec[]
      thinkingEffort: string | null
      maxTokens: number
      signal?: AbortSignal
      interruptible: boolean
      mainOwned: boolean
      expectedGeneration: number | null
    },
  ): Promise<{ response: LLMResponse; startedAt: number }> {
    let lastError: unknown
    for (let attempt = 0; attempt < candidate.tries; attempt += 1) {
      if (ctx.expectedGeneration !== null && this.switchGeneration !== ctx.expectedGeneration) {
        throw new ModelCallInterruptedError(candidate.provider, model)
      }
      if (ctx.mainOwned && this.mainCallsSuspended) {
        throw new ModelCallSuspendedError(candidate.provider, model)
      }
      const call: InflightCall = {
        controller: new AbortController(),
        provider: candidate.provider,
        model,
        mainOwned: ctx.mainOwned,
        interruptible: ctx.interruptible,
      }
      if (ctx.interruptible) this.inflight.add(call)
      const combined = ctx.signal
        ? AbortSignal.any([ctx.signal, call.controller.signal])
        : call.controller.signal
      const startedAt = Date.now()
      try {
        const response = await provider.complete({
          messages: ctx.messages,
          systemPrompt: ctx.systemPrompt,
          tools: ctx.tools,
          model,
          maxTokens: ctx.maxTokens,
          thinkingEffort: ctx.thinkingEffort,
          signal: combined,
        })
        return { response, startedAt }
      } catch (err) {
        if (call.controller.signal.aborted) {
          throw call.controller.signal.reason
        }
        if (ctx.signal?.aborted) throw err
        lastError = err
        if (attempt < candidate.tries - 1) {
          log.warn(
            `LLM call ${candidate.provider}/${model} failed (attempt ${attempt + 1}/${candidate.tries}), retrying in ${(this.retryBackoffMs * 2 ** attempt) / 1000}s:`,
            err,
          )
          await this.waitRetryBackoff(attempt, ctx.signal)
        }
      } finally {
        this.inflight.delete(call)
      }
    }
    throw lastError
  }

  /** Exponential backoff before the next attempt of a failing candidate. */
  private waitRetryBackoff(attempt: number, signal?: AbortSignal): Promise<void> {
    const delayMs = this.retryBackoffMs * 2 ** attempt
    if (delayMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, delayMs)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Runs one model call over the per-call candidate chain: the active model
   * (3 attempts), then the configured fallbacks (2 attempts each), with
   * exponential backoff between attempts. A call interrupted by an explicit
   * model switch is retried on the newly active model instead of failing the
   * turn (`brain.py:think`).
   */
  async think(
    messages: WireMessage[],
    systemPrompt = '',
    signal?: AbortSignal,
    tools?: LLMToolSpec[],
    scope = 'main',
    options: ThinkOptions = {},
  ): Promise<LLMResponse> {
    const summaryFollowsMain = scope === 'summary' && !this.hasDedicatedSummaryModel()
    const mainOwned = scope === 'main' && options.persistSwitch !== false
    const interruptible = options.interruptible ?? (scope === 'main' || summaryFollowsMain)
    if (mainOwned && this.mainCallsSuspended) {
      throw new ModelCallSuspendedError()
    }
    const preparedMessages =
      this.messageTimePrefix && scope !== 'memory_extract'
        ? prependMessageTimestamps(messages)
        : messages

    let lastError: unknown = new NoActiveModelError()
    let interruptions = 0
    for (;;) {
      // Recorded with the candidate list: a switch between resolving and
      // calling is detected and the list is resolved again from the new model.
      const generation = this.switchGeneration
      const { candidates, thinkingEffort, thinking } = this.resolveScopedCandidate(scope)
      if (!candidates[0]?.provider) {
        // Say what is missing instead of "provider '' is not registered".
        throw new NoActiveModelError()
      }
      const effort =
        options.thinking === false ? 'none' : (options.thinkingEffort ?? thinkingEffort)
      let interrupted: ModelCallInterruptedError | null = null
      for (const candidate of candidates) {
        const provider = this.providers.get(candidate.provider)
        if (!provider) {
          lastError = new ProviderNotFoundError(candidate.provider)
          continue
        }
        const resolvedModel = candidate.model || provider.defaultModel
        try {
          const { response, startedAt } = await this.attemptCandidate(
            candidate,
            provider,
            resolvedModel,
            {
              messages: preparedMessages,
              systemPrompt,
              tools,
              thinkingEffort: effort,
              maxTokens: options.maxTokens ?? this.maxTokens,
              signal,
              interruptible,
              mainOwned,
              expectedGeneration: interruptible ? generation : null,
            },
          )
          if (mainOwned && candidate.kind === 'recovery') {
            log.info(
              `Recovery probe ${candidate.provider}/${resolvedModel} succeeded (input_tokens=${response.usage['input_tokens'] ?? 0}, output_tokens=${response.usage['output_tokens'] ?? 0})`,
            )
          }
          if (mainOwned) this.adoptMainResult(candidate, resolvedModel)
          this.emitUsage(scope, response, startedAt, {
            thinking: options.thinking ?? thinking,
            thinkingEffort: effort,
            contextHint: options.usageMeta?.contextHint,
            label: options.usageMeta?.label,
          })
          return response
        } catch (err) {
          if (err instanceof ModelCallSuspendedError) throw err
          if (err instanceof ModelCallInterruptedError) {
            interrupted = err
            break
          }
          // A caller that cancelled its own call is no provider failure; a
          // cancellation is no `Exception` in Python either.
          const cancelled = signal?.aborted === true
          if (mainOwned && candidate.kind === 'recovery') {
            // The primary model is still unavailable: keep the fallback and
            // back off before probing it again.
            this.noteRecoveryFailure()
            if (!cancelled) {
              log.warn(`Recovery probe ${candidate.provider}/${resolvedModel} failed:`, err)
            }
          } else if (!cancelled) {
            log.warn(
              `Provider ${candidate.provider}/${resolvedModel} exhausted (${candidate.tries} tries):`,
              err,
            )
          }
          lastError = err
        }
      }
      if (interrupted === null) throw lastError
      interruptions += 1
      if (interruptions > MAX_MODEL_SWITCH_INTERRUPTS) throw interrupted
      log.info(
        tr('brain.switch.retry_with_active', {
          provider: interrupted.provider,
          model: interrupted.model,
        }),
      )
    }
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
      tr('memory.extract.facts_system'),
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
      tr('memory.extract.reconcile_system'),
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
