import { describe, expect, it } from 'vitest'
import {
  applyThinkingPolicy,
  createLLMProvider,
  fetchProviderRemoteModelsDetailed,
  parseThinkingRequest,
  stablePromptCacheKey,
  type LLMCompleteRequest,
  type ThinkingCatalogFact,
} from '../src/index.js'

function chatSse(model: string): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const events: Array<{ data: unknown }> = [
    { data: chunk({ role: 'assistant', content: 'ok' }) },
    { data: chunk({}, 'stop') },
    { data: '[DONE]' },
  ]
  const text = events
    .map(
      (event) =>
        `data: ${typeof event.data === 'string' ? event.data : JSON.stringify(event.data)}\n\n`,
    )
    .join('')
  return new Response(new TextEncoder().encode(text), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** A provider whose chat-completions requests are captured instead of sent. */
function captureRequests(spec: {
  name: string
  type: string
  defaultModel: string
  baseUrl?: string
}) {
  const bodies: Array<Record<string, unknown>> = []
  const urls: string[] = []
  const provider = createLLMProvider({
    ...spec,
    apiKey: 'k',
    fetchImpl: async (input, init) => {
      urls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      )
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      return chatSse(String(body['model'] ?? spec.defaultModel))
    },
  })
  const call = (request: Partial<LLMCompleteRequest> = {}) =>
    provider.complete({
      messages: [{ role: 'user', content: 'hi' }],
      ...request,
    })
  return { provider, bodies, urls, call }
}

const THINKING_KEYS = [
  'thinking',
  'reasoning_effort',
  'enable_thinking',
  'reasoning_split',
  'reasoning',
]

function thinkingOf(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of THINKING_KEYS) {
    if (key in payload) out[key] = payload[key]
  }
  return out
}

