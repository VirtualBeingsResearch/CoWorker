import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import {
  BusyError,
  catalogFromOpenAITools,
  extractTextFromContent,
  extractTurnUserImages,
  extractTurnUserText,
  fingerprintOpenAIConversation,
  OpenAIChannel,
  type OpenAICompletion,
  type OpenAITurn,
} from '@coworker/channels'
import { OpenAIChatCompletionRequestSchema } from '@coworker/contracts'
import type { AgentRuntime, CommunicationTokenRegistry } from '@coworker/core'
import { tr } from '@coworker/i18n'

const MODEL_ID = 'coworker'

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

function trailingToolMessages(
  messages: Array<{ role: string; content?: unknown; tool_call_id?: string | null }>,
): Array<{ role: string; content?: unknown; tool_call_id?: string | null }> {
  const out: Array<{ role: string; content?: unknown; tool_call_id?: string | null }> = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'tool') break
    out.push(m)
  }
  return out.reverse()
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
        body: openaiError(tr('api.auth.communication_token_unconfigured'), 'unconfigured'),
      }
    }
    return {
      ok: false,
      status: 401,
      body: openaiError(tr('api.auth.communication_token_invalid'), 'invalid_api_key'),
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
      fingerprintOpenAIConversation(req.messages)

    const lastMsg = req.messages.at(-1)
    const isToolFollowup = lastMsg?.role === 'tool'

    let turn: OpenAITurn
    try {
      if (isToolFollowup) {
        const results: Record<string, string> = {}
        for (const item of trailingToolMessages(req.messages)) {
          const callId = (item.tool_call_id ?? '').trim()
          if (callId) {
            results[callId] = extractTextFromContent(item.content)
          }
        }
        if (Object.keys(results).length === 0) {
          return c.json(openaiError(tr('api.openai.tool_results_missing')), 400)
        }
        turn = await channel.startToolFollowup({
          participantId: auth.participantId,
          conversationId: convId,
          results,
          stream: req.stream,
        })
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
