import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import {
  BusyError,
  catalogFromOpenAITools,
  extractTextFromContent,
  extractTurnUserImages,
  extractToolMessageImages,
  extractTurnUserText,
  OpenAIChannel,
  type OpenAICompletion,
  type OpenAITurn,
} from './openai/openai.js'
import { OpenAIChatCompletionRequestSchema } from '@coworker/contracts'
import type { AgentRuntime, CommunicationTokenRegistry, IncomingAttachment } from '@coworker/core'
import { tr as trCore } from '@coworker/i18n'
import { trOpenAiCompat as tr } from './i18n.js'

const MODEL_ID = 'coworker'
const MAX_IMAGE_COUNT = 5
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const IMAGE_DATA_URL_RE = /^data:(image\/(?:jpeg|png|gif|webp))(?:;charset=[^;]+)?;base64,(.+)$/is
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
}
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

type ChatMessageLike = { role: string; content?: unknown; tool_call_id?: string | null }

/**
 * `startToolFollowup` gains an optional `attachments` field alongside the channel
 * work; the intersection keeps this router compiling against either signature.
 */
type ToolFollowupOptions = Parameters<OpenAIChannel['startToolFollowup']>[0] & {
  attachments?: IncomingAttachment[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function openaiError(message: string, code?: string) {
  return {
    error: {
      message,
      type: 'invalid_request_error',
      ...(code ? { code } : {}),
    },
  }
}

function firstSystemText(messages: Array<{ role: string; content?: unknown }>): string {
  const sys = messages.find((m) => m.role === 'system')
  return sys ? extractTextFromContent(sys.content) : ''
}

function trailingToolMessages(messages: ChatMessageLike[]): ChatMessageLike[] {
  const out: ChatMessageLike[] = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'tool') break
    out.push(m)
  }
  return out.reverse()
}

function imageUrlFromBlock(block: Record<string, unknown>): string | null {
  const blockType = String(block['type'] ?? '')
  if (blockType === 'image_url') {
    const imageUrl = block['image_url']
    if (typeof imageUrl === 'string') return imageUrl.trim() || null
    if (isRecord(imageUrl)) {
      const url = String(imageUrl['url'] ?? '').trim()
      return url || null
    }
    return null
  }
  if (blockType === 'image') {
    const source = block['source']
    if (!isRecord(source) || source['type'] !== 'base64') return null
    const mediaType = String(source['media_type'] ?? '')
      .trim()
      .toLowerCase()
    const data = String(source['data'] ?? '').replace(/\s+/g, '')
    if (!mediaType || !data) return null
    return `data:${mediaType};base64,${data}`
  }
  return null
}

function imageAttachmentFromUrl(url: string, index: number): IncomingAttachment {
  const match = IMAGE_DATA_URL_RE.exec(url.trim())
  if (!match) throw new Error(tr('api.openai.image_data_url_required'))
  const mediaType = match[1]!.toLowerCase()
  const extension = IMAGE_EXTENSIONS[mediaType]
  if (!extension) {
    throw new Error(tr('api.openai.image_unsupported_media', { media_type: mediaType }))
  }
  const encoded = match[2]!.replace(/\s+/g, '')
  if (encoded.length % 4 !== 0 || !STRICT_BASE64_RE.test(encoded)) {
    throw new Error(tr('api.openai.image_invalid_data'))
  }
  const raw = Buffer.from(encoded, 'base64')
  if (raw.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      trCore('api.attachment.too_large', {
        name: `image-${index}`,
        size: raw.byteLength,
        limit: MAX_IMAGE_BYTES,
      }),
    )
  }
  const filename = `image-${index}${extension}`
  return {
    filename,
    media_type: mediaType,
    saved_path: `inline://${filename}`,
    data: encoded,
  }
}

/** Parse data-URL images from OpenAI-style messages (user or tool), like Python `image_attachments_from_messages`. */
export function imageAttachmentsFromMessages(
  messages: ChatMessageLike[],
  startIndex = 1,
): IncomingAttachment[] {
  const attachments: IncomingAttachment[] = []
  const push = (url: string) => {
    attachments.push(imageAttachmentFromUrl(url, startIndex + attachments.length))
    if (attachments.length > MAX_IMAGE_COUNT) {
      throw new Error(trCore('api.attachment.count_exceeded', { limit: MAX_IMAGE_COUNT }))
    }
  }
  for (const message of messages) {
    const content = message.content
    if (typeof content === 'string') {
      if (content.trim().toLowerCase().startsWith('data:image/')) push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!isRecord(block)) continue
      const imageUrl = imageUrlFromBlock(block)
      if (imageUrl !== null) push(imageUrl)
    }
  }
  return attachments
}