describe('thinking request policy', () => {
  const policy = (
    providerType: string,
    modelId: string,
    catalog: ThinkingCatalogFact | null,
    effort: string | null | undefined,
    initial: Record<string, unknown> = {},
    api = 'openai-completions',
  ) =>
    thinkingOf(
      applyThinkingPolicy(
        { reasoning_effort: 'medium', thinking: { type: 'disabled' }, ...initial },
        {
          providerType,
          api,
          modelId,
          catalog,
          request: parseThinkingRequest(effort),
        },
      ),
    )

  it('reads unset and disabled efforts', () => {
    expect(parseThinkingRequest(undefined)).toEqual({ effort: '', unset: true, disabled: false })
    expect(parseThinkingRequest(' AUTO ')).toEqual({ effort: 'auto', unset: true, disabled: false })
    expect(parseThinkingRequest('None')).toEqual({ effort: 'none', unset: false, disabled: true })
    expect(parseThinkingRequest('High')).toEqual({ effort: 'high', unset: false, disabled: false })
  })

  it('sends no thinking parameters to GLM models that predate extended thinking', () => {
    for (const effort of [undefined, 'high', 'none']) {
      expect(policy('zhipu', 'glm-4-plus', null, effort)).toEqual({})
      expect(policy('zhipu', 'glm-4-flash-250414', null, effort)).toEqual({})
    }
  })

  it('keeps GLM 5.1 thinking on by default and never sends it a reasoning effort', () => {
    expect(policy('zhipu', 'glm-5.1', null, undefined)).toEqual({
      thinking: { type: 'enabled', clear_thinking: false },
    })
    expect(policy('zhipu', 'glm-5.1', null, 'none')).toEqual({ thinking: { type: 'disabled' } })
    expect(policy('zhipu', 'glm-5.1', null, 'high')).toEqual({
      thinking: { type: 'enabled', clear_thinking: false },
    })
  })

  it('maps effort levels to what each GLM 5.2+ family accepts', () => {
    const enabled = { type: 'enabled', clear_thinking: false }
    // GLM-5.2: low / medium become high, xhigh becomes max, minimal switches thinking off.
    expect(policy('zhipu', 'glm-5.2', null, 'medium')).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('zhipu', 'glm-5.2', null, 'low')).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('zhipu', 'glm-5.2', null, 'xhigh')).toEqual({
      thinking: enabled,
      reasoning_effort: 'max',
    })
    expect(policy('zhipu', 'glm-5.2', null, 'minimal')).toEqual({ thinking: { type: 'disabled' } })
    expect(policy('zhipu', 'glm-5.2', null, undefined)).toEqual({ thinking: enabled })
    // GLM-5.3 cannot turn thinking off; none / minimal / low all mean low.
    expect(policy('zhipu', 'glm-5.3', null, 'none')).toEqual({ thinking: enabled })
    expect(policy('zhipu', 'glm-5.3-flash', null, 'low')).toEqual({
      thinking: enabled,
      reasoning_effort: 'low',
    })
    expect(policy('zhipu', 'glm-5.3', null, 'medium')).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('zhipu', 'glm-5.3', null, 'max')).toEqual({
      thinking: enabled,
      reasoning_effort: 'max',
    })
    // A newer catalog model keeps pi-ai's own mapping, minus what it cannot do.
    const glm54: ThinkingCatalogFact = { reasoning: true, hasThinkingLevelMap: true }
    expect(policy('zhipu', 'glm-5.4', glm54, 'high', { reasoning_effort: 'high' })).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('zhipu', 'glm-5.4', glm54, 'xhigh', { reasoning_effort: undefined })).toEqual({
      thinking: enabled,
    })
  })

  it('uses the MiniMax thinking switch for M3 and a standard effort for M3.1', () => {
    expect(policy('minimax', 'MiniMax-M3', null, undefined)).toEqual({
      reasoning_split: true,
      thinking: 'adaptive',
    })
    expect(policy('minimax', 'MiniMax-M3', null, 'high')).toEqual({
      reasoning_split: true,
      thinking: 'adaptive',
    })
    expect(policy('minimax', 'MiniMax-M3', null, 'none')).toEqual({
      reasoning_split: true,
      thinking: 'disabled',
    })
    expect(policy('minimax', 'MiniMax-M3.1-Flash', null, undefined)).toEqual({})
    expect(policy('minimax', 'MiniMax-M3.1-Flash-Preview', null, 'none')).toEqual({
      reasoning_effort: 'low',
    })
    expect(policy('minimax', 'MiniMax-M3.1-Flash', null, 'minimal')).toEqual({
      reasoning_effort: 'low',
    })
    expect(policy('minimax', 'MiniMax-M3.1-Flash', null, 'xhigh')).toEqual({
      reasoning_effort: 'xhigh',
    })
    expect(policy('minimax', 'MiniMax-M2.7', null, 'high')).toEqual({})
  })

  it('leaves the MiniMax anthropic endpoint alone', () => {
    // What pi-ai prepared for the Anthropic Messages API is left as it is.
    const initial = { thinking: { type: 'adaptive' } }
    const untouched = { reasoning_effort: 'medium', ...initial }
    expect(policy('minimax', 'MiniMax-M3', null, 'none', initial, 'anthropic-messages')).toEqual(
      untouched,
    )
  })

  it('follows the Qwen and DeepSeek effort scales and keeps thinking on by default', () => {
    expect(policy('qwen', 'qwen3.8-max', null, undefined)).toEqual({ enable_thinking: true })
    expect(policy('qwen', 'qwen3.8-max', null, 'none')).toEqual({ enable_thinking: false })
    expect(policy('qwen', 'qwen3.8-max', null, 'high')).toEqual({
      enable_thinking: true,
      reasoning_effort: 'xhigh',
    })
    expect(policy('qwen', 'qwen3.8-max', null, 'minimal')).toEqual({
      enable_thinking: true,
      reasoning_effort: 'low',
    })
    expect(policy('qwen', 'qwen-turbo', null, 'high')).toEqual({})

    const enabled = { type: 'enabled' }
    expect(policy('deepseek', 'deepseek-flash', null, undefined)).toEqual({ thinking: enabled })
    expect(policy('deepseek', 'deepseek-flash', null, 'none')).toEqual({
      thinking: { type: 'disabled' },
    })
    expect(policy('deepseek', 'deepseek-flash', null, 'medium')).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('deepseek', 'deepseek-v4-pro', null, 'xhigh')).toEqual({
      thinking: enabled,
      reasoning_effort: 'high',
    })
    expect(policy('deepseek', 'some-fine-tune', null, 'high')).toEqual({})
  })

  it('leaves the endpoint default request shape when no effort is configured', () => {
    expect(policy('openai_compatible', 'vendor-model', null, undefined)).toEqual({})
    expect(
      policy('openrouter', 'anthropic/claude-sonnet-4-6', null, undefined, {
        reasoning: { effort: 'none' },
      }),
    ).toEqual({})
    // A configured effort is passed through untouched for other providers.
    expect(policy('openai_compatible', 'vendor-model', null, 'low')).toEqual({
      reasoning_effort: 'medium',
      thinking: { type: 'disabled' },
    })
  })
})

