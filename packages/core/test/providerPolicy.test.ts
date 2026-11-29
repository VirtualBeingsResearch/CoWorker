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