function toolResults(messages: ChatMessageLike[]): Record<string, string> {
  const results: Record<string, string> = {}
  for (const item of trailingToolMessages(messages)) {
    const callId = String(item.tool_call_id ?? '').trim()
    if (!callId) continue
    results[callId] = extractTextFromContent(item.content)
  }
  if (Object.keys(results).length === 0) {
    throw new Error(tr('api.openai.tool_results_missing'))
  }
  return results
}

function completionBody(model: string, completion: OpenAICompletion) {
  const completionId = `chatcmpl-${randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)

  if (completion.timedOut) {
    return {
      id: completionId,
      object: 'chat.completion',
      created,
      model: model || MODEL_ID,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: tr('api.openai.timeout') },
          finish_reason: 'stop',
        },
      ],
      usage: completion.usage,
    }
  }

  if (completion.kind === 'tool_calls') {
    return {
      id: completionId,
      object: 'chat.completion',
      created,
      model: model || MODEL_ID,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: completion.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: completion.usage,
    }
  }

  return {
    id: completionId,
    object: 'chat.completion',
    created,
    model: model || MODEL_ID,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: completion.content ?? '' },
        finish_reason: 'stop',
      },
    ],
    usage: completion.usage,
  }
}

/**
 * `/v1`-prefixed view of the OpenAI-compatible router. The plugin registers
 * this against the reserved `/v1/*` public route; tests mount the relative
 * `createOpenAICompatRouter` directly.
 */
export function createOpenAICompatService(
  options: Parameters<typeof createOpenAICompatRouter>[0],
): { fetch(request: Request): Promise<Response> } {
  const router = createOpenAICompatRouter(options)
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      url.pathname = url.pathname.replace(/^\/v1(?=\/|$)/u, '') || '/'
      return router.fetch(new Request(url, request))
    },
  }
}

