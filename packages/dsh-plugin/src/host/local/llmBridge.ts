import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type {
  DshAttachments,
  DshContentBlock,
  DshLlm,
  DshLlmProviderInfo,
  DshLlmModelInfo,
  DshStreamChunk,
} from '../dsh/types.js'

export interface LlmModelDescriptor {
  readonly provider: string
  readonly id: string
  readonly name?: string
}

export interface LlmAdapter {
  listProviders(): readonly DshLlmProviderInfo[]
  listModels(provider: string): Promise<readonly (DshLlmModelInfo | LlmModelDescriptor)[]>
  stream(options: {
    provider: string
    model: string
    messages: readonly unknown[]
    system?: string
    tools?: readonly unknown[]
    temperature?: number
    maxTokens?: number
    sessionId?: string
    signal?: AbortSignal
  }): AsyncIterable<DshStreamChunk>
  defaultModel?(): Promise<{ provider: string; model: string } | null>
  readonly attachments?: DshAttachments
}

export interface DshLlmBridgeOptions {
  readonly llm: LlmAdapter
  readonly token?: string
  /**
   * Stable session identity passed to `ctx.llm.stream({ sessionId })` when an
   * incoming OpenAI request does not supply one. DSH adapters and `llm/stream`
   * middleware (such as `dsh-opencode-session` and built-in OpenCode/DeepSeek
   * routing headers) require `sessionId` for sticky routing and prompt cache.
   */
  readonly sessionId?: string
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

export type BridgeState = 'stopped' | 'starting' | 'running' | 'error'

export interface BridgeInfo {
  readonly url: string
  readonly token: string
  readonly providerName: 'dsh-bridge'
  readonly model: 'dsh-default'
  readonly state: BridgeState
  readonly port: number
}

interface OpenAIToolCall {
  readonly id?: string
  readonly index?: number
  readonly type?: string
  readonly function?: { readonly name?: string; readonly arguments?: string }
}

interface OpenAIMessage {
  readonly role?: string
  readonly content?: unknown
  readonly tool_call_id?: string
  readonly tool_calls?: readonly OpenAIToolCall[]
  readonly name?: string
}

interface OpenAIRequest {
  readonly model?: string
  readonly messages?: readonly OpenAIMessage[]
  readonly tools?: readonly {
    readonly type?: string
    readonly function?: {
      readonly name?: string
      readonly description?: string
      readonly parameters?: unknown
    }
  }[]
  readonly tool_choice?: unknown
  readonly stream?: boolean
  readonly temperature?: number
  readonly max_tokens?: number
  readonly max_completion_tokens?: number
  readonly stream_options?: { readonly include_usage?: boolean }
  readonly prompt_cache_key?: string
  readonly user?: string
}

interface ParsedModel {
  readonly provider: string
  readonly model: string
}

const MAX_BODY_BYTES = 32 * 1024 * 1024
const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i
const DEFAULT_MODEL_ID = 'dsh-default'
const SESSION_HEADERS = [
  'x-opencode-session',
  'x-deepseek-harness-session-id',
  'x-session-id',
  'x-session-affinity',
  'x-coworker-session-id',
] as const

function firstHeaderValue(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const item of value) {
      const trimmed = item.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function bearerMatches(header: string | undefined, token: string): boolean {
  if (!header) return false
  const prefix = 'bearer '
  if (header.slice(0, prefix.length).toLowerCase() !== prefix) return false
  const provided = Buffer.from(header.slice(prefix.length).trim(), 'utf8')
  const expected = Buffer.from(token, 'utf8')
  return provided.byteLength === expected.byteLength && timingSafeEqual(provided, expected)
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function openAiError(
  res: ServerResponse,
  status: number,
  message: string,
  code?: string,
  type = 'invalid_request_error',
): void {
  sendJson(res, status, {
    error: {
      message,
      type,
      ...(code ? { code } : {}),
    },
  })
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.byteLength
    if (total > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function contentBlocksFromOpenAiText(content: unknown): DshContentBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const blocks: DshContentBlock[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    const type = asString(part['type'])
    if (type === 'text' && typeof part['text'] === 'string' && part['text']) {
      blocks.push({ type: 'text', text: part['text'] })
    }
  }
  return blocks
}

function imagePartFromOpenAiContent(
  content: unknown,
): Array<{ type: 'image'; mediaType: string; data: string; name?: string }> {
  if (!Array.isArray(content)) return []
  const parts: Array<{ type: 'image'; mediaType: string; data: string; name?: string }> = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (asString(part['type']) !== 'image_url') continue
    const image = part['image_url']
    const url = typeof image === 'string' ? image : isRecord(image) ? asString(image['url']) : ''
    const match = IMAGE_DATA_URL.exec(url.trim())
    if (!match) continue
    parts.push({
      type: 'image',
      mediaType: match[1]!.toLowerCase(),
      data: match[2]!.replace(/\s+/g, ''),
      ...(isRecord(image) && typeof image['name'] === 'string' ? { name: image['name'] } : {}),
    })
  }
  return parts
}

function toolSchemasFromOpenAi(
  tools: OpenAIRequest['tools'],
): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
  const schemas: Array<{ name: string; description: string; parameters: Record<string, unknown> }> =
    []
  if (!Array.isArray(tools)) return schemas
  for (const tool of tools) {
    if (!isRecord(tool) || asString(tool['type']) !== 'function') continue
    const fn = tool['function']
    if (!isRecord(fn)) continue
    const name = asString(fn['name']).trim()
    if (!name) continue
    schemas.push({
      name,
      description: asString(fn['description']),
      parameters: isRecord(fn['parameters'])
        ? (fn['parameters'] as Record<string, unknown>)
        : { type: 'object', properties: {}, required: [] },
    })
  }
  return schemas
}

function openAiUsage(usage: unknown): Record<string, unknown> | undefined {
  if (!isRecord(usage)) return undefined
  const input = typeof usage['inputTokens'] === 'number' ? usage['inputTokens'] : undefined
  const output = typeof usage['outputTokens'] === 'number' ? usage['outputTokens'] : undefined
  if (input === undefined && output === undefined) return undefined
  const prompt = input ?? 0
  const completion = output ?? 0
  const total =
    typeof usage['totalTokens'] === 'number' ? usage['totalTokens'] : prompt + completion
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(typeof usage['cacheReadTokens'] === 'number'
      ? { prompt_tokens_details: { cached_tokens: usage['cacheReadTokens'] } }
      : {}),
  }
}

function finishReasonOf(kind: string): 'stop' | 'tool_calls' | 'length' {
  if (kind === 'tool-calls') return 'tool_calls'
  if (kind === 'max-tokens') return 'length'
  return 'stop'
}

/**
 * Loopback OpenAI-compatible bridge that lends DSH models to a local Coworker
 * child process. Every request requires the one-time bearer token; the listener
 * is bound to `127.0.0.1:0`.
 */
export class DshLlmBridgeServer {
  private readonly token: string
  private readonly defaultSessionId: string
  private readonly llm: LlmAdapter
  private readonly logger: DshLlmBridgeOptions['logger']
  private server: Server | null = null
  private port = 0
  private state: BridgeState = 'stopped'
  private lastError = ''
  private defaultModelHint: ParsedModel | null = null