describe('PiAIProvider request payloads', () => {
  it('sends no reasoning level when no effort is configured', async () => {
    const { call, bodies } = captureRequests({
      name: 'router',
      type: 'openai_compatible',
      defaultModel: 'vendor-reasoner',
      baseUrl: 'https://router.example.test/v1',
    })

    await call()

    // pi-ai defaults a reasoning model to `medium`; the endpoint default is kept instead.
    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
    expect(bodies[0]).not.toHaveProperty('thinking')
  })

  it('sends a configured effort as given', async () => {
    const { call, bodies } = captureRequests({
      name: 'router',
      type: 'openai_compatible',
      defaultModel: 'vendor-reasoner',
      baseUrl: 'https://router.example.test/v1',
    })

    await call({ thinkingEffort: 'high' })

    expect(bodies[0]!['reasoning_effort']).toBe('high')
  })

  it('does not send a reasoning effort for a legacy GLM model', async () => {
    const { call, bodies } = captureRequests({
      name: 'zhipu',
      type: 'zhipu',
      defaultModel: 'glm-4-plus',
    })

    await call({ thinkingEffort: 'high' })

    expect(bodies[0]!.url).toBeUndefined()
    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
    expect(bodies[0]).not.toHaveProperty('thinking')
  })

  it('keeps thinking on for a legacy GLM 5.1 with no effort, off when disabled', async () => {
    const { call, bodies } = captureRequests({
      name: 'zhipu',
      type: 'zhipu',
      defaultModel: 'glm-5.1',
    })

    await call()
    await call({ thinkingEffort: 'none' })
    await call({ thinkingEffort: 'max' })

    expect(thinkingOf(bodies[0]!)).toEqual({ thinking: { type: 'enabled', clear_thinking: false } })
    expect(thinkingOf(bodies[1]!)).toEqual({ thinking: { type: 'disabled' } })
    expect(thinkingOf(bodies[2]!)).toEqual({ thinking: { type: 'enabled', clear_thinking: false } })
  })

  it('uses the MiniMax M3 thinking switch on the OpenAI-compatible endpoint', async () => {
    const { call, bodies } = captureRequests({
      name: 'minimax',
      type: 'minimax',
      defaultModel: 'MiniMax-M3',
    })

    await call()
    await call({ thinkingEffort: 'none' })

    expect(thinkingOf(bodies[0]!)).toEqual({ reasoning_split: true, thinking: 'adaptive' })
    expect(thinkingOf(bodies[1]!)).toEqual({ reasoning_split: true, thinking: 'disabled' })
  })
})

describe('prompt cache key', () => {
  const tools = [
    { name: 'breathe', description: 'rest', parameters: { type: 'object', properties: {} } },
  ]

  it('is derived from the system prompt and tools, not from the process', () => {
    const base = { provider: 'openai', model: 'gpt-5.4', systemPrompt: 'SYS', tools }
    const key = stablePromptCacheKey(base)
    expect(key).toMatch(/^coworker:openai:[0-9a-f]{48}$/)
    expect(key).toHaveLength(64)
    expect(stablePromptCacheKey(base)).toBe(key)
    expect(stablePromptCacheKey({ ...base, systemPrompt: 'OTHER' })).not.toBe(key)
    expect(stablePromptCacheKey({ ...base, tools: [] })).not.toBe(key)
    expect(stablePromptCacheKey({ ...base, model: 'gpt-5.5' })).not.toBe(key)
  })

  it('is the same for two provider instances and follows the system prompt', async () => {
    // pi-ai sends a cache key to OpenAI's own endpoints; it used to be a random
    // session id per provider instance, so a restart lost the cache route.
    const make = () => captureRequests({ name: 'openai', type: 'openai', defaultModel: 'gpt-5.4' })
    const first = make()
    const second = make()
    const call = (target: ReturnType<typeof make>, systemPrompt: string) =>
      target.call({ systemPrompt, tools, maxTokens: 16 }).catch(() => undefined)

    await call(first, 'SYS')
    await call(second, 'SYS')
    await call(second, 'CHANGED')

    const key = stablePromptCacheKey({
      provider: 'openai',
      model: 'gpt-5.4',
      systemPrompt: 'SYS',
      tools,
    })
    expect(first.bodies[0]!['prompt_cache_key']).toBe(key)
    expect(second.bodies[0]!['prompt_cache_key']).toBe(key)
    expect(second.bodies[1]!['prompt_cache_key']).not.toBe(key)
  })
})