export function createOpenAICompatRouter(options: {
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  openaiChannel?: OpenAIChannel
}): Hono {
  const { runtime, tokens } = options
  const channel = options.openaiChannel ?? new OpenAIChannel()
  if (!options.openaiChannel) {
    channel.setInboundHandler((msg) => {
      runtime.enqueue({
        sender_id: msg.participant_id,
        content: msg.content,
        conversation_id: msg.conversation_id,
        source: 'openai',
        attachments: msg.attachments,
      })
    })
  }
  const app = new Hono()

  function authorize(
    authHeader: string | undefined,
  ):
    | { ok: true; participantId: string }
    | { ok: false; status: 401 | 503; body: ReturnType<typeof openaiError> } {
    const res = tokens.resolveTokenName(authHeader)
    if (res.ok) {
      return { ok: true, participantId: `openai:${res.name}` }
    }
    if (res.status === 503) {
      return {
        ok: false,
        status: 503,
        body: openaiError(trCore('api.auth.communication_token_unconfigured'), 'unconfigured'),
      }
    }
    return {
      ok: false,
      status: 401,
      body: openaiError(trCore('api.auth.communication_token_invalid'), 'invalid_api_key'),
    }
  }

  function trackUsageForTurn(turn: OpenAITurn): () => void {
    return runtime.brain.onUsage((evt) => {
      if (evt.scope === 'main' && turn.inFlight) {
        turn.addUsage(evt.usage['input_tokens'] ?? 0, evt.usage['output_tokens'] ?? 0)
      }
    })
  }

  function kickLoopIfNotRunning(signal?: AbortSignal): void {
    if (!runtime.isLoopRunning) {
      void runtime.stepOnce(signal).catch(() => {})
    }
  }

  app.get('/models', (c) => {
    const auth = authorize(c.req.header('authorization'))
    if (!auth.ok) return c.json(auth.body, auth.status)
    if (runtime.state.setup_mode) {
      return c.json(openaiError(tr('api.openai.setup_required'), 'setup_required'), 503)
    }
    return c.json({
      object: 'list',
      data: [
        {
          id: MODEL_ID,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'coworker',
        },
      ],
    })
  })

  app.post('/chat/completions', async (c) => {
    const auth = authorize(c.req.header('authorization'))
    if (!auth.ok) return c.json(auth.body, auth.status)

    if (runtime.state.setup_mode) {
      return c.json(openaiError(tr('api.openai.setup_required'), 'setup_required'), 503)
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json(openaiError(tr('api.openai.invalid_request'), 'invalid_request'), 400)
    }

    const parsed = OpenAIChatCompletionRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json(openaiError(tr('api.openai.invalid_request'), 'invalid_request'), 400)
    }

    const req = parsed.data
    const model = req.model || MODEL_ID
    const convId =
      c.req.header('x-coworker-conversation-id')?.trim() ||
      req.conversation_id?.trim() ||
      channel.resolveImplicitConversationId(auth.participantId, req.messages)

    const lastMsg = req.messages.at(-1)
    const isToolFollowup = lastMsg?.role === 'tool'
    // An image sent as a user message while client tools are still pending is
    // the client's answer to those tool calls, not a new turn. The channel owns
    // that decision because it knows the participant's pending turn.
    const imageUserFollowup = isToolFollowup
      ? null
      : channel.imageUserFollowup(auth.participantId, convId, req.messages)

    let turn: OpenAITurn
    try {
      if (isToolFollowup || imageUserFollowup) {
        const toolFollowup = isToolFollowup
          ? {
              results: toolResults(trailingToolMessages(req.messages)),
              attachments: extractToolMessageImages(req.messages),
            }
          : null
        const followup = toolFollowup ?? imageUserFollowup
        if (!followup) throw new Error(tr('api.openai.tool_followup_unexpected'))
        const followupOptions: ToolFollowupOptions = {
          participantId: auth.participantId,
          conversationId: convId,
          results: followup.results,
          stream: req.stream,
          attachments: followup.attachments,
        }
        turn = await channel.startToolFollowup(followupOptions)
      } else {
        const userText = extractTurnUserText(req.messages)
        const attachments = extractTurnUserImages(req.messages)
        if (!userText && attachments.length === 0) {
          return c.json(openaiError(tr('api.openai.user_message_required')), 400)
        }
        turn = await channel.startUserTurn({
          participantId: auth.participantId,
          conversationId: convId,
          userText,
          systemText: firstSystemText(req.messages),
          catalog: catalogFromOpenAITools(req.tools),
          attachments,
          stream: req.stream,
        })
      }
    } catch (err) {
      if (err instanceof BusyError) {
        const msg =
          err.reason === 'tools' ? tr('api.openai.busy_tools') : tr('api.openai.busy_turn')
        return c.json(openaiError(msg, 'conflict'), 409)
      }
      return c.json(openaiError(err instanceof Error ? err.message : String(err)), 400)
    }

    const untrack = trackUsageForTurn(turn)
    kickLoopIfNotRunning(c.req.raw.signal)

    if (!req.stream) {
      try {
        const completion = await channel.awaitTurn(turn, c.req.raw.signal)
        return c.json(completionBody(model, completion))
      } finally {
        untrack()
      }
    }

    const completionId = `chatcmpl-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)

    // Disable proxy buffering (nginx `X-Accel-Buffering`) so chunks reach the client as written.
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      let roleSent = false
      try {
        for await (const evt of turn.iterEvents(c.req.raw.signal)) {
          if (evt.kind === 'delta') {
            const delta: Record<string, unknown> = {}
            if (!roleSent) {
              delta['role'] = 'assistant'
              roleSent = true
            }
            if (evt.content) delta['content'] = evt.content
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta, finish_reason: null }],
              }),
            })
          } else if (evt.kind === 'tool_calls') {
            const delta: Record<string, unknown> = {}
            if (!roleSent) {
              delta['role'] = 'assistant'
              roleSent = true
            }
            delta['tool_calls'] = (evt.toolCalls ?? []).map((call, index) => ({
              index,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            }))
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta, finish_reason: null }],
              }),
            })
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              }),
            })
          } else if (evt.kind === 'timeout') {
            const delta: Record<string, unknown> = {
              ...(roleSent ? {} : { role: 'assistant' }),
              content: tr('api.openai.timeout'),
            }
            roleSent = true
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta, finish_reason: null }],
              }),
            })
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              }),
            })
          } else if (evt.kind === 'stop') {
            await stream.writeSSE({
              data: JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              }),
            })
          }
        }
        await stream.writeSSE({ data: '[DONE]' })
      } finally {
        untrack()
        const comp = await Promise.race([turn.completion, Promise.resolve(undefined)])
        channel.settleTurn(turn, comp)
      }
    })
  })

  return app
}