  constructor(options: DshLlmBridgeOptions) {
    this.llm = options.llm
    this.logger = options.logger
    this.token = options.token?.trim() || randomBytes(32).toString('base64url')
    this.defaultSessionId =
      options.sessionId?.trim() || `coworker-bridge-${randomBytes(8).toString('hex')}`
  }

  get info(): BridgeInfo {
    return {
      url: this.url,
      token: this.token,
      providerName: 'dsh-bridge',
      model: DEFAULT_MODEL_ID,
      state: this.state,
      port: this.port,
    }
  }

  get url(): string {
    return this.port > 0 ? `http://127.0.0.1:${this.port}/v1` : ''
  }

  get lastErrorText(): string {
    return this.lastError
  }

  async start(): Promise<BridgeInfo> {
    if (this.state === 'running') return this.info
    this.state = 'starting'
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (res.headersSent) {
          res.end()
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        openAiError(res, 500, message, 'internal_error', 'server_error')
      })
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.state = 'error'
        this.lastError = error.message
        reject(error)
      }
      server.once('error', onError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError)
        const address = server.address()
        if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
          this.state = 'error'
          this.lastError = 'bridge did not bind to 127.0.0.1'
          server.close()
          reject(new Error(this.lastError))
          return
        }
        this.port = address.port
        this.state = 'running'
        this.lastError = ''
        this.logger?.info(`DSH LLM bridge listening on http://127.0.0.1:${this.port}/v1`)
        resolve()
      })
    })
    return this.info
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    this.state = 'stopped'
    this.port = 0
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!bearerMatches(req.headers.authorization, this.token)) {
      openAiError(res, 401, 'invalid API key', 'invalid_api_key', 'authentication_error')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      await this.handleModels(res)
      return
    }
    if (
      req.method === 'POST' &&
      (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')
    ) {
      await this.handleCompletions(req, res)
      return
    }
    openAiError(res, 404, 'not found', 'not_found')
  }

  private async handleModels(res: ServerResponse): Promise<void> {
    const providers = this.llm.listProviders()
    const data: Array<Record<string, unknown>> = []
    const created = Math.floor(Date.now() / 1000)
    const defaultModel = await this.resolveDefaultModel().catch(() => null)
    data.push({
      id: DEFAULT_MODEL_ID,
      object: 'model',
      created,
      owned_by: 'dsh',
      ...(defaultModel ? { name: `${defaultModel.provider}/${defaultModel.model}` } : {}),
    })
    for (const provider of providers) {
      let models: readonly (DshLlmModelInfo | LlmModelDescriptor)[] = []
      try {
        models = await this.llm.listModels(provider.id)
      } catch (error) {
        this.logger?.warn(
          `listModels(${provider.id}) failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      for (const model of models) {
        data.push({
          id: `${provider.id}/${model.id}`,
          object: 'model',
          created,
          owned_by: provider.id,
          ...(model.name ? { name: model.name } : {}),
        })
      }
    }
    sendJson(res, 200, { object: 'list', data })
  }

  private async resolveDefaultModel(): Promise<ParsedModel | null> {
    if (this.defaultModelHint) return this.defaultModelHint
    const explicit = await this.llm.defaultModel?.()
    if (explicit) {
      this.defaultModelHint = { provider: explicit.provider, model: explicit.model }
      return this.defaultModelHint
    }
    for (const provider of this.llm.listProviders()) {
      try {
        const models = await this.llm.listModels(provider.id)
        const first = models[0]
        if (first) {
          this.defaultModelHint = { provider: provider.id, model: first.id }
          return this.defaultModelHint
        }
      } catch {
        // Try the next provider.
      }
    }
    return null
  }

  private async resolveModel(requested: string | undefined): Promise<ParsedModel | null> {
    const raw = requested?.trim() ?? ''
    if (!raw || raw === DEFAULT_MODEL_ID) return this.resolveDefaultModel()
    const slash = raw.indexOf('/')
    if (slash > 0) {
      const provider = raw.slice(0, slash)
      const model = raw.slice(slash + 1)
      if (provider && model) return { provider, model }
    }
    const fallback = await this.resolveDefaultModel()
    if (!fallback) return null
    return { provider: fallback.provider, model: raw }
  }

  private async buildMessages(
    messages: readonly OpenAIMessage[],
  ): Promise<{ system: string; messages: unknown[] }> {
    const systemParts: string[] = []
    const converted: unknown[] = []
    const attachments = this.llm.attachments
    for (const message of messages) {
      const role = asString(message.role)
      if (role === 'system' || role === 'developer') {
        const text = contentBlocksFromOpenAiText(message.content)
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        if (text) systemParts.push(text)
        continue
      }
      if (role === 'tool' || role === 'function') {
        const callId = asString(message.tool_call_id ?? message.name)
        const text = contentBlocksFromOpenAiText(message.content)
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        converted.push({
          id: randomId(),
          role: 'tool',
          content: [{ type: 'text', text }],
          source: { kind: 'tool', callId },
          toolCallId: callId,
        })
        continue
      }
      if (role === 'assistant') {
        const content = contentBlocksFromOpenAiText(message.content)
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) {
            if (!isRecord(call)) continue
            const fn = isRecord(call['function']) ? call['function'] : {}
            const name = asString(fn['name'])
            if (!name) continue
            content.push({
              type: 'tool-call',
              id: asString(call['id']) || randomId(),
              name,
              arguments: asString(fn['arguments']) || '{}',
            })
          }
        }
        converted.push({
          id: randomId(),
          role: 'assistant',
          content,
          source: {
            kind: 'model',
            provider: this.defaultModelHint?.provider ?? 'dsh',
            model: this.defaultModelHint?.model ?? 'dsh',
          },
        })
        continue
      }
      const textBlocks = contentBlocksFromOpenAiText(message.content)
      const imageParts = imagePartFromOpenAiContent(message.content)
      if (imageParts.length > 0) {
        if (attachments) {
          const admitted = await attachments.admitPromptContent([
            ...textBlocks.map((block) =>
              block.type === 'text' ? { type: 'text', text: block.text } : block,
            ),
            ...imageParts,
          ])
          const blocks: DshContentBlock[] = admitted.map((part) =>
            part.type === 'text'
              ? { type: 'text', text: part.text }
              : part.type === 'image'
                ? { type: 'image', attachment: part.attachment }
                : { type: 'text', text: '' },
          )
          converted.push({
            id: randomId(),
            role: 'user',
            content: blocks,
            source: { kind: 'user' },
          })
          continue
        }
        const placeholders = imageParts.map(
          (part) => `[image omitted: ${part.mediaType}${part.name ? ` ${part.name}` : ''}]`,
        )
        converted.push({
          id: randomId(),
          role: 'user',
          content: [
            ...textBlocks,
            ...placeholders.map((text) => ({ type: 'text', text }) as DshContentBlock),
          ],
          source: { kind: 'user' },
        })
        continue
      }
      if (textBlocks.length > 0) {
        converted.push({
          id: randomId(),
          role: 'user',
          content: textBlocks,
          source: { kind: 'user' },
        })
      }
    }
    return { system: systemParts.join('\n\n'), messages: converted }
  }

  private resolveSessionId(req: IncomingMessage, body: OpenAIRequest): string {
    for (const header of SESSION_HEADERS) {
      const value = firstHeaderValue(req.headers[header])
      if (value) return value
    }
    const cacheKey = asString(body.prompt_cache_key).trim()
    if (cacheKey) return cacheKey
    const user = asString(body.user).trim()
    if (user) return user
    return this.defaultSessionId
  }

  private async handleCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: OpenAIRequest
    try {
      const raw = await readBody(req)
      const parsed = JSON.parse(raw.toString('utf8')) as unknown
      if (!isRecord(parsed)) throw new Error('body must be a JSON object')
      body = parsed as OpenAIRequest
    } catch (error) {
      openAiError(res, 400, error instanceof Error ? error.message : 'invalid request')
      return
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      openAiError(res, 400, 'messages must be a non-empty array')
      return
    }
    const resolved = await this.resolveModel(body.model)
    if (!resolved) {
      openAiError(res, 503, 'no DSH model is configured', 'model_unavailable', 'server_error')
      return
    }
    const abort = new AbortController()
    req.on('close', () => abort.abort())
    const tools = toolSchemasFromOpenAi(body.tools)
    let built: { system: string; messages: unknown[] }
    try {
      built = await this.buildMessages(body.messages)
    } catch (error) {
      openAiError(res, 400, error instanceof Error ? error.message : 'invalid messages')
      return
    }
    const { system, messages } = built
    const sessionId = this.resolveSessionId(req, body)
    const options = {
      provider: resolved.provider,
      model: resolved.model,
      messages,
      ...(system ? { system } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
      ...(typeof body.max_tokens === 'number'
        ? { maxTokens: body.max_tokens }
        : typeof body.max_completion_tokens === 'number'
          ? { maxTokens: body.max_completion_tokens }
          : {}),
      sessionId,
      signal: abort.signal,
    }
    const completionId = `chatcmpl-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)
    const modelName = `${resolved.provider}/${resolved.model}`
    if (body.stream === true) {
      await this.streamCompletion(res, completionId, created, modelName, options)
      return
    }
    try {
      const completion = await this.collectCompletion(options)
      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model: modelName,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: completion.text || null,
              ...(completion.toolCalls.length > 0
                ? {
                    tool_calls: completion.toolCalls.map((call) => ({
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: call.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: completion.finish,
          },
        ],
        ...(completion.usage ? { usage: completion.usage } : {}),
      })
    } catch (error) {
      openAiError(
        res,
        502,
        error instanceof Error ? error.message : String(error),
        'upstream_error',
        'server_error',
      )
    }
  }

  private async collectCompletion(options: Parameters<LlmAdapter['stream']>[0]): Promise<{
    text: string
    toolCalls: Array<{ id: string; name: string; arguments: string }>
    finish: 'stop' | 'tool_calls' | 'length'
    usage?: Record<string, unknown>
  }> {
    let text = ''
    const calls = new Map<number, { id: string; name: string; arguments: string }>()
    let finish: 'stop' | 'tool_calls' | 'length' = 'stop'
    let usage: Record<string, unknown> | undefined
    for await (const chunk of this.llm.stream(options)) {
      switch (chunk.type) {
        case 'text-delta':
          text += chunk.text
          break
        case 'tool-call-delta': {
          const current = calls.get(chunk.index) ?? { id: chunk.id, name: '', arguments: '' }
          current.id = chunk.id || current.id
          if (chunk.name) current.name += chunk.name
          current.arguments += chunk.argumentsDelta
          calls.set(chunk.index, current)
          break
        }
        case 'usage':
          usage = openAiUsage(chunk.usage)
          break
        case 'finish':
          finish = finishReasonOf(chunk.reason.kind)
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            throw new Error(chunk.reason.failure?.message ?? `DSH model ${chunk.reason.kind}`)
          }
          break
        default:
          break
      }
    }
    return { text, toolCalls: [...calls.values()], finish, ...(usage ? { usage } : {}) }
  }

  private async streamCompletion(
    res: ServerResponse,
    completionId: string,
    created: number,
    model: string,
    options: Parameters<LlmAdapter['stream']>[0],
  ): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const write = async (value: unknown): Promise<void> => {
      if (res.writableEnded || res.destroyed) return
      const ok = res.write(`data: ${JSON.stringify(value)}\n\n`)
      if (!ok) await new Promise<void>((resolve) => res.once('drain', resolve))
    }
    const chunk = (
      delta: Record<string, unknown>,
      finish: string | null,
    ): Record<string, unknown> => ({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
    try {
      await write(chunk({ role: 'assistant' }, null))
      let usage: Record<string, unknown> | undefined
      const calls = new Map<number, { id: string; name: string; arguments: string }>()
      let finished = false
      for await (const event of this.llm.stream(options)) {
        if (event.type === 'text-delta' && event.text) {
          await write(chunk({ content: event.text }, null))
        } else if (event.type === 'reasoning-delta' && event.text) {
          await write(chunk({ reasoning_content: event.text }, null))
        } else if (event.type === 'tool-call-delta') {
          const current = calls.get(event.index) ?? { id: event.id, name: '', arguments: '' }
          current.id = event.id || current.id
          if (event.name) current.name += event.name
          const argumentsDelta = event.argumentsDelta
          current.arguments += argumentsDelta
          calls.set(event.index, current)
          await write(
            chunk(
              {
                tool_calls: [
                  {
                    index: event.index,
                    id: current.id,
                    type: 'function',
                    function: {
                      ...(event.name ? { name: current.name } : {}),
                      arguments: argumentsDelta,
                    },
                  },
                ],
              },
              null,
            ),
          )
        } else if (event.type === 'usage') {
          usage = openAiUsage(event.usage)
        } else if (event.type === 'finish') {
          if (event.reason.kind === 'error' || event.reason.kind === 'aborted') {
            await write({
              error: {
                message: event.reason.failure?.message ?? `DSH model ${event.reason.kind}`,
                type: 'server_error',
                code: event.reason.failure?.code ?? event.reason.kind,
              },
            })
          }
          await write(chunk({}, finishReasonOf(event.reason.kind)))
          finished = true
        }
      }
      if (!finished) await write(chunk({}, 'stop'))
      if (usage) {
        await write({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage,
        })
      }
      if (!res.writableEnded) res.end('data: [DONE]\n\n')
    } catch (error) {
      if (!res.writableEnded) {
        try {
          await write({
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'server_error',
            },
          })
        } catch {
          // The client already went away.
        }
        res.end('data: [DONE]\n\n')
      }
    }
  }
}

function randomId(): string {
  return randomBytes(8).toString('hex')
}

/** Adapt the live DSH `ctx.llm` service to the bridge contract. */
export function createDshLlmAdapter(ctx: {
  readonly llm?: DshLlm
  readonly attachments?: DshAttachments
  readonly sessionController?: { modelCatalog?(): Promise<unknown> }
}): LlmAdapter {
  return {
    listProviders: () => ctx.llm?.listProviders() ?? [],
    listModels: async (provider) => (ctx.llm ? ctx.llm.listModels(provider) : []),
    stream: (options) => {
      const llm = ctx.llm
      if (!llm) throw new Error('DSH llm service is unavailable')
      return llm.stream(options)
    },
    get attachments() {
      return ctx.attachments
    },
    async defaultModel() {
      const llm = ctx.llm
      if (!llm) return null
      const catalog = await ctx.sessionController?.modelCatalog?.().catch(() => undefined)
      if (isRecord(catalog)) {
        const direct = catalog['default']
        if (isRecord(direct) && typeof direct['provider'] === 'string') {
          return { provider: direct['provider'], model: String(direct['model'] ?? '') }
        }
        const providers = catalog['providers']
        if (Array.isArray(providers) && providers.length > 0) {
          const first = providers[0]
          if (isRecord(first) && typeof first['id'] === 'string') {
            const models = first['models']
            if (Array.isArray(models) && models.length > 0) {
              const model = models[0]
              const id = isRecord(model) ? String(model['id'] ?? '') : String(model ?? '')
              if (id) return { provider: first['id'], model: id }
            }
          }
        }
      }
      for (const provider of llm.listProviders()) {
        try {
          const models = await llm.listModels(provider.id)
          const first = models[0]
          if (first) return { provider: provider.id, model: first.id }
        } catch {
          // Continue with the next provider.
        }
      }
      return null
    },
  }
}