describe('remote model listing', () => {
  it('follows cursor pages until the server says there are no more', async () => {
    const urls: string[] = []
    const pages: Record<
      string,
      { data: Array<{ id: string }>; has_more: boolean; last_id?: string }
    > = {
      '': { data: [{ id: 'm-1' }, { id: 'm-2' }], has_more: true, last_id: 'm-2' },
      'm-2': { data: [{ id: 'm-3' }], has_more: true, last_id: 'm-3' },
      'm-3': { data: [{ id: 'm-4' }], has_more: false },
    }
    const result = await fetchProviderRemoteModelsDetailed({
      providerType: 'anthropic',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.test',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        urls.push(url)
        const after = new URL(url).searchParams.get('after_id')
        return new Response(JSON.stringify(pages[after ?? ''] ?? { data: [], has_more: false }), {
          status: 200,
        })
      },
    })

    expect(result.models).toEqual(['m-1', 'm-2', 'm-3', 'm-4'])
    expect(urls).toEqual([
      'https://api.anthropic.test/v1/models?limit=1000',
      'https://api.anthropic.test/v1/models?limit=1000&after_id=m-2',
      'https://api.anthropic.test/v1/models?limit=1000&after_id=m-3',
    ])
  })

  it('stops when a server keeps repeating the same cursor', async () => {
    let calls = 0
    const result = await fetchProviderRemoteModelsDetailed({
      providerType: 'anthropic',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.test',
      fetchImpl: async () => {
        calls += 1
        return new Response(
          JSON.stringify({ data: [{ id: `m-${calls}` }], has_more: true, last_id: 'same' }),
          { status: 200 },
        )
      },
    })

    expect(calls).toBe(2)
    expect(result.models).toEqual(['m-1', 'm-2'])
  })

  it('makes a single request without query parameters for a plain OpenAI-compatible listing', async () => {
    const urls: string[] = []
    const result = await fetchProviderRemoteModelsDetailed({
      providerType: 'openai_compatible',
      apiKey: 'k',
      baseUrl: 'https://router.example.test/v1',
      fetchImpl: async (input) => {
        urls.push(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        )
        return new Response(JSON.stringify({ data: [{ id: 'vendor/plain' }] }), { status: 200 })
      },
    })

    expect(result.models).toEqual(['vendor/plain'])
    expect(urls).toEqual(['https://router.example.test/v1/models'])
  })
})

