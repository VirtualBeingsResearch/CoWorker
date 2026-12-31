import type { Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { ChannelRegistry } from '@coworker/channels'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  OpenAIChannel,
  createClientTool,
  createOpenAICompatService,
} from '@coworker/plugin-channel-openai-compat'
import { ServerPluginDispatchers } from '../../src/plugins/index.js'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  createCommunicateTools,
  Identity,
  loadConfig,
  MockLLMProvider,
  SystemPromptBuilder,
  ToolRegistry,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import { createApp } from '../../src/app.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function bootOpenAIE2E(options: { setupMode?: boolean; primaryToken?: string } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-e2e-oai-'))
  const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
  const store = new InMemoryMemoryStore()
  const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  await memory.init()

  const brain = new Brain('mock', 'm1')
  const tools = new ToolRegistry()
  const openaiChannel = new OpenAIChannel({ timeoutMs: 10_000 })
  const channels = new ChannelRegistry()
  channels.registerDescriptor(
    {
      id: 'openai',
      displayName: 'OpenAI-Compatible API',
      prefixes: ['openai:'],
      requiresKnownParticipant: true,
    },
    openaiChannel,
    { trustTier: 'builtin' },
  )

  const runtime = new AgentRuntime({
    brain,
    memory,
    tools,
    systemPromptBuilder: new SystemPromptBuilder({ identity: new Identity(path.join(tmp, 'id')) }),
    idleSleepSeconds: 0.05,
    setupMode: options.setupMode ?? false,
  })
  for (const t of [
    ...createCommunicateTools({
      send: (req) => channels.dispatch(req),
      listConnections: () => channels.listConnections(),
    }),
    createClientTool(openaiChannel, () => new Set(tools.definitions().map((d) => d.name))),
  ]) {
    tools.register(t)
  }

  await channels.startAll((msg) => {
    runtime.enqueue({
      sender_id: msg.participant_id,
      content: msg.content,
      conversation_id: msg.conversation_id ?? null,
      source: msg.source ?? msg.channel,
      attachments: msg.attachments,
      ...(msg.metadata ? { metadata: msg.metadata } : {}),
    })
  })

  const tokens = new CommunicationTokenRegistry({
    primaryToken: options.primaryToken ?? 'e2e-primary-token',
    explicit: true,
    extraTokens: { partner: 'e2e-partner-token' },
  })
  // `/v1` is served through the plugin dispatcher path (the app no longer
  // mounts the OpenAI-compat router statically).
  const dispatchers = new ServerPluginDispatchers({
    publicReservedOwners: [{ prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID }],
  })
  const compatService = createOpenAICompatService({ runtime, tokens, openaiChannel })
  dispatchers.publicHttp.register(OPENAI_COMPAT_PLUGIN_ID, {
    method: 'ALL',
    path: '/v1/*',
    allowBeforeSetup: true,
    handler: ({ request }) => {
      // The plugin owns setup gating; mirror it for the e2e server.
      if (request.method !== 'OPTIONS' && runtime.state.setup_mode) {
        return Response.json(
          {
            error: {
              message: tr('api.openai.setup_required'),
              type: 'invalid_request_error',
              code: 'setup_required',
            },
          },
          { status: 503 },
        )
      }
      return compatService.fetch(request)
    },
  })
  const app = createApp({ config: cfg, runtime, tokens, channels, pluginDispatchers: dispatchers })
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo

  cleanups.push(async () => {
    await channels.stopAll()
    await runtime.stopLoop()
    ;(server as HttpServer).closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    runtime.close()
    await memory.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  return { baseUrl: `http://127.0.0.1:${port}`, brain, runtime }
}

describe('E2E: /v1/chat/completions over real HTTP server', () => {
  it('handles sync JSON, SSE streaming, call_client_tool roundtrip, and token isolation', async () => {
    const { baseUrl, brain, runtime } = await bootOpenAIE2E()
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', async (req) => {
        if (req.messages.at(-1)?.role === 'tool') {
          return 'turn complete'
        }
        const joined = req.messages.map((m) => String(m.content)).join('\n')
        if (joined.includes('"temp":"26C"') || joined.includes('temp":"26C')) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc-3',
                name: 'communicate',
                arguments: {
                  participant_id: 'openai:partner',
                  conversation_id: 'chat-tool',
                  message: '26C Sunny',
                  extra: { end_turn: true },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            reasoningContent: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          }
        }
        if (joined.includes('weather?')) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc-2',
                name: 'call_client_tool',
                arguments: {
                  participant_id: 'openai:partner',
                  conversation_id: 'chat-tool',
                  name: 'get_weather',
                  arguments: { city: 'Guangzhou' },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            reasoningContent: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          }
        }
        if (joined.includes('hi')) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc-1',
                name: 'communicate',
                arguments: {
                  participant_id: 'openai:api',
                  conversation_id: 'chat-sync',
                  message: 'sync reply',
                  extra: { end_turn: true },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            reasoningContent: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          }
        }
        return 'idle'
      }),
    )
    runtime.startLoop()

    // 1. Models endpoint requires valid bearer
    expect((await fetch(`${baseUrl}/v1/models`)).status).toBe(401)
    expect(
      (
        await fetch(`${baseUrl}/v1/models`, {
          headers: { authorization: 'Bearer e2e-primary-token' },
        })
      ).status,
    ).toBe(200)

    // 2. Sync chat completion
    const syncRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer e2e-primary-token',
        'content-type': 'application/json',
        'x-coworker-conversation-id': 'chat-sync',
      },
      body: JSON.stringify({ model: 'coworker', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as { choices: Array<{ message: { content: string } }> }
    expect(syncJson.choices[0]?.message.content).toBe('sync reply')

    // 3. Client tool round-trip over SSE streaming under isolated partner token
    const toolRound1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer e2e-partner-token',
        'content-type': 'application/json',
        'x-coworker-conversation-id': 'chat-tool',
      },
      body: JSON.stringify({
        model: 'coworker',
        stream: true,
        messages: [{ role: 'user', content: 'weather?' }],
        tools: [
          { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
        ],
      }),
    })
    expect(toolRound1.status).toBe(200)
    const sseText = await toolRound1.text()
    expect(sseText).toContain('get_weather')
    expect(sseText).toContain('[DONE]')

    // Extract tool call id from SSE and send tool result in next turn
    const matchCall = /"id":"(call_[^"]+)"/.exec(sseText)
    expect(matchCall?.[1]).toBeTruthy()
    const toolRound2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer e2e-partner-token',
        'content-type': 'application/json',
        'x-coworker-conversation-id': 'chat-tool',
      },
      body: JSON.stringify({
        model: 'coworker',
        messages: [
          { role: 'user', content: 'weather?' },
          { role: 'tool', tool_call_id: matchCall![1], content: '{"temp":"26C"}' },
        ],
      }),
    })
    expect(toolRound2.status).toBe(200)
    const finalJson = (await toolRound2.json()) as {
      choices: Array<{ message: { content: string } }>
    }
    expect(finalJson.choices[0]?.message.content).toBe('26C Sunny')
  })

  it('returns 503 on /v1/chat/completions requests while setup_mode is active', async () => {
    const { baseUrl } = await bootOpenAIE2E({ setupMode: true })
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer e2e-primary-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coworker', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(503)
  })
})
