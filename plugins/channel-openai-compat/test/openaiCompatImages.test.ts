import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboundChannelMessage } from '@coworker/channels'
import { trOpenAiCompat as tr } from '../src/index.js'
import { createOpenAICompatRouter } from '../src/openaiCompat.js'
import { createHarness } from '../../../packages/server/test/helpers/runtimeHarness.js'

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PARTICIPANT = 'openai:api'

describe('OpenAI-compatible tool follow-ups carry images', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
    vi.restoreAllMocks()
  })

  async function boot() {
    const harness = await createHarness({ openaiTimeoutMs: 150 })
    cleanups.push(() => harness.close())
    const inbound: InboundChannelMessage[] = []
    harness.openaiChannel.setInboundHandler((message) => {
      inbound.push(message)
    })
    const app = new Hono().route(
      '/v1',
      createOpenAICompatRouter({
        runtime: harness.runtime,
        tokens: harness.tokens,
        openaiChannel: harness.openaiChannel,
      }),
    )
    const chat = (body: Record<string, unknown>) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer comm-tok' },
        body: JSON.stringify({ model: 'coworker', ...body }),
      })

    /** Leave `names` client tool calls pending for `conversationId`. */
    const openPendingTools = async (
      conversationId: string,
      names: string[],
      userText = 'load the screenshot',
    ) => {
      const channel = harness.openaiChannel
      const catalog = new Map(names.map((name) => [name, { name } as Record<string, unknown>]))
      const userTurn = await channel.startUserTurn({
        participantId: PARTICIPANT,
        conversationId,
        userText,
        catalog,
        stream: false,
      })
      const calls = names.map((name) => ({
        name,
        call: userTurn.registerClientCall(name, { path: `${name}.png` }),
      }))
      userTurn.flushToolCalls()
      channel.settleTurn(userTurn, await userTurn.completion)
      return calls.map(({ name, call }) => ({ id: call.id, name }))
    }

    return { ...harness, app, chat, inbound, openPendingTools }
  }

  it('passes data-URL images from tool result parts to startToolFollowup as attachments', async () => {
    const { chat, openaiChannel, openPendingTools } = await boot()
    const followup = vi.spyOn(openaiChannel, 'startToolFollowup')
    const [call] = await openPendingTools('win-parts', ['read_image'])

    const res = await chat({
      conversation_id: 'win-parts',
      messages: [
        { role: 'user', content: 'look at the screenshot' },
        {
          role: 'tool',
          tool_call_id: call!.id,
          content: [
            { type: 'text', text: 'shot.png' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
          ],
        },
      ],
    })
    expect(res.status).toBe(200)

    const options = followup.mock.calls[0]![0] as unknown as {
      results: Record<string, string>
      attachments?: Array<{ media_type: string; data: string; filename: string }>
    }
    expect(options.results).toEqual({ [call!.id]: 'shot.png' })
    expect(options.attachments).toHaveLength(1)
    expect(options.attachments![0]).toMatchObject({
      media_type: 'image/png',
      data: PNG_B64,
      filename: 'image-1.png',
    })
    // Publishing those attachments to the agent is owned by `OpenAIChannel.startToolFollowup`.
  })

  it('accepts a bare data-URL string as a tool result and a base64 image block', async () => {
    const { chat, openaiChannel, openPendingTools } = await boot()
    const followup = vi.spyOn(openaiChannel, 'startToolFollowup')
    const [first, second] = await openPendingTools('win-string', ['read_image', 'read_other'])

    const res = await chat({
      conversation_id: 'win-string',
      messages: [
        { role: 'user', content: 'look' },
        {
          role: 'tool',
          tool_call_id: first!.id,
          content: `data:image/jpeg;base64,${PNG_B64}`,
        },
        {
          role: 'tool',
          tool_call_id: second!.id,
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/webp', data: PNG_B64 },
            },
          ],
        },
      ],
    })
    expect(res.status).toBe(200)
    const options = followup.mock.calls[0]![0] as unknown as {
      results: Record<string, string>
      attachments?: Array<{ media_type: string; filename: string }>
    }
    expect(options.results).toEqual({ [first!.id]: '', [second!.id]: '' })
    expect(options.attachments?.map((a) => [a.media_type, a.filename])).toEqual([
      ['image/jpeg', 'image-1.jpg'],
      ['image/webp', 'image-2.webp'],
    ])
  })

  it('treats an image-only user message as the answer to pending client tool calls', async () => {
    const { chat, openaiChannel, openPendingTools } = await boot()
    const userTurn = vi.spyOn(openaiChannel, 'startUserTurn')
    const followup = vi.spyOn(openaiChannel, 'startToolFollowup')
    const [call] = await openPendingTools('win-image-user', ['read_image'])
    userTurn.mockClear()

    const res = await chat({
      conversation_id: 'win-image-user',
      messages: [
        { role: 'user', content: 'load the screenshot' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: call!.id, type: 'function', function: { name: 'read_image', arguments: '{}' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'here it is' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
          ],
        },
      ],
    })
    expect(res.status).toBe(200)

    // Not a new turn: the pending call is answered with the user's latest text plus the image.
    expect(userTurn).not.toHaveBeenCalled()
    expect(followup).toHaveBeenCalledTimes(1)
    const options = followup.mock.calls[0]![0] as unknown as {
      results: Record<string, string>
      attachments?: unknown[]
    }
    expect(options.results).toEqual({ [call!.id]: 'here it is' })
    expect(options.attachments).toHaveLength(1)
    expect(openaiChannel.sessions.pendingToolTurn(PARTICIPANT, 'win-image-user')).toBeNull()
  })

  it('keeps a user image as a normal new turn when nothing is pending or the ids do not match', async () => {
    const { chat, openaiChannel, openPendingTools } = await boot()
    const userTurn = vi.spyOn(openaiChannel, 'startUserTurn')
    const followup = vi.spyOn(openaiChannel, 'startToolFollowup')
    const imageOnly = [
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
    ]

    const fresh = await chat({ messages: [{ role: 'user', content: imageOnly }] })
    expect(fresh.status).toBe(200)
    expect(userTurn).toHaveBeenCalledTimes(1)
    expect(followup).not.toHaveBeenCalled()

    // A pending call whose id is absent from the history is not being answered,
    // so the request is a new turn and is refused with 409 while tools wait.
    await openPendingTools('win-unrelated', ['read_image'])
    userTurn.mockClear()
    const unrelated = await chat({
      conversation_id: 'win-unrelated',
      messages: [
        { role: 'user', content: 'load it' },
        { role: 'user', content: imageOnly },
      ],
    })
    expect(unrelated.status).toBe(409)
    expect(followup).not.toHaveBeenCalled()
  })

  it('rejects tool results with remote or malformed image data with 400', async () => {
    const { chat, openPendingTools } = await boot()
    const [call] = await openPendingTools('win-bad-image', ['read_image'])
    const required = tr('api.openai.image_data_url_required')

    // Only data URLs of the four supported image types are accepted, as in Python.
    const unsupported = await chat({
      conversation_id: 'win-bad-image',
      messages: [
        {
          role: 'tool',
          tool_call_id: call!.id,
          content: [{ type: 'image_url', image_url: { url: 'data:image/bmp;base64,QUJD' } }],
        },
      ],
    })
    expect(unsupported.status).toBe(400)
    expect(((await unsupported.json()) as { error: { message: string } }).error.message).toBe(
      required,
    )

    const remote = await chat({
      conversation_id: 'win-bad-image',
      messages: [
        {
          role: 'tool',
          tool_call_id: call!.id,
          content: [{ type: 'image_url', image_url: { url: 'https://example.test/shot.png' } }],
        },
      ],
    })
    expect(remote.status).toBe(400)
    expect(((await remote.json()) as { error: { message: string } }).error.message).toBe(required)

    const malformed = await chat({
      conversation_id: 'win-bad-image',
      messages: [
        {
          role: 'tool',
          tool_call_id: call!.id,
          content: `data:image/png;base64,${'*'.repeat(8)}`,
        },
      ],
    })
    expect(malformed.status).toBe(400)
    expect(((await malformed.json()) as { error: { message: string } }).error.message).toBe(
      tr('api.openai.image_invalid_data'),
    )
  })

  it('sends X-Accel-Buffering: no on the streaming response', async () => {
    const { chat } = await boot()
    const res = await chat({
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(await res.text()).toContain('data: [DONE]')
  })
})