function anthropicSse(model: string): Response {
  const frames = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ]
  return new Response(new TextEncoder().encode(frames.join('')), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function responsesSse(model: string): Response {
  const frames = [
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', model, output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })}\n\n`,
  ]
  return new Response(new TextEncoder().encode(frames.join('')), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function captureWire(spec: {
  name: string
  type: string
  defaultModel: string
  baseUrl?: string
  sseKind: 'chat' | 'anthropic' | 'responses'
}) {
  const bodies: Array<Record<string, unknown>> = []
  const urls: string[] = []
  const provider = createLLMProvider({
    name: spec.name,
    type: spec.type,
    defaultModel: spec.defaultModel,
    baseUrl: spec.baseUrl,
    apiKey: 'sk-test-key',
    fetchImpl: async (input, init) => {
      urls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      )
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      const model = String(body['model'] ?? spec.defaultModel)
      if (spec.sseKind === 'anthropic') return anthropicSse(model)
      if (spec.sseKind === 'responses') return responsesSse(model)
      return chatSse(model)
    },
  })
  return { provider, bodies, urls }
}

describe('4-tier capability_delta wire compilation', () => {
  const baseTool = {
    name: 'base_tool',
    description: 'Frozen base tool',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  }
  const newTool = {
    name: 'dynamic_tool',
    description: 'Newly enabled mid-epoch tool',
    parameters: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'] },
  }
  const epochId = '11111111-1111-4111-8111-111111111111'

  it('compiles DeepSeek deepseek-flash (/anthropic) via deferred_refs with Anthropic thinking policy and downgrades deepseek-v4-pro to text_fallback', async () => {
    const { provider, bodies, urls } = captureWire({
      name: 'deepseek',
      type: 'deepseek',
      defaultModel: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      sseKind: 'anthropic',
    })

    await provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      thinkingEffort: 'medium',
      messages: [
        { role: 'user', content: 'turn 1' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'tc1',
              type: 'function',
              function: { name: 'base_tool', arguments: '{"q":"a"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'tc1', content: 'res1' },
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool\n{"name":"dynamic_tool"}',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
        { role: 'user', content: 'turn 2' },
        {
          role: 'user',
          content: '[Capability Update]\n- Disabled tools: base_tool',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            removed_tools: ['base_tool'],
            native_supplement_text: '',
            additive_supplement_text: '[Capability Update]\n- Disabled tools: base_tool',
          },
        },
      ],
    })

    expect(urls[0]).toContain('/anthropic/v1/messages')
    const body = bodies[0]!
    // Anthropic thinking policy applied; zero OpenAI `reasoning_effort`.
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body['thinking']).toEqual({ type: 'adaptive' })
    expect(body['output_config']).toEqual({ effort: 'high' })

    // Top-level tools: base_tool untouched first, dynamic_tool appended with `defer_loading: true`.
    const wireTools = body['tools'] as Array<Record<string, unknown>>
    expect(wireTools).toHaveLength(2)
    expect(wireTools[0]).toMatchObject({ name: 'base_tool' })
    expect(wireTools[0]).not.toHaveProperty('defer_loading')
    expect(wireTools[1]).toEqual({
      name: 'dynamic_tool',
      description: newTool.description,
      input_schema: newTool.parameters,
      defer_loading: true,
    })

    // Message-level top-level `role: "system"` with `tool_addition(tool_reference)`, NEVER inside `role: "user"`.
    const wireMessages = body['messages'] as Array<Record<string, unknown>>
    const sysDeltaMsgs = wireMessages.filter((m) => m['role'] === 'system')
    expect(sysDeltaMsgs).toEqual([
      {
        role: 'system',
        content: [
          { type: 'tool_addition', tool: { type: 'tool_reference', name: 'dynamic_tool' } },
        ],
      },
    ])
    // `removed_tools` intentionally emits NO `tool_removal` on DeepSeek; supplement stays a `user` message.
    expect(JSON.stringify(wireMessages)).not.toContain('tool_removal')
    expect(
      wireMessages.some(
        (m) =>
          m['role'] === 'user' &&
          JSON.stringify(m['content']).includes('Disabled tools: base_tool'),
      ),
    ).toBe(true)

    // `deepseek-v4-pro` on `/anthropic` must downgrade to `text_fallback` (no `defer_loading` or `tool_reference`).
    await provider.complete({
      model: 'deepseek-v4-pro',
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      thinkingEffort: 'none',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool\n{"name":"dynamic_tool"}',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
      ],
    })
    const proBody = bodies[1]!
    expect(proBody['thinking']).toEqual({ type: 'disabled' })
    expect(proBody).not.toHaveProperty('output_config')
    expect(proBody).not.toHaveProperty('reasoning_effort')
    expect(proBody['tools']).toHaveLength(1)
    expect(JSON.stringify(proBody['messages'])).not.toContain('tool_addition')
    expect(JSON.stringify(proBody['messages'])).toContain('dynamic_tool')

    // `anthropic_compatible` targeting `https://api.deepseek.com/anthropic` also applies DeepSeek
    // thinking effort mapping (`medium -> high`) and `deferred_refs`.
    const compatDeepSeek = captureWire({
      name: 'ds-compat',
      type: 'anthropic_compatible',
      defaultModel: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      sseKind: 'anthropic',
    })
    await compatDeepSeek.provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      thinkingEffort: 'medium',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
      ],
    })
    const compatBody = compatDeepSeek.bodies[0]!
    expect(compatBody).not.toHaveProperty('reasoning_effort')
    expect(compatBody['thinking']).toEqual({ type: 'adaptive' })
    expect(compatBody['output_config']).toEqual({ effort: 'high' })
    expect(compatBody['tools']).toHaveLength(2)
    expect((compatBody['tools'] as Array<Record<string, unknown>>)[1]).toMatchObject({
      name: 'dynamic_tool',
      defer_loading: true,
    })
  })

  it('compiles Anthropic changes tier with tool_addition, tool_removal, and definition re-emission on re_enabled_tools', async () => {
    const { provider, bodies } = captureWire({
      name: 'anthropic',
      type: 'anthropic',
      defaultModel: 'claude-opus-4-8',
      sseKind: 'anthropic',
    })

    await provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      messages: [
        { role: 'user', content: 'u1' },
        {
          role: 'user',
          content: 'fallback text for add',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
        { role: 'assistant', content: 'a1' },
        {
          role: 'user',
          content: 'fallback text for remove',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            removed_tools: ['base_tool'],
            native_supplement_text: '',
            additive_supplement_text: 'disabled base_tool',
          },
        },
        { role: 'assistant', content: 'a2' },
        {
          role: 'user',
          content: 'fallback text for re-enable',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            re_enabled_tools: ['base_tool'],
            native_supplement_text: '',
            additive_supplement_text: 're-enabled base_tool',
          },
        },
        { role: 'user', content: 'u2' },
      ],
    })

    const body = bodies[0]!
    // Top-level tools stay frozen (base_tool + pi-ai deferred placeholder).
    const topTools = body['tools'] as Array<Record<string, unknown>>
    expect(topTools[0]).toMatchObject({ name: 'base_tool' })
    expect(topTools.some((t) => t['defer_loading'] === true)).toBe(true)

    // System messages contain: add dynamic_tool, remove base_tool, AND re-add base_tool with full definition!
    const serialized = JSON.stringify(body['messages'])
    expect(serialized).toContain('"type":"tool_addition"')
    expect(serialized).toContain('"name":"dynamic_tool"')
    expect(serialized).toContain('"type":"tool_removal"')
    const systemBlocks = (body['messages'] as Array<Record<string, unknown>>)
      .filter((m) => m['role'] === 'system')
      .flatMap((m) =>
        Array.isArray(m['content']) ? (m['content'] as Array<Record<string, unknown>>) : [],
      )
    const reAddedBase = systemBlocks.find(
      (b) =>
        b['type'] === 'tool_addition' &&
        ((b['tool'] as Record<string, unknown>)?.['definition'] as Record<string, unknown>)?.[
          'name'
        ] === 'base_tool',
    )
    expect(reAddedBase).toBeDefined()
    // Fallback user text was NOT duplicated into Anthropic messages.
    expect(serialized).not.toContain('fallback text for add')
  })

  it('compiles OpenAI Responses changes tier via additional_tools with stable prompt_cache_key', async () => {
    const { provider, bodies } = captureWire({
      name: 'openai',
      type: 'openai',
      defaultModel: 'gpt-5.6-sol',
      sseKind: 'responses',
    })

    await provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      messages: [
        { role: 'user', content: 'u1' },
        {
          role: 'user',
          content: 'fallback add',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
        { role: 'user', content: 'u2' },
      ],
    })

    const body = bodies[0]!
    expect(body['prompt_cache_key']).toBe(
      stablePromptCacheKey({
        provider: 'openai',
        model: 'gpt-5.6-sol',
        systemPrompt: 'SYS',
        tools: [baseTool],
      }),
    )
    const input = body['input'] as Array<Record<string, unknown>>
    const additionalToolItems = input.filter((item) => item['type'] === 'additional_tools')
    expect(additionalToolItems.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(additionalToolItems[0])).toContain('base_tool')
    expect(JSON.stringify(additionalToolItems[1])).toContain('dynamic_tool')
  })

  it('compiles Kimi K3 additions tier without prefix-folding on removals or duplicate names', async () => {
    const { provider, bodies } = captureWire({
      name: 'moonshotai-cn',
      type: 'moonshotai-cn',
      defaultModel: 'kimi-k3',
      sseKind: 'chat',
    })

    await provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      messages: [
        { role: 'user', content: 'u1' },
        {
          role: 'user',
          content: 'fallback add',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            added_tools: [newTool],
            native_supplement_text: '',
            additive_supplement_text: '',
          },
        },
        { role: 'assistant', content: 'a1' },
        {
          role: 'user',
          content: 'fallback remove + duplicate',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: {
            // Even if a duplicate or removal is present, additions mode MUST NOT fold top-level tools!
            added_tools: [newTool],
            removed_tools: ['base_tool'],
            native_supplement_text: '',
            additive_supplement_text: '[Capability Update]\n- Disabled tools: base_tool',
          },
        },
      ],
    })

    const body = bodies[0]!
    // Top-level `tools` stayed strictly frozen to `[base_tool]` (never folded!).
    const topTools = body['tools'] as Array<Record<string, unknown>>
    expect(topTools).toHaveLength(1)
    expect((topTools[0]!['function'] as Record<string, unknown>)['name']).toBe('base_tool')
    // Mid-conversation `{ role: 'system', tools: [...] }` emitted exactly once for `dynamic_tool`.
    const wireMessages = body['messages'] as Array<Record<string, unknown>>
    const midToolMessages = wireMessages.filter(
      (m) => m['role'] === 'system' && Array.isArray(m['tools']),
    )
    expect(midToolMessages).toHaveLength(1)
    expect(JSON.stringify(midToolMessages[0])).toContain('dynamic_tool')
  })

  it('falls back safely to text on empty initial tools, mismatched cross-restart UUID epoch, and generic providers', async () => {
    const deepseek = captureWire({
      name: 'deepseek',
      type: 'deepseek',
      defaultModel: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      sseKind: 'anthropic',
    })

    // 1. Empty top-level tools -> text_fallback (never all-deferred tools[]).
    await deepseek.provider.complete({
      systemPrompt: 'SYS',
      tools: [],
      prefixEpochId: epochId,
      messages: [
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: { added_tools: [newTool] },
        },
      ],
    })
    expect(deepseek.bodies[0]!['tools']).toBeUndefined()
    expect(JSON.stringify(deepseek.bodies[0]!['messages'])).not.toContain('tool_addition')

    // 2. Mismatched UUID (e.g. historical message from before restart or prior compression) -> plain user text only.
    await deepseek.provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: '22222222-2222-4222-8222-222222222222',
      messages: [
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: { added_tools: [newTool] },
        },
      ],
    })
    expect(deepseek.bodies[1]!['tools']).toHaveLength(1)
    expect(JSON.stringify(deepseek.bodies[1]!['messages'])).not.toContain('tool_addition')

    // 3. Generic OpenAI-compatible provider -> text_fallback, zero mid-convo system messages.
    const generic = captureWire({
      name: 'custom',
      type: 'openai_compatible',
      defaultModel: 'vendor-chat',
      baseUrl: 'https://vendor.example.test/v1',
      sseKind: 'chat',
    })
    await generic.provider.complete({
      systemPrompt: 'SYS',
      tools: [baseTool],
      prefixEpochId: epochId,
      messages: [
        {
          role: 'user',
          content: '[Capability Update]\n- Enabled tools: dynamic_tool\n{"name":"dynamic_tool"}',
          source: 'capability_change',
          prefix_epoch_id: epochId,
          capability_delta: { added_tools: [newTool] },
        },
      ],
    })
    const genTools = generic.bodies[0]!['tools'] as Array<Record<string, unknown>>
    expect(genTools).toHaveLength(1)
    const genMsgs = generic.bodies[0]!['messages'] as Array<Record<string, unknown>>
    // Only the leading system prompt has role 'system'.
    expect(genMsgs.filter((m) => m['role'] === 'system')).toHaveLength(1)
    expect(String(genMsgs[1]!['content'])).toContain('{"name":"dynamic_tool"}')
  })
})
