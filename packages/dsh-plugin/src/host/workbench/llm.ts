import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { record, type ModelSelection } from './contracts.js'

const MAX_BODY = 4 * 1024 * 1024
const BRIDGE_MODEL = 'dsh-workbench'

type TextBlock = { type: 'text' | 'reasoning'; text: string }
type ToolBlock = { type: 'tool-call'; id: string; name: string; arguments: string }
type Message = { id: string; content: (TextBlock | ToolBlock)[] }
export type WorkbenchLlmMessage =
  | { role: 'user'; content: TextBlock[] }
  | (Message & { role: 'system'; source: { kind: 'system-prompt' } })
  | (Message & { role: 'assistant'; source: { kind: 'model'; provider: string; model: string } })
  | (Message & { role: 'tool'; source: { kind: 'tool'; callId: string }; toolCallId: string })

type Tool = { name: string; description: string; parameters: Record<string, unknown> }
type Usage = { inputTokens: number; outputTokens: number; totalTokens?: number }
export type WorkbenchLlmChunk =
  | { type: 'block-start' | 'block-end' }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: { kind: 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error' } }

type Generate = ModelSelection & {
  messages: WorkbenchLlmMessage[]
  system?: string
  tools?: Tool[]
  temperature?: number
  maxTokens?: number
  stop?: string[]
  signal?: AbortSignal
}
export interface WorkbenchLlm {
  listProviders(): { id: string; name: string }[]
  listModels(provider: string): Promise<readonly { id: string; name: string }[]>
  stream(options: Generate): AsyncIterable<WorkbenchLlmChunk>
}

function messageText(content: unknown): TextBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (content === null || content === undefined) return []
  if (
    Array.isArray(content) &&
    content.every((part) => record(part) && part.type === 'text' && typeof part.text === 'string')
  ) {
    return content.map((part) => ({ type: 'text', text: part.text as string }))
  }
  throw new Error('unsupported_content')
}

function toolBlock(value: unknown): ToolBlock {
  if (
    !record(value) ||
    value.type !== 'function' ||
    typeof value.id !== 'string' ||
    !record(value.function) ||
    typeof value.function.name !== 'string' ||
    typeof value.function.arguments !== 'string'
  )
    throw new Error('invalid_tool_call')
  return {
    type: 'tool-call',
    id: value.id,
    name: value.function.name,
    arguments: value.function.arguments,
  }
}

function toolSchema(value: unknown): Tool {
  if (
    !record(value) ||
    value.type !== 'function' ||
    !record(value.function) ||
    typeof value.function.name !== 'string'
  )
    throw new Error('invalid_tool')
  return {
    name: value.function.name,
    description: typeof value.function.description === 'string' ? value.function.description : '',
    parameters: record(value.function.parameters) ? value.function.parameters : { type: 'object' },
  }
}

function requestOptions(input: unknown, model: ModelSelection, signal: AbortSignal): Generate {
  if (
    !record(input) ||
    input.model !== BRIDGE_MODEL ||
    !Array.isArray(input.messages) ||
    input.messages.length < 1 ||
    input.messages.length > 2000
  )
    throw new Error('invalid_request')
  const messages: WorkbenchLlmMessage[] = []
  const system: string[] = []
  for (const message of input.messages as unknown[]) {
    if (!record(message)) throw new Error('invalid_request')
    const content = messageText(message.content)
    const id = randomUUID()
    switch (message.role) {
      case 'system':
      case 'developer':
        if (!messages.length) system.push(...content.map(({ text }) => text))
        else messages.push({ id, role: 'system', source: { kind: 'system-prompt' }, content })
        break
      case 'user':
        messages.push({ role: 'user', content })
        break
      case 'assistant': {
        const calls = Array.isArray(message.tool_calls)
          ? (message.tool_calls as unknown[]).map(toolBlock)
          : []
        const reasoning =
          typeof message.reasoning_content === 'string'
            ? [{ type: 'reasoning' as const, text: message.reasoning_content }]
            : []
        messages.push({
          id,
          role: 'assistant',
          source: { kind: 'model', ...model },
          content: [...reasoning, ...content, ...calls],
        })
        break
      }
      case 'tool': {
        const callId = message.tool_call_id
        if (typeof callId !== 'string' || !callId) throw new Error('invalid_tool_result')
        messages.push({
          id,
          role: 'tool',
          source: { kind: 'tool', callId },
          content,
          toolCallId: callId,
        })
        break
      }
      default:
        throw new Error('invalid_role')
    }
  }
  const maxTokens = input.max_completion_tokens ?? input.max_tokens
  const stop = typeof input.stop === 'string' ? [input.stop] : input.stop
  return {
    ...model,
    signal,
    messages,
    ...(system.length ? { system: system.join('\n\n') } : {}),
    ...(Array.isArray(input.tools) ? { tools: (input.tools as unknown[]).map(toolSchema) } : {}),
    ...(typeof input.temperature === 'number' && input.temperature >= 0 && input.temperature <= 2
      ? { temperature: input.temperature }
      : {}),
    ...(typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0
      ? { maxTokens }
      : {}),
    ...(Array.isArray(stop) && stop.length <= 4 && stop.every((s) => typeof s === 'string')
      ? { stop: stop as string[] }
      : {}),
  }
}

