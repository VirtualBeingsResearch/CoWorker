import { afterEach, describe, expect, it } from 'vitest'
import { DshLlmBridgeServer, type LlmAdapter } from '../src/host/local/llmBridge.js'
import type { DshAttachments, DshContentBlock, DshStreamChunk } from '../src/host/dsh/types.js'

type StreamOptions = Parameters<LlmAdapter['stream']>[0]

class MockAdapter implements LlmAdapter {
  readonly calls: StreamOptions[] = []
  mode: 'text' | 'stream' | 'tools' | 'image' = 'text'
  private captured: unknown[] = []

  listProviders(): Array<{ id: string; name: string }> {
    return [
      { id: 'mock', name: 'Mock Provider' },
      { id: 'broken', name: 'Broken Provider' },
    ]
  }

  async listModels(
    provider: string,
  ): Promise<Array<{ provider: string; id: string; name: string }>> {
    if (provider === 'broken') throw new Error('provider is unavailable')
    return [{ provider, id: 'chat-1', name: 'Chat One' }]
  }

  async defaultModel(): Promise<{ provider: string; model: string }> {
    return { provider: 'mock', model: 'chat-1' }
  }

  get attachments(): DshAttachments {
    return {
      admitPromptContent: async (
        content: readonly unknown[],
      ): Promise<readonly (DshContentBlock | { type: 'image'; attachment: unknown })[]> => {
        this.captured = [...content]
        return content.map((part) => {
          const item = part as Record<string, unknown>
          if (item['type'] === 'image') {
            return { type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } }
          }
          return part as DshContentBlock
        })
      },
    }
  }

  async *stream(options: StreamOptions): AsyncIterable<DshStreamChunk> {
    this.calls.push(options)
    if (this.mode === 'stream') {
      yield { type: 'text-delta', index: 0, text: 'Hello' }
      yield { type: 'text-delta', index: 0, text: ' stream' }
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (this.mode === 'tools') {
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'call_1',
        name: 'lookup',
        argumentsDelta: '{"q":',
      }
      yield { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '"cats"}' }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: 'Plain answer' }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  capturedImages(): unknown[] {
    return this.captured
  }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function startBridge(adapter: MockAdapter): Promise<{
  bridge: DshLlmBridgeServer
  base: string
  token: string
}> {
  const bridge = new DshLlmBridgeServer({ llm: adapter })
  await bridge.start()
  cleanups.push(() => bridge.close())
  expect(bridge.info.url).toContain('127.0.0.1')
  return { bridge, base: bridge.info.url, token: bridge.info.token }
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

describe('DSH LLM bridge', () => {
  it('binds loopback, rejects missing or wrong tokens, and lists models', async () => {
    const adapter = new MockAdapter()
    const { base, token } = await startBridge(adapter)
    expect(() => new URL(base)).not.toThrow()
    expect(new URL(base).hostname).toBe('127.0.0.1')

    expect((await fetch(`${base}/models`)).status).toBe(401)
    expect((await fetch(`${base}/models`, { headers: auth('wrong-token') })).status).toBe(401)

    const models = await fetch(`${base}/models`, { headers: auth(token) })
    expect(models.status).toBe(200)
    const payload = (await models.json()) as Record<string, unknown>
    const ids = (payload['data'] as Array<Record<string, unknown>>).map((item) => item['id'])
    expect(ids).toContain('dsh-default')
    expect(ids).toContain('mock/chat-1')
    expect(ids).toContain('mock/chat-1')
  })

  it('maps a non-stream completion and tool-calls into OpenAI responses', async () => {
    const adapter = new MockAdapter()
    adapter.mode = 'text'
    const { base, token } = await startBridge(adapter)
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Hi' },
        ],
      }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as Record<string, unknown>
    const choices = payload['choices'] as Array<Record<string, unknown>>
    expect((choices[0]?.['message'] as Record<string, unknown>)['content']).toBe('Plain answer')
    expect(choices[0]?.['finish_reason']).toBe('stop')
    expect(adapter.calls[0]?.system).toBe('Be concise.')
    expect(adapter.calls[0]?.provider).toBe('mock')
    expect(adapter.calls[0]?.model).toBe('chat-1')

    adapter.mode = 'tools'
    const tools = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'mock/chat-1',
        messages: [{ role: 'user', content: 'Find cats' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup',
              description: 'Look up a thing',
              parameters: { type: 'object', properties: { q: { type: 'string' } } },
            },
          },
        ],
      }),
    })
    expect(tools.status).toBe(200)
    const toolPayload = (await tools.json()) as Record<string, unknown>
    const toolChoices = toolPayload['choices'] as Array<Record<string, unknown>>
    const toolMessage = toolChoices[0]?.['message'] as Record<string, unknown>
    expect(toolChoices[0]?.['finish_reason']).toBe('tool_calls')
    const calls = toolMessage['tool_calls'] as Array<Record<string, unknown>>
    expect(calls[0]?.['id']).toBe('call_1')
    expect((calls[0]?.['function'] as Record<string, unknown>)['name']).toBe('lookup')
    expect((calls[0]?.['function'] as Record<string, unknown>)['arguments']).toBe('{"q":"cats"}')
  })

  it('streams SSE text, usage, tool_calls, and [DONE]', async () => {
    const adapter = new MockAdapter()
    adapter.mode = 'stream'
    const { base, token } = await startBridge(adapter)
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const body = await response.text()
    expect(body).toContain('"content":"Hello"')
    expect(body).toContain('"content":" stream"')
    expect(body).toContain('"prompt_tokens":4')
    expect(body).toContain('data: [DONE]')

    adapter.mode = 'tools'
    const tools = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        stream: true,
        messages: [{ role: 'user', content: 'Find cats' }],
      }),
    })
    const toolBody = await tools.text()
    expect(toolBody).toContain('"tool_calls"')
    expect(toolBody).toContain('"finish_reason":"tool_calls"')
  })

  it('converts multipart text and image content through the attachment service', async () => {
    const adapter = new MockAdapter()
    adapter.mode = 'image'
    const { base, token } = await startBridge(adapter)
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this' },
              {
                type: 'image_url',
                image_url: {
                  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQn6WQAAAABJRU5ErkJggg==',
                },
              },
            ],
          },
        ],
      }),
    })
    expect(response.status).toBe(200)
    const sent = adapter.calls[0]?.messages as Array<Record<string, unknown>>
    const content = sent[0]?.['content'] as Array<Record<string, unknown>>
    expect(content.some((block) => block['type'] === 'text')).toBe(true)
    expect(content.some((block) => block['type'] === 'image')).toBe(true)
    expect(
      adapter
        .capturedImages()
        .some((part) => (part as Record<string, unknown>)['type'] === 'image'),
    ).toBe(true)
  })

  it('rejects malformed requests with an OpenAI error envelope', async () => {
    const adapter = new MockAdapter()
    const { base, token } = await startBridge(adapter)
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({ model: 'dsh-default', messages: [] }),
    })
    expect(response.status).toBe(400)
    const payload = (await response.json()) as Record<string, unknown>
    expect((payload['error'] as Record<string, unknown>)['message']).toContain('messages')
  })

  it('always forwards a stable sessionId for DSH llm/stream plugins and provider routing', async () => {
    const adapter = new MockAdapter()
    const bridge = new DshLlmBridgeServer({
      llm: adapter,
      sessionId: 'coworker-local:local-1',
    })
    await bridge.start()
    cleanups.push(() => bridge.close())
    const base = bridge.info.url
    const token = bridge.info.token

    // Default bridge sessionId when caller sends no session header or cache key.
    await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        messages: [{ role: 'user', content: 'Turn 1' }],
      }),
    })
    expect(adapter.calls[0]?.sessionId).toBe('coworker-local:local-1')

    // Body prompt_cache_key overrides default when present.
    await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        model: 'dsh-default',
        prompt_cache_key: 'coworker:openai:abc123',
        messages: [{ role: 'user', content: 'Turn 2' }],
      }),
    })
    expect(adapter.calls[1]?.sessionId).toBe('coworker:openai:abc123')

    // Explicit header takes highest precedence (e.g. x-opencode-session).
    await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { ...auth(token), 'x-opencode-session': 'sess-explicit-99' },
      body: JSON.stringify({
        model: 'dsh-default',
        prompt_cache_key: 'coworker:openai:abc123',
        messages: [{ role: 'user', content: 'Turn 3' }],
      }),
    })
    expect(adapter.calls[2]?.sessionId).toBe('sess-explicit-99')
  })
})
