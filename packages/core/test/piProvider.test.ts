import { describe, expect, it } from 'vitest'
import {
  Brain,
  configureLogging,
  createLLMProvider,
  fetchProviderRemoteModelsDetailed,
  listSupportedProviderTypes,
  PiAIProvider,
  resetLogging,
} from '../src/index.js'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function makeSseResponse(events: Array<{ event?: string; data: unknown }>): Response {
  const chunks = events.map((ev) => {
    const payload = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data)
    return (ev.event ? `event: ${ev.event}\n` : '') + `data: ${payload}\n\n`
  })
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('PiAIProvider (@earendil-works/pi-ai integration)', () => {
  it('detects vision capabilities from pi-ai catalog, respects overrides, and lists models', () => {
    const provider = createLLMProvider({
      name: 'opencode-go',
      type: 'opencode-go',
      apiKey: 'sk-oc-test',
      defaultModel: 'deepseek-v4.1-flash',
      modelCapabilities: [{ model: 'deepseek-v4-pro', vision: true }],
    })
    expect(provider).toBeInstanceOf(PiAIProvider)
    expect(provider.canUseVision?.('deepseek-v4.1-flash')).toBe(true)
    expect(provider.canUseVision?.('deepseek-v4-pro')).toBe(true) // overridden

    const cleanProvider = createLLMProvider({
      name: 'opencode-go-clean',
      type: 'opencode-go',
      apiKey: 'sk-oc-test',
      defaultModel: 'deepseek-v4.1-flash',
    })
    expect(cleanProvider.canUseVision?.('deepseek-v4.1-flash')).toBe(true)
    expect(cleanProvider.canUseVision?.('deepseek-v4-pro')).toBe(false)

    const models = cleanProvider.listModels?.() ?? []
    expect(models).toContain('deepseek-v4.1-flash')
    expect(models).toContain('deepseek-v4-pro')
    expect(models).toContain('gpt-6-luna')

    const qwen = createLLMProvider({
      name: 'qwen',
      type: 'qwen',
      apiKey: 'sk-qwen',
      defaultModel: 'qwen3.8-max',
    })
    expect(qwen.canUseVision?.('qwen3.8-max')).toBe(true)
    expect(qwen.canUseVideo?.('qwen3.8-max')).toBe(true)
    expect(qwen.canUseVision?.('qwen3.7-max')).toBe(false)
  })

  it('routes OpenCode Go chat completions via pi-ai, splits toolResult images, preserves usage totals, and degrades images on non-vision models', async () => {
    const calls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
    }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const hdrs: Record<string, string> = {}
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v
        })
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push({ url, headers: hdrs, body })
      return makeSseResponse([
        {
          data: {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: String(body['model'] ?? 'deepseek-v4.1-flash'),
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: 'checking image ' },
                finish_reason: null,
              },
            ],
          },
        },
        {
          data: {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: String(body['model'] ?? 'deepseek-v4.1-flash'),
            choices: [
              {
                index: 0,
                delta: { content: 'looks good' },
                finish_reason: null,
              },
            ],
          },
        },
        {
          data: {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: String(body['model'] ?? 'deepseek-v4.1-flash'),
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_tokens_details: { cached_tokens: 40 },
              completion_tokens_details: { reasoning_tokens: 5 },
            },
          },
        },
        { data: '[DONE]' },
      ])
    }

    const provider = createLLMProvider({
      name: 'opencode-go',
      type: 'opencode-go',
      apiKey: 'sk-oc-test',
      defaultModel: 'deepseek-v4.1-flash',
      fetchImpl,
    })

    // 1) Vision model receives image_url from both user message & toolResult (via pi-ai splitting)
    const visionRes = await provider.complete({
      systemPrompt: 'SYS',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'check this' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 },
              _filename: 'a.png',
              _saved_path: '/tmp/a.png',
            },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'tc1',
              type: 'function',
              function: { name: 'view_image', arguments: '{"image_path":"shot.png"}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'tc1',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 },
              _filename: 'shot.png',
            },
            { type: 'text', text: 'loaded shot.png' },
          ],
        },
      ],
      tools: [
        { name: 'view_image', description: 'view', parameters: { type: 'object', properties: {} } },
      ],
      model: 'deepseek-v4.1-flash',
      thinkingEffort: 'high',
    })

    expect(calls[0]!.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions')
    expect(calls[0]!.headers['x-opencode-session']).toMatch(/^coworker:/)
    expect(calls[0]!.body['thinking']).toEqual({ type: 'enabled' })
    const sentMessages = calls[0]!.body['messages'] as Array<Record<string, unknown>>
    const serialized = JSON.stringify(sentMessages)
    expect(serialized).toContain('image_url')
    expect(visionRes.content).toBe('looks good')
    expect(visionRes.reasoningContent).toBe('checking image ')
    expect(visionRes.usage).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 40,
      reasoning_tokens: 5,
    })

    // 2) Non-vision model degrades image block to CoWorker localized fallback text with saved_path
    await provider.complete({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 },
              _filename: 'chart.png',
              _saved_path: 'C:/data/attachments/chart.png',
            },
          ],
        },
      ],
      model: 'deepseek-v4-pro',
    })
    const nonVisionBody = JSON.stringify(calls[1]!.body['messages'])
    expect(nonVisionBody).not.toContain('image_url')
    expect(nonVisionBody).toContain('chart.png')
    expect(nonVisionBody).toContain('C:/data/attachments/chart.png')
  })

  it('routes OpenAI Responses models, Anthropic Messages models, and propagates HTTP errors for Brain fallback', async () => {
    const urls: string[] = []
    let failResponses = false
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      urls.push(pathname)
      if (pathname.endsWith('/responses')) {
        if (failResponses) {
          return new Response(JSON.stringify({ error: { message: 'upstream unavailable' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return makeSseResponse([
          {
            event: 'response.created',
            data: { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
          },
          {
            event: 'response.output_item.added',
            data: {
              type: 'response.output_item.added',
              output_index: 0,
              item: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                status: 'in_progress',
                content: [],
              },
            },
          },
          {
            event: 'response.output_text.delta',
            data: {
              type: 'response.output_text.delta',
              output_index: 0,
              content_index: 0,
              delta: 'from responses api',
            },
          },
          {
            event: 'response.output_item.done',
            data: {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'from responses api', annotations: [] }],
              },
            },
          },
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: {
                id: 'resp_1',
                model: 'gpt-6-luna',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    id: 'msg_1',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'from responses api', annotations: [] }],
                  },
                ],
                usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
              },
            },
          },
        ])
      }
      if (pathname.endsWith('/messages')) {
        return makeSseResponse([
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'msg_ant_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 9, output_tokens: 0, cache_read_input_tokens: 3 },
              },
            },
          },
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'from anthropic' },
            },
          },
          {
            event: 'content_block_stop',
            data: { type: 'content_block_stop', index: 0 },
          },
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 6 },
            },
          },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ])
      }
      return new Response('not found', { status: 404 })
    }

    const opencode = createLLMProvider({
      name: 'opencode-go',
      type: 'opencode-go',
      apiKey: 'sk-oc-test',
      defaultModel: 'gpt-6-luna',
      fetchImpl,
    })
    const anthropic = createLLMProvider({
      name: 'anthropic',
      type: 'anthropic',
      apiKey: 'sk-ant-test',
      defaultModel: 'claude-sonnet-4-6',
      fetchImpl,
    })

    const brain = new Brain('opencode-go', 'gpt-6-luna')
    brain.registerProvider(opencode)
    brain.registerProvider(anthropic)
    brain.updateModelConfig({ fallbacks: ['anthropic/claude-sonnet-4-6'] })

    const r1 = await brain.think(
      [{ role: 'user', content: 'hi' }],
      '',
      undefined,
      undefined,
      'main',
    )
    expect(r1.content).toBe('from responses api')
    expect(urls[0]).toBe('/inference/go/openai/v1/responses')

    failResponses = true
    const r2 = await brain.think(
      [{ role: 'user', content: 'fallback please' }],
      '',
      undefined,
      undefined,
      'main',
    )
    expect(r2.provider).toBe('anthropic')
    expect(r2.content).toBe('from anthropic')
    expect(r2.usage.input_tokens).toBe(12)
    expect(urls.at(-1)).toBe('/v1/messages')
  })

  it('lists pi-ai providers as featured, builtin, and generic protocol types', () => {
    const types = listSupportedProviderTypes({ includeModels: true })
    const byType = new Map(types.map((t) => [t.type, t]))
    expect(types.filter((t) => t.category === 'featured').length).toBeGreaterThanOrEqual(8)
    expect(types.filter((t) => t.category === 'builtin').length).toBeGreaterThan(10)
    expect(types.filter((t) => t.category === 'generic').map((t) => t.type)).toEqual([
      'openai_compatible',
      'anthropic_compatible',
      'openai_responses_compatible',
    ])
    const oc = byType.get('opencode-go')!
    expect(oc.category).toBe('featured')
    expect(oc.apis).toEqual(expect.arrayContaining(['openai-completions', 'openai-responses']))
    expect(oc.default_model).toBe('deepseek-v4.1-flash')
    expect(oc.default_base_url).toBe('https://opencode.ai/zen/go/v1')
    expect(oc.models).toContain('gpt-6-luna')
    expect(byType.get('google')?.apis).toContain('google-generative-ai')
    expect(byType.get('qwen')?.label).toBe('通义千问')
    expect(new Set(types.map((t) => t.type)).size).toBe(types.length)
    const light = listSupportedProviderTypes({ includeModels: false })
    expect(light.every((t) => t.models.length === 0)).toBe(true)
    expect(light.find((t) => t.type === 'opencode-go')?.model_count).toBe(oc.model_count)
  })

  it('routes anthropic_compatible and openai_responses_compatible custom endpoints', async () => {
    const urls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsed = new URL(url)
      urls.push(`${parsed.origin}${parsed.pathname}`)
      if (parsed.pathname.endsWith('/messages')) {
        return makeSseResponse([
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'm1',
                type: 'message',
                role: 'assistant',
                model: 'my-claude',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 0 },
              },
            },
          },
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'anthropic-ok' },
            },
          },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 },
            },
          },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ])
      }
      return makeSseResponse([
        {
          event: 'response.created',
          data: { type: 'response.created', response: { id: 'r1', status: 'in_progress' } },
        },
        {
          event: 'response.output_item.added',
          data: {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'i1',
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
        },
        {
          event: 'response.output_text.delta',
          data: {
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: 'responses-ok',
          },
        },
        {
          event: 'response.output_item.done',
          data: {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'i1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'responses-ok', annotations: [] }],
            },
          },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'r1',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'i1',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'responses-ok', annotations: [] }],
                },
              ],
              usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
            },
          },
        },
      ])
    }

    const anth = createLLMProvider({
      name: 'relay-a',
      type: 'anthropic_compatible',
      apiKey: 'k',
      baseUrl: 'https://relay.example.test/anthropic',
      defaultModel: 'my-claude',
      fetchImpl,
    })
    const resp = createLLMProvider({
      name: 'relay-r',
      type: 'openai_responses_compatible',
      apiKey: 'k',
      baseUrl: 'https://relay.example.test/openai/v1',
      defaultModel: 'my-gpt',
      fetchImpl,
    })
    expect(anth.canUseVision?.('my-claude')).toBe(true)
    expect(resp.canUseVision?.('my-gpt')).toBe(false)
    expect((await anth.complete({ messages: [{ role: 'user', content: 'hi' }] })).content).toBe(
      'anthropic-ok',
    )
    expect((await resp.complete({ messages: [{ role: 'user', content: 'hi' }] })).content).toBe(
      'responses-ok',
    )
    expect(urls).toEqual([
      'https://relay.example.test/anthropic/v1/messages',
      'https://relay.example.test/openai/v1/responses',
    ])
  })

  it('discovers remote models per vendor protocol and merges detected modalities', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      seen.push({ url, headers })
      if (url.includes('generativelanguage')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'models/gemini-x' }, { name: 'models/gemini-y' }] }),
          {
            status: 200,
          },
        )
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'vendor/vis', architecture: { input_modalities: ['text', 'image'] } },
            { id: 'vendor/txt', architecture: { input_modalities: ['text'] } },
            { id: 'vendor/plain' },
          ],
        }),
        { status: 200 },
      )
    }

    const google = await fetchProviderRemoteModelsDetailed({
      providerType: 'google',
      apiKey: 'g-key',
      fetchImpl,
    })
    expect(google.models).toEqual(['gemini-x', 'gemini-y'])
    expect(seen[0]!.headers['x-goog-api-key']).toBe('g-key')

    const router = await fetchProviderRemoteModelsDetailed({
      providerType: 'openai_compatible',
      apiKey: 'k',
      baseUrl: 'https://router.example.test/v1',
      fetchImpl,
    })
    expect(router.models).toEqual(['vendor/plain', 'vendor/txt', 'vendor/vis'])
    expect(router.capabilities).toEqual([
      { model: 'vendor/vis', tools: true, vision: true, video: false },
      { model: 'vendor/txt', tools: true, vision: false, video: false },
    ])

    const provider = createLLMProvider({
      name: 'router',
      type: 'openai_compatible',
      apiKey: 'k',
      baseUrl: 'https://router.example.test/v1',
      defaultModel: 'vendor/txt',
    })
    expect(provider.canUseVision?.('vendor/vis')).toBe(false)
    provider.mergeRemoteModelCapabilities?.(router.capabilities)
    expect(provider.canUseVision?.('vendor/vis')).toBe(true)
    expect(provider.canUseVision?.('vendor/txt')).toBe(false)
    // Admin-declared capability still wins over discovery
    provider.declareModelCapabilities?.('vendor/vis', { vision: false })
    expect(provider.canUseVision?.('vendor/vis')).toBe(false)
  })

  it('warns about tool-call arguments that are not valid JSON and still hands the parse error to the model', async () => {
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null) => ({
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, delta, finish_reason }],
      })
      const provider = createLLMProvider({
        name: 'opencode-go',
        type: 'opencode-go',
        apiKey: 'sk-oc-test',
        defaultModel: 'deepseek-v4.1-flash',
        fetchImpl: async () =>
          makeSseResponse([
            {
              data: chunk(
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'send_message', arguments: '{broken json' },
                    },
                  ],
                },
                null,
              ),
            },
            { data: chunk({}, 'tool_calls') },
            { data: '[DONE]' },
          ]),
      })

      const response = await provider.complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          {
            name: 'send_message',
            description: 'send',
            parameters: { type: 'object', properties: {} },
          },
        ],
      })

      expect(response.toolCalls).toEqual([
        {
          id: 'call_1',
          name: 'send_message',
          arguments: {
            __parse_error__: expect.stringContaining('Received arguments:\n{broken json'),
          },
        },
      ])
      // One warning naming the tool, with the text the model sent as its cause.
      expect(lines).toEqual([
        expect.stringMatching(
          /^\d\d:\d\d:\d\d \| WARNING\s+\| \[core\.piProvider\] Failed to parse tool call arguments for 'send_message': .+\\n\\nReceived arguments:\\n\{broken json$/,
        ),
      ])
    } finally {
      resetLogging()
    }
  })
})