function json(response: ServerResponse, code: number, body: unknown): void {
  response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function respondError(response: ServerResponse, status: number, code: string): void {
  const error = {
    error: { code, type: status >= 500 ? 'server_error' : 'invalid_request_error', message: code },
  }
  if (!response.headersSent) json(response, status, error)
  else if (!response.destroyed) response.destroy()
}

async function readRequest(request: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += part.length
    if (bytes > MAX_BODY) throw new Error('body_too_large')
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
}

async function completions(
  request: IncomingMessage,
  response: ServerResponse,
  llm: WorkbenchLlm,
  model: ModelSelection,
  signal: AbortSignal,
): Promise<void> {
  if (Number(request.headers['content-length']) > MAX_BODY)
    return respondError(response, 413, 'body_too_large')
  let options: Generate
  let streaming: boolean
  let includeUsage: boolean
  try {
    const input = await readRequest(request)
    const data = record(input) ? input : {}
    streaming = data.stream === true
    includeUsage = record(data.stream_options) && data.stream_options.include_usage === true
    options = requestOptions(data, model, signal)
  } catch {
    return respondError(response, 400, 'invalid_request')
  }
  const envelope = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: BRIDGE_MODEL,
  }
  let finishReason: 'stop' | 'tool_calls' | 'length' | undefined
  const text: string[] = []
  const reasoning: string[] = []
  const toolCalls: {
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }[] = []
  const toolIndexes = new Map<number, number>()
  let usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined
  const emit = async (data: object) => {
    if (
      !response.write(
        `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk', ...data })}\n\n`,
      )
    ) {
      await once(response, 'drain', { signal })
    }
  }
  const delta = (value: object, finish_reason: string | null = null) =>
    emit({ choices: [{ index: 0, delta: value, finish_reason }] })
  if (streaming) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    await delta({ role: 'assistant', content: '' })
  }
  for await (const chunk of llm.stream(options)) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      if (streaming)
        await delta(
          chunk.type === 'text-delta' ? { content: chunk.text } : { reasoning_content: chunk.text },
        )
      else (chunk.type === 'text-delta' ? text : reasoning).push(chunk.text)
    } else if (chunk.type === 'tool-call-delta') {
      let index = toolIndexes.get(chunk.index)
      const fresh = index === undefined
      if (index === undefined) {
        index = toolCalls.length
        toolIndexes.set(chunk.index, index)
        toolCalls.push({ id: chunk.id, type: 'function', function: { name: '', arguments: '' } })
      }
      const entry = toolCalls[index]!
      if (chunk.name) entry.function.name = chunk.name
      if (streaming) {
        await delta({
          tool_calls: [
            {
              index,
              ...(fresh ? { type: 'function', id: chunk.id } : {}),
              function: {
                ...(chunk.name ? { name: chunk.name } : {}),
                arguments: chunk.argumentsDelta,
              },
            },
          ],
        })
      } else entry.function.arguments += chunk.argumentsDelta
    } else if (chunk.type === 'usage') {
      const { inputTokens, outputTokens, totalTokens } = chunk.usage
      usage = {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: totalTokens ?? inputTokens + outputTokens,
      }
    } else if (chunk.type === 'finish') {
      const { kind } = chunk.reason
      if (kind === 'error' || kind === 'aborted') throw new Error('model_unavailable')
      finishReason =
        kind === 'tool-calls' ? 'tool_calls' : kind === 'max-tokens' ? 'length' : 'stop'
    }
  }
  if (!finishReason) throw new Error('model_unavailable')
  if (streaming) {
    await delta({}, finishReason)
    if (includeUsage && usage) await emit({ choices: [], usage })
    response.end('data: [DONE]\n\n')
  } else {
    const message = {
      role: 'assistant',
      content: text.join('') || null,
      ...(reasoning.length ? { reasoning_content: reasoning.join('') } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    }
    json(response, 200, {
      ...envelope,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    })
  }
}

export async function startModelBridge(llm: WorkbenchLlm, model: ModelSelection) {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  let port = 0
  let active = false
  const lifetime = new AbortController()
  const server = createServer((request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? '')
    if (
      request.headers.host !== `127.0.0.1:${port}` ||
      request.headers.origin ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      return respondError(response, 401, 'unauthorized')
    }
    if (request.method === 'GET' && request.url === '/v1/models')
      return json(response, 200, { object: 'list', data: [{ id: BRIDGE_MODEL, object: 'model' }] })
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions')
      return respondError(response, 404, 'not_found')
    if (
      request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
    )
      return respondError(response, 415, 'invalid_content_type')
    if (active) return respondError(response, 429, 'model_busy')
    active = true
    const disconnect = new AbortController()
    response.once('close', () => disconnect.abort())
    const signal = AbortSignal.any([
      disconnect.signal,
      lifetime.signal,
      AbortSignal.timeout(120_000),
    ])
    const cancel = () => response.destroy()
    signal.addEventListener('abort', cancel, { once: true })
    void completions(request, response, llm, model, signal)
      .catch(() => respondError(response, 502, 'model_unavailable'))
      .finally(() => {
        signal.removeEventListener('abort', cancel)
        active = false
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (typeof address !== 'object' || !address) {
    server.close()
    throw new Error('model_unavailable')
  }
  port = address.port
  return {
    token,
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        lifetime.abort()
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
