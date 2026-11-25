import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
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

function extractLastUserText(messages: Array<{ role: string; content?: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((b) =>
          b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '',
        )
        .filter(Boolean)
        .join('\n')
    }
  }
  return ''
}

export function createOpenAICompatRouter(options: {
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
}): Hono {
  const { runtime, tokens } = options
  const app = new Hono()

  function authorize(authHeader: string | undefined): { ok: true; participantId: string } | { ok: false; status: 401 | 503; body: ReturnType<typeof openaiError> } {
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

  app.get('/models', (c) => {
    const auth = authorize(c.req.header('authorization'))
    if (!auth.ok) return c.json(auth.body, auth.status)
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
    const userText = extractLastUserText(req.messages)
    const convId =
      req.conversation_id ?? c.req.header('x-coworker-conversation-id') ?? null

    runtime.enqueue({
      sender_id: auth.participantId,
      content: userText,
      conversation_id: convId,
      source: 'rest',
    })

    const content = (await runtime.stepOnce(c.req.raw.signal)) ?? ''
    const completionId = `chatcmpl-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)

    if (!req.stream) {
      return c.json({
        id: completionId,
        object: 'chat.completion',
        created,
        model: req.model || MODEL_ID,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
    }

    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        data: JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: req.model || MODEL_ID,
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        }),
      })
      await stream.writeSSE({
        data: JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: req.model || MODEL_ID,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }),
      })
      await stream.writeSSE({ data: '[DONE]' })
    })
  })

  return app
}
