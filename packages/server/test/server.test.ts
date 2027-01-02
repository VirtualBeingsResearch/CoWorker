import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { ChannelProgressCoordinator, ChannelRegistry } from '@coworker/channels'
import type { ChannelAdapter as ContractChannelAdapter } from '@coworker/channel-contracts'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  OpenAIChannel,
  createOpenAICompatService,
  trOpenAiCompat,
} from '@coworker/plugin-channel-openai-compat'
import { ServerPluginDispatchers } from '../src/plugins/index.js'
import { createPluginSectionBridges } from '../src/plugins/channelConfigBridges.js'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { TelegramChannelManager, trTelegram } from '@coworker/plugin-channel-telegram'
import { WeixinChannelManager, trWeixin } from '@coworker/plugin-channel-weixin'
import {
  AgentRuntime,
  Brain,
  BubbleManager,
  CommunicationTokenRegistry,
  configureLogging,
  createCommunicateTools,
  createLLMProvider,
  flushLogging,
  Identity,
  InteractionLogger,
  InteractionLogStore,
  loadConfig,
  MockLLMProvider,
  resetLogging,
  RestartRequestedError,
  ShortTermMemory,
  SystemPromptBuilder,
  ToolRegistry,
  UsageStatsStore,
} from '@coworker/core'
import { generateRelayCommunicationToken, RelayClient } from '@coworker/plugin-net-relay'
import { TunnelManager, type TunnelProcessHandle } from '@coworker/plugin-net-tunnel'
import { tr, withLocale } from '@coworker/i18n'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  createApp,
  createRuntimeFromConfig,
  encodeStreamAttachments,
  performInPlaceRestart,
  resolveRestartStrategy,
  runCliValidationCheck,
  runConfigCheck,
  runTeardownStep,
  StreamChannelAdapter,
  StreamHub,
} from '../src/index.js'
import { streamChannelDescriptor } from '../src/plugins/streamChannelPlugin.js'
import { createHarness, mountApp, waitFor } from './helpers/runtimeHarness.js'

describe('@coworker/server Slice 3 (OpenAI Compat, Admin QR/Tokens, StreamHub WS)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    await flushLogging()
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
    await flushLogging()
    resetLogging()
  })

  async function bootTestServer() {
    const config = loadConfig({ COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const channels = new ChannelRegistry()
    const openaiChannel = new OpenAIChannel({ timeoutMs: 5_000 })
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

    const tools = new ToolRegistry()
    for (const t of createCommunicateTools({
      send: (req) => channels.dispatch(req),
      listConnections: () => channels.listConnections(),
    })) {
      tools.register(t)
    }

    const brain = new Brain()
    brain.registerProvider(
      new MockLLMProvider('mock', 'mock-1', (req) => {
        const last = req.messages.at(-1)
        if (last?.role === 'tool') {
          return 'internal monologue after communicate (must never leak)'
        }
        const text = String(last?.content ?? '')
        const line = text.split('\n').at(-1) ?? ''
        return {
          content: 'thinking privately before calling communicate',
          toolCalls: [
            {
              id: 'tc-oa-1',
              name: 'communicate',
              arguments: {
                participant_id: 'openai:api',
                message: `echo:${line}`,
                extra: { end_turn: true },
              },
            },
          ],
          stopReason: 'tool_use',
          model: 'mock-1',
          provider: 'mock',
          usage: { input_tokens: 12, output_tokens: 8 },
          reasoningContent: null,
        }
      }),
    )
    const runtime = new AgentRuntime({ brain, memory, tools })
    openaiChannel.setInboundHandler((msg) => {
      runtime.enqueue({
        sender_id: msg.participant_id,
        content: msg.content,
        conversation_id: msg.conversation_id,
        source: 'openai',
        attachments: msg.attachments,
      })
    })
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'secret-token-123456' })
    const streamHub = new StreamHub()

    // `/v1` and the relay/tunnel admin routes are plugin-owned in production:
    // assemble the dispatchers the way `cli.ts` does.
    const { CoworkerPluginHost } = await import('@coworker/plugin-host')
    const { createServerProvider } = await import('../src/plugins/index.js')
    const { NET_RELAY_PLUGIN_ID, createNetRelayPlugin } = await import('@coworker/plugin-net-relay')
    const { NET_TUNNEL_PLUGIN_ID, createNetTunnelPlugin } =
      await import('@coworker/plugin-net-tunnel')
    const dispatchers = new ServerPluginDispatchers({
      publicReservedOwners: [{ prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID }],
      adminReservedOwners: [
        { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
        { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
      ],
    })
    const compatService = createOpenAICompatService({ runtime, tokens, openaiChannel })
    dispatchers.publicHttp.register(OPENAI_COMPAT_PLUGIN_ID, {
      method: 'ALL',
      path: '/v1/*',
      handler: ({ request }) => compatService.fetch(request),
    })
    const pluginHost = new CoworkerPluginHost({})
    pluginHost.register(
      createServerProvider({
        dispatchers,
        dataDir: config.dataDir,
        workspaceRoot: config.dataDir,
        serverInfo: {
          identityName: () => 'test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )
    pluginHost.register(createNetRelayPlugin({ config, tokens }))
    pluginHost.register(
      createNetTunnelPlugin({
        config,
        port: 0,
        dataDir: config.dataDir,
        isCommunicationTokenExplicit: () => tokens.isExplicit,
        isSetupComplete: () => !runtime.state.setup_mode,
        getQrEndpoint: () => 'https://demo.trycloudflare.com',
        createTunnelManager: () =>
          ({
            url: '',
            stop: async () => {},
            snapshot: () => ({ phase: 'stopped', url: '', mode: 'off' }),
            refreshBinary: async () => {},
          }) as unknown as TunnelManager,
      }),
    )
    await pluginHost.start()

    const app = createApp({
      config,
      runtime,
      tokens,
      streamHub,
      channels,
      pluginHost,
      pluginDispatchers: dispatchers,
      adminToken: 'slice3-admin-token',
    })

    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(s as unknown as Server)
      })
    })
    streamHub.attach(server, { tokens })

    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    cleanups.push(async () => {
      streamHub.closeAll()
      server.close()
      runtime.close()
      await memory.close()
    })

    // The admin API refuses requests without the configured administrator token.
    return {
      baseUrl,
      port,
      streamHub,
      tokens,
      adminHeaders: { authorization: 'Bearer slice3-admin-token' },
    }
  }

  it('serves /v1/chat/completions in both sync JSON and SSE streaming modes', async () => {
    const { baseUrl } = await bootTestServer()
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer secret-token-123456',
    }

    const syncRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'coworker',
        messages: [{ role: 'user', content: 'hello sync' }],
        stream: false,
      }),
    })
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as {
      choices: Array<{ message: { content: string } }>
    }
    expect(syncJson.choices[0]?.message.content).toBe('echo:hello sync')

    const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'coworker',
        messages: [{ role: 'user', content: 'hello sse' }],
        stream: true,
      }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const sseText = await sseRes.text()
    expect(sseText).toContain('echo:hello sse')
    expect(sseText).toContain('data: [DONE]')
  })

  it('returns a real 256x256 scannable PNG from /api/admin/tunnel/qr and rotates tokens live', async () => {
    const { baseUrl, adminHeaders } = await bootTestServer()

    // The admin API distinguishes a missing token (401) from a wrong one (403).
    const anonymous = await fetch(`${baseUrl}/api/admin/tunnel/qr`)
    expect(anonymous.status).toBe(401)
    const forged = await fetch(`${baseUrl}/api/admin/tunnel/qr`, {
      headers: { authorization: 'Bearer not-the-admin-token' },
    })
    expect(forged.status).toBe(403)

    const qrRes = await fetch(`${baseUrl}/api/admin/tunnel/qr`, { headers: adminHeaders })
    expect(qrRes.status).toBe(200)
    expect(qrRes.headers.get('content-type')).toBe('image/png')
    const png = Buffer.from(await qrRes.arrayBuffer())
    expect(png.readUInt32BE(16)).toBe(256)
    expect(png.readUInt32BE(20)).toBe(256)

    // Rotate primary token via Admin API -> old token immediately rejected, new token accepted
    const rot = await fetch(`${baseUrl}/api/admin/tokens/primary`, {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'rotated-secret-token-999' }),
    })
    expect(rot.status).toBe(200)

    const oldCheck = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: 'Bearer secret-token-123456' },
    })
    expect(oldCheck.status).toBe(401)

    const newCheck = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: 'Bearer rotated-secret-token-999' },
    })
    expect(newCheck.status).toBe(200)
  })

  it('delivers real-time messages over StreamHub WebSocket and keeps the first of duplicate clients', async () => {
    const { port, streamHub } = await bootTestServer()

    const ws1 = new WebSocket(
      `ws://127.0.0.1:${port}/ws/electron-client-1?token=secret-token-123456`,
    )
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve())
      ws1.once('error', reject)
    })

    const received = new Promise<string>((resolve) => {
      ws1.once('message', (data) => resolve(data.toString('utf8')))
    })
    expect(streamHub.send('electron-client-1', { type: 'chat.reply', content: 'hi desktop' })).toBe(
      true,
    )
    const msg = JSON.parse(await received) as { type: string; content: string }
    expect(msg.type).toBe('chat.reply')
    expect(msg.content).toBe('hi desktop')

    // A second client with the same participant_id is rejected (first come, first served):
    // it is closed with 1008 and the original connection stays open.
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${port}/ws/electron-client-1?token=secret-token-123456`,
    )
    const ws2Closed = new Promise<number | undefined>((resolve) =>
      ws2.once('close', (code) => resolve(code)),
    )
    ws2.on('error', () => {})
    await new Promise<void>((resolve) => ws2.once('open', () => resolve()))
    expect(await ws2Closed).toBe(1008)
    expect(ws1.readyState).toBe(WebSocket.OPEN)
    ws1.close()
  })

  it('serves built web SPA, enforces admin token, and redirects non-admin routes in setup mode', async () => {
    const webDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-web-spa-'))
    mkdirSync(path.join(webDir, 'assets'), { recursive: true })
    writeFileSync(path.join(webDir, 'index.html'), '<html><body>CoWorker Admin SPA</body></html>')
    writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("ok")')

    const config = loadConfig({ COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    const runtime = new AgentRuntime({ brain, memory, setupMode: true })
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'comm-token-123' })

    // `/v1` is plugin-owned: mount the dispatcher with `allowBeforeSetup` and
    // the OpenAI-style setup gate, mirroring the production plugin.
    const dispatchers = new ServerPluginDispatchers({
      publicReservedOwners: [{ prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID }],
    })
    dispatchers.publicHttp.register(OPENAI_COMPAT_PLUGIN_ID, {
      method: 'ALL',
      path: '/v1/*',
      allowBeforeSetup: true,
      handler: ({ request }) => {
        if (request.method !== 'OPTIONS' && runtime.state.setup_mode) {
          return Response.json(
            {
              error: {
                message: trOpenAiCompat('api.openai.setup_required'),
                type: 'invalid_request_error',
                code: 'setup_required',
              },
            },
            { status: 503 },
          )
        }
        return Response.json({ object: 'list', data: [] })
      },
    })

    const app = createApp({
      config,
      runtime,
      tokens,
      adminToken: 'admin-secret-xyz',
      webDistDir: webDir,
      pluginSectionBridges: createPluginSectionBridges(config),
      pluginDispatchers: dispatchers,
    })

    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(s as unknown as Server)
      })
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    cleanups.push(async () => {
      server.close()
      runtime.close()
      await memory.close()
      rmSync(webDir, { recursive: true, force: true })
    })

    // Setup mode redirects /, /status -> 303 /admin, and /v1/* -> 503 setup_required
    const rootRedir = await fetch(`${baseUrl}/`, { redirect: 'manual' })
    expect(rootRedir.status).toBe(303)
    expect(rootRedir.headers.get('location')).toBe('/admin')

    const redir = await fetch(`${baseUrl}/status`, { redirect: 'manual' })
    expect(redir.status).toBe(303)
    expect(redir.headers.get('location')).toBe('/admin')

    const v1Setup = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: 'Bearer comm-token-123' },
    })
    expect(v1Setup.status).toBe(503)

    // SPA /admin & /assets/app.js are allowed in setup mode
    const adminHtml = await fetch(`${baseUrl}/admin`)
    expect(adminHtml.status).toBe(200)
    expect(await adminHtml.text()).toContain('CoWorker Admin SPA')

    const assetJs = await fetch(`${baseUrl}/assets/app.js`)
    expect(assetJs.status).toBe(200)
    expect(assetJs.headers.get('content-type')).toContain('javascript')

    // Admin API enforces adminToken
    const noAuth = await fetch(`${baseUrl}/api/admin/session/verify`, { method: 'POST' })
    expect(noAuth.status).toBe(401)

    const okAuth = await fetch(`${baseUrl}/api/admin/bootstrap`, {
      headers: { authorization: 'Bearer admin-secret-xyz' },
    })
    expect(okAuth.status).toBe(200)
    const boot = (await okAuth.json()) as { setup_required: boolean; profile: string }
    expect(boot.setup_required).toBe(true)
    expect(boot.profile).toBe('desktop')

    // Once setup completes, / and /index.html serve the SPA card entry while unknown paths remain 404
    runtime.state.setup_mode = false
    const rootHtml = await fetch(`${baseUrl}/`)
    expect(rootHtml.status).toBe(200)
    expect(rootHtml.headers.get('content-type')).toContain('text/html')
    expect(await rootHtml.text()).toContain('CoWorker Admin SPA')

    const indexHtml = await fetch(`${baseUrl}/index.html`)
    expect(indexHtml.status).toBe(200)
    expect(indexHtml.headers.get('content-type')).toContain('text/html')
    expect(await indexHtml.text()).toContain('CoWorker Admin SPA')

    const missingPage = await fetch(`${baseUrl}/nonexistent-page`)
    expect(missingPage.status).toBe(404)
  })

  it('serves all 14 admin config groups, persists sparse overrides, preserves secrets, and hot-reloads runtime', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-admin-cfg-'))
    const dataDir = path.join(tmp, 'data')
    const prevTgEnv = process.env['TELEGRAM__BOT_TOKEN']
    process.env['TELEGRAM__BOT_TOKEN'] = 'env-tg-secret-9999'
    const config = loadConfig({
      COWORKER_PROFILE: 'desktop',
      COWORKER_DATA_DIR: dataDir,
      TELEGRAM__BOT_TOKEN: 'env-tg-secret-9999',
    })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory })
    const channels = new ChannelRegistry()
    const openaiChannel = new OpenAIChannel()
    const telegramManager = new TelegramChannelManager()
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
    channels.registerDescriptor(
      {
        id: 'telegram',
        displayName: 'Telegram',
        prefixes: ['tg:'],
        requiresKnownParticipant: true,
      },
      telegramManager,
      { trustTier: 'builtin' },
    )
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'init-tok' })
    let updatedSearchProvider = ''
    const adminHeaders = { authorization: 'Bearer cfg-admin-token' }
    const pluginHost = {
      has: (pluginId: string) => pluginId === 'builtin:tool-web-search',
      updateConfig: async (_pluginId: string, next: Record<string, unknown>) => {
        updatedSearchProvider = typeof next['provider'] === 'string' ? next['provider'] : ''
        return {
          accepted: true,
          applied: true,
          revision: 1,
          status: 'applied_now',
        }
      },
      listSecretConfigDescriptors: () => [],
      listAtomicConfigDescriptors: () => [],
      listStatuses: () => [],
      getStatus: () => undefined,
      events: { emit: () => undefined },
      extensionPoints: { onChange: () => () => undefined },
      onGraphChange: () => () => undefined,
      emitChannelStatusChanged: () => undefined,
    } as unknown as CoworkerPluginHost

    const app = createApp({
      config,
      runtime,
      tokens,
      channels,
      adminToken: 'cfg-admin-token',
      pluginHost,
      pluginSectionBridges: createPluginSectionBridges(config),
    })
    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(s as unknown as Server)
      })
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    cleanups.push(async () => {
      if (prevTgEnv === undefined) delete process.env['TELEGRAM__BOT_TOKEN']
      else process.env['TELEGRAM__BOT_TOKEN'] = prevTgEnv
      server.close()
      runtime.close()
      await memory.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    const getRes = await fetch(`${baseUrl}/api/admin/config`, { headers: adminHeaders })
    expect(getRes.status).toBe(200)
    const snap = (await getRes.json()) as {
      config: Record<string, unknown>
      secret_status: Record<string, { configured: boolean; last4: string }>
    }
    expect(Object.keys(snap.config)).toEqual(
      expect.arrayContaining([
        'llm',
        'i18n',
        'memory',
        'agent',
        'web_search',
        'api',
        'relay',
        'tunnel',
        'telegram',
        'wecom',
        'weixin',
        'channel_access',
        'desktop_updates',
        'admin',
      ]),
    )
    expect(snap.secret_status['telegram.bots.default.bot_token']).toEqual({
      configured: true,
      last4: '9999',
    })

    // Patch runtime-reloadable fields while submitting masked empty telegram bot_token
    const patchRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          llm: { max_tokens: 16384 },
          agent: { idle_sleep_seconds: 30, paused: true },
          api: { compat_timeout_seconds: 90, communication_token: '' },
          web_search: { provider: 'tavily' },
          channel_access: { telegram: { inbound_allow: ['tg:default:42'] } },
          telegram: {
            bots: {
              default: { enabled: true, display_name: 'MyRenamedBot', bot_token: '' },
            },
          },
        },
        secrets: {
          'api.communication_token': 'new-comm-secret',
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as {
      pending_restart: boolean
      applied_now: string[]
      overrides: Record<string, Record<string, unknown>>
    }
    expect(patched.pending_restart).toBe(false)
    expect(patched.applied_now).toEqual(
      expect.arrayContaining([
        'llm.max_tokens',
        'agent.paused',
        'api.communication_token',
        'channel_access',
        'web_search',
      ]),
    )
    expect(patched.applied_now).not.toContain('api.compat_timeout_seconds')
    expect(patched.applied_now).not.toContain('telegram')
    // Hot-applied effects in running instances
    expect(brain.getMaxTokens()).toBe(16384)
    expect(runtime.state.paused).toBe(true)
    // Note: without a plugin host there is no OpenAI-compat plugin instance to
    // hot-apply `api.compat_timeout_seconds` into; plugin-backed hot apply is
    // covered by builtinPlugins.test.ts.
    expect(tokens.matches('Bearer new-comm-secret')).toBe(true)
    expect(updatedSearchProvider).toBe('tavily')
    expect(channels.access.allows('telegram', 'inbound', 'tg:default:42')).toBe(true)
    expect(channels.access.allows('telegram', 'inbound', 'tg:default:99')).toBe(false)

    // Sparse persistence: unchanged agent.idle_sleep_seconds=30 omitted; env bot_token NOT copied to file
    const savedRaw = JSON.parse(
      readFileSync(path.join(dataDir, 'admin_config.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>
    expect(savedRaw['agent']).toEqual({ paused: true })
    const savedTgDefault = (
      savedRaw['telegram']?.['bots'] as Record<string, Record<string, unknown>>
    )['default']
    expect(savedTgDefault?.['display_name']).toBe('MyRenamedBot')
    expect(savedTgDefault?.['bot_token']).toBeUndefined()
  })

  it('hot-reconfigures WeCom bots (add with secret, preserve, and atomic remove) and preserves admin.token via PATCH /api/admin/config', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-wecom-admin-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify({ admin: { token: 'persisted-admin-token' } }, null, 2),
      'utf8',
    )
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const config = loadConfig({
      COWORKER_PROFILE: 'desktop',
      COWORKER_DATA_DIR: dataDir,
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'file',
    })
    // The WeCom bots hot-apply through the channel plugin now, so this boots
    // the full plugin host instead of a manually wired channel registry.
    const booted = await createRuntimeFromConfig(config)

    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      workspaceRoot: booted.workspaceRoot,
      auditStore: booted.auditStore,
      trafficStore: booted.trafficStore,
      interactionLogStore: booted.interactionLogStore,
      eventCollector: booted.eventCollector,
      resolvedDirs: booted.resolvedDirs,
      adminToken: 'persisted-admin-token',
      pluginSectionBridges: createPluginSectionBridges(config),
    })
    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(s as unknown as Server)
      })
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer persisted-admin-token',
    }

    const wecomStatus = async (): Promise<Record<string, unknown> | undefined> => {
      const res = await fetch(`${baseUrl}/api/admin/channels`, { headers: authHeaders })
      const body = (await res.json()) as {
        channels: Array<{ name: string; details: Record<string, unknown> }>
      }
      return body.channels.find((entry) => entry.name === 'wecom')?.details
    }

    cleanups.push(async () => {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
      server.close()
      await booted.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    // 1) Add WeCom bot via PATCH /api/admin/config with secret in secrets map
    const addRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        changes: {
          wecom: {
            bots: {
              corp: { enabled: true, bot_id: 'aib_123', secret: '', ws_url: '' },
            },
          },
        },
        secrets: {
          'wecom.bots.corp.secret': 'wecom-sec-5678',
        },
      }),
    })
    expect(addRes.status).toBe(200)
    const added = (await addRes.json()) as { applied_now: string[] }
    expect(added.applied_now).toContain('wecom')
    // The plugin-owned manager connects over real WebSockets, so only the
    // configured-account view is asserted here (socket lifecycle lives in the
    // injectable wecomAlignment/wecomReconnect suites).
    expect(await wecomStatus()).toMatchObject({ accounts: 1 })

    // Verify admin.token was NOT stripped by sparseAdminOverrides
    const savedAfterAdd = JSON.parse(
      readFileSync(path.join(dataDir, 'admin_config.json'), 'utf8'),
    ) as {
      admin?: { token?: string }
    }
    expect(savedAfterAdd.admin?.token).toBe('persisted-admin-token')

    // 2) Verify GET /api/admin/config reports masked last4=5678
    const snapRes = await fetch(`${baseUrl}/api/admin/config`, {
      headers: { authorization: 'Bearer persisted-admin-token' },
    })
    const snap = (await snapRes.json()) as {
      secret_status: Record<string, { configured: boolean; last4: string }>
    }
    expect(snap.secret_status['wecom.bots.corp.secret']).toEqual({
      configured: true,
      last4: '5678',
    })

    // 3) Remove bot atomically via PATCH { changes: { wecom: { bots: {} } } }
    const rmRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ changes: { wecom: { bots: {} } } }),
    })
    expect(rmRes.status).toBe(200)
    expect(await wecomStatus()).toMatchObject({ accounts: 0 })
  })

  it('hot-reloads channel_progress, bubble_max_concurrent, concurrency_hint, model_prices, mem0_llm, and weixin limits', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-all-'))
    const dataDir = path.join(tmp, 'data')
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const identity = new Identity(path.join(dataDir, 'identity'))
    identity.update({ name: 'Tester' })
    const channels = new ChannelRegistry()
    const telegramManager = new TelegramChannelManager()
    const weixinManager = new WeixinChannelManager({ dataDir, enabled: true })
    channels.registerDescriptor(
      {
        id: 'telegram',
        displayName: 'Telegram',
        prefixes: ['tg:'],
        requiresKnownParticipant: true,
      },
      telegramManager,
      {
        trustTier: 'builtin',
      },
    )
    channels.registerDescriptor(
      {
        id: 'weixin',
        displayName: 'Weixin Claw',
        prefixes: ['weixin:'],
        requiresKnownParticipant: true,
      },
      weixinManager,
      {
        trustTier: 'builtin',
      },
    )

    const promptBuilder = new SystemPromptBuilder({
      identity,
      // No plugin host here: the two managers' instructions stand in for the
      // unified prompt rail so the [CHANNELS] block (and its progress note)
      // renders like production.
      channelInstructions: () => [
        trTelegram('prompt.channel.telegram'),
        trWeixin('prompt.channel.weixin'),
      ],
      channelProgressEnabled: false,
    })
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const bubbles = new BubbleManager({ maxConcurrent: 10 })
    const usageStats = new UsageStatsStore(':memory:')
    const runtime = new AgentRuntime({
      brain,
      memory,
      systemPromptBuilder: promptBuilder,
      shortTermMaxTokens: 64000,
      treeEnabled: false,
      usageStats,
      bubbles,
    })
    const progressCoordinator = new ChannelProgressCoordinator({
      registry: channels,
      config: { enabled: false, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    channels.setProgressCoordinator(progressCoordinator)
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'hot-tok' })
    const app = createApp({
      config,
      runtime,
      tokens,
      channels,
      progressCoordinator,
      bubbles,
      adminToken: 'hot-admin-token',
      pluginSectionBridges: createPluginSectionBridges(config),
    })
    // Admin calls in this suite carry the configured administrator token.
    const adminRequest = (p: string, init?: RequestInit) =>
      app.request(p, {
        ...init,
        headers: {
          'content-type': 'application/json',
          ...((init?.headers as Record<string, string> | undefined) ?? {}),
          authorization: 'Bearer hot-admin-token',
        },
      })

    cleanups.push(async () => {
      runtime.close()
      await memory.close()
      usageStats.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    // 1) Hot-enable channel_progress_* + other hot options
    const patchRes = await adminRequest('/api/admin/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          agent: {
            channel_progress_enabled: true,
            channel_progress_reply_reminder_seconds: 15,
            channel_progress_timeout_seconds: 120,
            bubble_max_concurrent: 3,
            concurrency_hint_threshold: 4,
            concurrency_hint_window_seconds: 90,
            concurrency_hint_cooldown_seconds: 30,
          },
          memory: {
            mem0_llm_provider: 'mock',
            mem0_llm_model: 'm1',
            mem0_llm_thinking: true,
          },
          llm: {
            model_prices: [
              {
                provider: 'mock',
                model: 'm1',
                currency: 'USD',
                input_per_million: 1,
                output_per_million: 2,
              },
            ],
          },
          weixin: {
            enabled: false,
            max_download_mb: 88,
            upload_timeout_seconds: 44,
          },
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as {
      pending_restart: boolean
      applied_now: string[]
    }
    expect(patched.pending_restart).toBe(false)
    expect(patched.applied_now).toEqual(
      expect.arrayContaining([
        'agent.channel_progress_enabled',
        'agent.channel_progress_reply_reminder_seconds',
        'agent.channel_progress_timeout_seconds',
        'agent.bubble_max_concurrent',
        'agent.concurrency_hint_threshold',
        'memory.mem0_llm_provider',
        'llm.model_prices',
      ]),
    )
    expect(patched.applied_now).not.toContain('weixin')

    // Verify live effects
    expect(promptBuilder.isChannelProgressEnabled).toBe(true)
    const promptSnap = (await (await adminRequest('/api/admin/system-prompt')).json()) as {
      content: string
      default_template: string
      prompt_pending_restart: boolean
    }
    expect(promptSnap.content).toContain('处理中占位')
    expect(promptSnap.prompt_pending_restart).toBe(false)
    expect(progressCoordinator.getConfig()).toEqual({
      enabled: true,
      replyReminderSeconds: 15,
      timeoutSeconds: 120,
    })
    expect(bubbles.maxConcurrent).toBe(3)
    expect(brain.getMemoryExtractConfig()).toEqual({
      provider: 'mock',
      model: 'm1',
      thinking: true,
    })
    expect(usageStats.getModelPrices()).toHaveLength(1)
    // Note: without a plugin host there is no weixin plugin instance to hot-apply
    // into; the `weixin.*` section is still persisted, and plugin-backed hot
    // apply is covered by builtinPlugins.test.ts.

    // /api/admin/memory/short-term reflects configured maxTokens & treeEnabled
    const stSnap = (await (await adminRequest('/api/admin/memory/short-term')).json()) as {
      token_watermark: { capacity: number }
      stats: { tree_enabled: boolean }
    }
    expect(stSnap.token_watermark.capacity).toBe(64000)
    expect(stSnap.stats.tree_enabled).toBe(false)

    // /api/admin/model reflects mem0_llm_*
    const modelSnap = (await (await adminRequest('/api/admin/model')).json()) as {
      mem0: { provider: string; model: string; thinking: boolean }
    }
    expect(modelSnap.mem0).toMatchObject({ provider: 'mock', model: 'm1', thinking: true })

    // Invalid system_prompt_template rejected with 422
    const badTpl = await adminRequest('/api/admin/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: { agent: { system_prompt_template: '{{UNKNOWN_VAR}}' } } }),
    })
    expect(badTpl.status).toBe(422)
  })

  it('honors admin_config.json overrides on startup in createRuntimeFromConfig', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-startup-cfg-'))
    const dataDir = path.join(tmp, 'data')
    const customIdentityDir = path.join(tmp, 'custom_id')
    const customSkillsDir = path.join(tmp, 'custom_skills')
    mkdirSync(path.join(customSkillsDir, 'my_skill'), { recursive: true })
    writeFileSync(
      path.join(customSkillsDir, 'my_skill', 'SKILL.md'),
      '---\nname: my_skill\ndescription: Custom startup skill\n---\nBody',
      'utf8',
    )
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify(
        {
          api: {
            host: '127.0.0.2',
            port: 9123,
            cors_origins: ['http://admin.example.test'],
            compat_tool_result_fold_chars: 1234,
          },
          llm: {
            openai_api_key: 'sk-admin-oa',
            default_provider: 'openai',
            default_model: 'gpt-4o-mini',
            fallback_recovery_seconds: 42,
          },
          memory: {
            persona_enabled: false,
            short_term_max_tokens: 32768,
            compress_ratio: 0.4,
            tree_enabled: false,
          },
          agent: {
            identity_dir: customIdentityDir,
            skills_dir: customSkillsDir,
            system_prompt_template: '{{IDENTITY}}\n\n{{CHANNELS}}\n\n{{SKILLS}}\n\n[CUSTOM_MARKER]',
            channel_progress_enabled: true,
            channel_progress_reply_reminder_seconds: 25,
            channel_progress_timeout_seconds: 250,
            bubble_max_concurrent: 6,
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir })
    const booted = await createRuntimeFromConfig(config)
    cleanups.push(async () => {
      await booted.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    expect(booted.effectiveApi).toEqual({
      host: '127.0.0.2',
      port: 9123,
      corsOrigins: ['http://admin.example.test'],
    })
    expect(booted.runtime.brain.listProviders()).toContain('openai')
    expect(booted.runtime.persons).toBeNull()
    expect(booted.runtime.tools.definitions().some((d) => d.name === 'persona')).toBe(false)
    expect(booted.runtime.shortTerm.maxTokens).toBe(32768)
    expect(booted.runtime.shortTerm.compressRatio).toBe(0.4)
    expect(booted.runtime.shortTerm.treeEnabled).toBe(false)
    expect(booted.bubbles.maxConcurrent).toBe(6)
    const openaiStatus = booted.pluginHost
      .listStatuses()
      .find((plugin) => plugin.id === OPENAI_COMPAT_PLUGIN_ID)
    expect(openaiStatus?.appliedConfig).toMatchObject({ toolResultFoldChars: 1234 })
    expect(booted.progressCoordinator.getConfig()).toEqual({
      enabled: true,
      replyReminderSeconds: 25,
      timeoutSeconds: 250,
    })
    const prompt = booted.runtime.systemPromptBuilder?.build() ?? ''
    expect(prompt).toContain('[CUSTOM_MARKER]')
    expect(prompt).toContain('处理中占位')
    expect(prompt).toContain('my_skill')
  })

  it('serves memory.backend (mem0/file), admin audit, channel traffic, diagnostics, interactions, and /logs/stream SSE', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-ops-suite-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify({
        memory: { backend: 'file' },
        agent: {
          skills_dir: path.join(tmp, 'skills'),
          palaces_dir: path.join(tmp, 'palaces'),
          subconscious_dir: path.join(tmp, 'subconscious'),
        },
      }),
      'utf8',
    )

    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir })
    const booted = await createRuntimeFromConfig(config)
    // Production starts channels before the port opens; mirror that here so
    // the unified registry gate is live for POST /messages.
    await booted.startChannels()
    // This suite drives an already-configured instance, so leave setup mode (otherwise
    // every non-setup route redirects to /admin) and give it a model: admin operations
    // that persist configuration are refused with 409 while a restart is pending and
    // no model is available. A provider with the logging responder is registered below.
    booted.runtime.state.setup_mode = false
    booted.runtime.brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const app = createApp({
      config,
      runtime: booted.runtime,
      tokens: booted.tokens,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      streamHub: booted.streamHub,
      alarms: booted.alarms,
      bubbles: booted.bubbles,
      auditStore: booted.auditStore,
      trafficStore: booted.trafficStore,
      interactionLogStore: booted.interactionLogStore,
      eventCollector: booted.eventCollector,
      workspaceRoot: booted.workspaceRoot,
      adminToken: booted.adminToken,
      resolvedDirs: booted.resolvedDirs,
    })

    cleanups.push(async () => {
      await booted.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    const authHeaders = { authorization: `Bearer ${booted.adminToken}` }

    // 1) FileMemoryStore selected & memory.backend reports 'file' (not 'sqlite')
    expect(booted.runtime.memory.storeName).toBe('file')
    const cfgSnap = (await (
      await app.request('/api/admin/config', { headers: authHeaders })
    ).json()) as { config: { memory: { backend: string } } }
    expect(cfgSnap.config.memory.backend).toBe('file')
    const modelSnap = (await (
      await app.request('/api/admin/model', { headers: authHeaders })
    ).json()) as { mem0: { backend: string } }
    expect(modelSnap.mem0.backend).toBe('file')

    // Reject invalid memory.backend='sqlite' with 422 and record failed audit entry
    const badBackend = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: { memory: { backend: 'sqlite' } } }),
    })
    expect(badBackend.status).toBe(422)

    // Switch to 'mem0' succeeds
    const goodBackend = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: { memory: { backend: 'mem0' } } }),
    })
    expect(goodBackend.status).toBe(200)

    // 2) Audit entries recorded
    await app.request('/api/admin/pause', { method: 'POST', headers: authHeaders })
    await app.request('/api/admin/resume', { method: 'POST', headers: authHeaders })
    const auditRes = (await (
      await app.request('/api/admin/audit?limit=10', { headers: authHeaders })
    ).json()) as { entries: Array<{ action: string; result: string }> }
    expect(auditRes.entries.some((e) => e.action === 'runtime.pause' && e.result === 'ok')).toBe(
      true,
    )
    expect(
      auditRes.entries.some((e) => e.action === 'config.update' && e.result === 'failed'),
    ).toBe(true)

    // 3) Diagnostics returns runtime event-loop task structure expected by Admin UI
    const diagRes = (await (
      await app.request('/api/admin/diagnostics/tasks', { headers: authHeaders })
    ).json()) as {
      total: number
      pending: number
      tasks: Array<{ name: string; coro: string; waiting_at: string; current: boolean }>
    }
    expect(diagRes.total).toBeGreaterThanOrEqual(2)
    expect(diagRes.tasks.some((t) => t.name === 'agent-main-loop')).toBe(true)
    expect(diagRes.tasks.some((t) => t.name === 'admin-diagnostics-tasks' && t.current)).toBe(true)

    // 4) Channel traffic records REST /messages (namespace `stream`) + desktop duplicates
    await app.request('/messages', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ sender_id: 'rest-user', content: 'hi traffic' }),
    })
    const trafficRes = (await (
      await app.request('/api/admin/channel-traffic?limit=10', { headers: authHeaders })
    ).json()) as {
      entries: Array<{
        direction: string
        channel: string
        participant_id: string
        status: string
        source: string
      }>
    }
    expect(
      trafficRes.entries.some(
        (e) =>
          e.direction === 'inbound' &&
          e.channel === 'stream' &&
          e.source === 'rest' &&
          e.status === 'received',
      ),
    ).toBe(true)

    // 5) Step runtime with mock LLM so InteractionLogger writes JSONL + /api/admin/interactions + /logs/stream
    booted.runtime.brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'logged reply'))
    booted.runtime.brain.switchModel('mock', 'm1')
    await booted.runtime.stepOnce()

    const interactionsRes = (await (
      await app.request('/api/admin/interactions?limit=20', { headers: authHeaders })
    ).json()) as {
      events: Array<{ seq: number; type: string; preview: string }>
      sequence: { first: number | null; latest: number | null; total: number }
    }
    expect(interactionsRes.sequence.total).toBeGreaterThanOrEqual(4)
    expect(interactionsRes.events[0]!.seq).toBeGreaterThan(interactionsRes.events.at(-1)!.seq)
    expect(interactionsRes.events.some((e) => e.type === 'message_in')).toBe(true)
    expect(interactionsRes.events.some((e) => e.type === 'llm_response')).toBe(true)

    const seqZeroRes = (await (
      await app.request('/api/admin/interactions/0', { headers: authHeaders })
    ).json()) as { entry: { seq: number }; truncated: boolean }
    expect(seqZeroRes.entry.seq).toBe(0)
    expect(seqZeroRes.truncated).toBe(false)

    // /logs/stream SSE replays history events
    const ac = new AbortController()
    const sseRes = await app.request('/logs/stream?history_limit=10', {
      headers: authHeaders,
      signal: ac.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let sseText = ''
    for (let i = 0; i < 6; i += 1) {
      const { value, done } = await reader.read()
      if (done) break
      sseText += decoder.decode(value, { stream: true })
      if (sseText.includes('"type":"llm_response"')) break
    }
    ac.abort()
    expect(sseText).toContain(': connected')
    expect(sseText).toContain('"type":"llm_response"')

    // 6) Admin bubbles & subconscious endpoints + cancellation audit
    const logsDir = booted.resolvedDirs.logsDir
    const subBubbleDir = path.join(logsDir, 'subconscious', 'bubbles')
    mkdirSync(subBubbleDir, { recursive: true })
    writeFileSync(
      path.join(subBubbleDir, 'bbl_261126_audit.jsonl'),
      `${JSON.stringify({ seq: 0, ts: new Date().toISOString(), type: 'thinking_start', cycle: 0 })}\n${JSON.stringify({ seq: 1, ts: new Date().toISOString(), __meta__: true, id: 'bbl_261126', goal: 'audit goal', status: 'done', cycles_used: 1, max_cycles: 5, elapsed_seconds: 0.4, result: 'all good', error: '' })}\n`,
      'utf8',
    )
    const subListRes = (await (
      await app.request('/api/admin/subconscious', { headers: authHeaders })
    ).json()) as { bubbles: Array<{ id: string; log_id: string; mode: string }>; total: number }
    expect(subListRes.total).toBeGreaterThanOrEqual(1)
    expect(
      subListRes.bubbles.some((b) => b.log_id === 'bbl_261126_audit' && b.mode === 'audit'),
    ).toBe(true)

    const subHistRes = (await (
      await app.request('/api/admin/subconscious/bbl_261126_audit/history', {
        headers: authHeaders,
      })
    ).json()) as { bubble_id: string; events: Array<{ type?: string; __meta__?: boolean }> }
    expect(subHistRes.bubble_id).toBe('bbl_261126_audit')
    expect(subHistRes.events.some((e) => e.__meta__ === true)).toBe(true)

    const liveBubble = booted.bubbles.store.create({
      goal: 'cancel me',
      forkedContext: [],
      maxCycles: 5,
    })
    expect(typeof liveBubble).not.toBe('string')
    if (typeof liveBubble !== 'string') {
      const bubblesList = (await (
        await app.request('/api/admin/bubbles', { headers: authHeaders })
      ).json()) as { bubbles: Array<{ id: string; status: string }> }
      expect(bubblesList.bubbles.some((b) => b.id === liveBubble.id)).toBe(true)

      const cancelRes = await app.request(`/api/admin/bubbles/${liveBubble.id}/cancel`, {
        method: 'POST',
        headers: authHeaders,
      })
      expect(cancelRes.status).toBe(200)
      expect(liveBubble.status).toBe('cancelled')

      const histRes = await app.request(`/api/admin/bubbles/${liveBubble.id}/history`, {
        headers: authHeaders,
      })
      expect(histRes.status).toBe(200)
    }

    // 7) Phase 2 admin write endpoints: pins, memories patch, compress, backups, tasks, alarms, content CRUD, model patch/refresh/discover
    const pinCreate = await app.request('/api/admin/memory/pinned', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Ops Note', content: 'always check disk space' }),
    })
    expect(pinCreate.status).toBe(201)
    const pinJson = (await pinCreate.json()) as { pinned: boolean; pin_id: string }
    expect(pinJson.pinned).toBe(true)

    const stSnap = (await (
      await app.request('/api/admin/memory/short-term', { headers: authHeaders })
    ).json()) as { pinned_items: Array<{ pin_id: string }> }
    expect(stSnap.pinned_items.some((p) => p.pin_id === pinJson.pin_id)).toBe(true)

    const pinDel = await app.request(`/api/admin/memory/pinned/${pinJson.pin_id}`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(pinDel.status).toBe(200)

    const memWritten = await booted.runtime.memory.write('old memory text', {
      category: 'fact',
      tags: ['old_tag'],
    })
    const memId = memWritten.ids[0]!
    const memPatch = await app.request(`/api/admin/memories/${memId}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'new memory text', tags: ['new_tag'] }),
    })
    expect(memPatch.status).toBe(200)
    const memSearch = (await (
      await app.request('/api/admin/memories?q=new+memory', { headers: authHeaders })
    ).json()) as { memories: Array<{ id: string; content: string; tags: string[] }> }
    expect(
      memSearch.memories.some(
        (m) => m.id === memId && m.content === 'new memory text' && m.tags.includes('new_tag'),
      ),
    ).toBe(true)

    // The file backend has no search engine: the admin search lists records and
    // matches content, category and tags case-insensitively instead.
    const memTagSearch = (await (
      await app.request('/api/admin/memories?q=NEW_TAG', { headers: authHeaders })
    ).json()) as { memories: Array<{ id: string; content: string; tags: string[] }> }
    expect(memTagSearch.memories.some((m) => m.id === memId)).toBe(true)
    const memCategorySearch = (await (
      await app.request('/api/admin/memories?q=fact', { headers: authHeaders })
    ).json()) as { memories: Array<{ id: string }> }
    expect(memCategorySearch.memories.some((m) => m.id === memId)).toBe(true)
    const memMiss = (await (
      await app.request('/api/admin/memories?q=absent-text', { headers: authHeaders })
    ).json()) as { memories: Array<{ id: string }> }
    expect(memMiss.memories.some((m) => m.id === memId)).toBe(false)

    const backupDir = path.join(tmp, 'data', 'backups')
    mkdirSync(backupDir, { recursive: true })
    const backupName = 'emergency_backup_20261126_120000.json'
    writeFileSync(
      path.join(backupDir, backupName),
      JSON.stringify({ primary: [{ role: 'user', content: 'restored message' }] }),
      'utf8',
    )
    const backupsList = (await (
      await app.request('/api/admin/backups', { headers: authHeaders })
    ).json()) as { backups: Array<{ filename: string; message_count: number }> }
    expect(
      backupsList.backups.some((b) => b.filename === backupName && b.message_count === 1),
    ).toBe(true)

    const identName = booted.runtime.identity.name || 'Coworker'
    const compressBad = await app.request('/api/admin/memory/compress', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm_name: 'WRONG' }),
    })
    expect(compressBad.status).toBe(400)

    const compressOk = await app.request('/api/admin/memory/compress', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm_name: identName }),
    })
    expect(compressOk.status).toBe(200)

    const restoreRes = await app.request('/api/admin/backups/restore', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: backupName, mode: 'full', confirm_name: identName }),
    })
    expect(restoreRes.status).toBe(200)
    expect(booted.runtime.shortTerm.all().some((m) => m.content === 'restored message')).toBe(true)

    const delBackup = await app.request(`/api/admin/backups/${backupName}`, {
      method: 'DELETE',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm_name: identName }),
    })
    expect(delBackup.status).toBe(200)

    const taskCreate = (await (
      await app.request('/api/admin/tasks', {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'Check telemetry', details: 'daily check' }),
      })
    ).json()) as { id: string; status: string }
    const taskPatch = await app.request(`/api/admin/tasks/${taskCreate.id}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    })
    expect(taskPatch.status).toBe(200)
    const taskDel = await app.request(`/api/admin/tasks/${taskCreate.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(taskDel.status).toBe(200)

    const triggerIso = new Date(Date.now() + 60_000).toISOString()
    const alarmCreate = (await (
      await app.request('/api/admin/alarms', {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          trigger_at: triggerIso,
          repeat_seconds: 3600,
          message: 'standup',
        }),
      })
    ).json()) as {
      id: string
      alarm: { trigger_at: string; fire_at: string; repeat_seconds: number | null; message: string }
    }
    expect(alarmCreate.id).toContain('alarm_')
    expect(alarmCreate.alarm.trigger_at).toBe(triggerIso)
    expect(alarmCreate.alarm.fire_at).toBe(triggerIso)
    expect(alarmCreate.alarm.repeat_seconds).toBe(3600)

    const alarmList = (await (
      await app.request('/api/admin/alarms', { headers: authHeaders })
    ).json()) as {
      alarms: Array<{ id: string; trigger_at: string; repeat_seconds: number | null }>
    }
    expect(alarmList.alarms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: alarmCreate.id,
          trigger_at: triggerIso,
          repeat_seconds: 3600,
        }),
      ]),
    )

    const alarmDel = await app.request(`/api/admin/alarms/${alarmCreate.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(alarmDel.status).toBe(200)
    expect(await alarmDel.json()).toEqual({ deleted: true, cancelled: true })

    // Content & sub-files CRUD + protected mode 409
    const putSkill = await app.request('/api/admin/content/skills/custom_skill', {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        raw: `---\nname: custom_skill\ndescription: Custom skill\n---\nRunbook steps.`,
      }),
    })
    expect(putSkill.status).toBe(200)

    const putSubFile = await app.request(
      '/api/admin/content/skills/custom_skill/files/notes/ref.txt',
      {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'helper ref' }),
      },
    )
    expect(putSubFile.status).toBe(200)

    const readSubFile = (await (
      await app.request('/api/admin/content/skills/custom_skill/files/notes/ref.txt', {
        headers: authHeaders,
      })
    ).json()) as { path: string; content: string }
    expect(readSubFile.content).toBe('helper ref')

    const delPrimaryFile = await app.request(
      '/api/admin/content/skills/custom_skill/files/SKILL.md',
      { method: 'DELETE', headers: authHeaders },
    )
    expect(delPrimaryFile.status).toBe(409)

    const delSubFile = await app.request(
      '/api/admin/content/skills/custom_skill/files/notes/ref.txt',
      { method: 'DELETE', headers: authHeaders },
    )
    expect(delSubFile.status).toBe(200)

    const delSkill = await app.request('/api/admin/content/skills/custom_skill', {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(delSkill.status).toBe(200)

    const putProtected = await app.request('/api/admin/content/subconscious/guard', {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        raw: `---\nname: guard\nprotected: true\ntrigger: manual\n---\nProtected mode.`,
      }),
    })
    expect(putProtected.status).toBe(200)
    const delProtected = await app.request('/api/admin/content/subconscious/guard', {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(delProtected.status).toBe(409)

    // Model PATCH + discover + switch response shape
    const patchModel = (await (
      await app.request('/api/admin/model', {
        method: 'PATCH',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          thinking_effort: 'high',
          vision: { provider: 'mock', model: 'm1', thinking: false },
          fallbacks: ['mock/m1'],
        }),
      })
    ).json()) as { thinking_effort: string; vision: { enabled: boolean; provider: string } }
    expect(patchModel.thinking_effort).toBe('high')
    expect(patchModel.vision.enabled).toBe(true)

    const switchRes = (await (
      await app.request('/api/admin/model/switch', {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'mock', model_id: 'm1' }),
      })
    ).json()) as { active: { provider: string }; status: string }
    expect(switchRes.status).toBe('switched')
    expect(switchRes.active.provider).toBe('mock')

    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    try {
      const discoverRes = (await (
        await app.request('/api/admin/model/discover', {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            provider_type: 'openai',
            api_key: 'sk-test',
            base_url: 'https://example.invalid/v1',
          }),
        })
      ).json()) as { remote_models: string[] }
      expect(discoverRes.remote_models).toEqual(['model-a', 'model-b'])
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('exposes Admin /api/admin/relay* and /api/admin/tunnel* prerequisites, connect, test, reconnect, disconnect, QR, and diagnostics', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-relay-tunnel-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })

    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0,
      setupMode: false,
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })

    const commToken = generateRelayCommunicationToken()
    const tokens = new CommunicationTokenRegistry({
      primaryToken: commToken,
      explicit: false,
    })

    const tunnelManager = new TunnelManager({
      config: cfg,
      port: 8123,
      recordPath: path.join(tmp, 'tunnel_child.json'),
      whichImpl: () => '/usr/bin/cloudflared',
      probeBinaryImpl: async () => 'cloudflared version 2025.2.0',
      probeUrlImpl: async () => ({ reachable: true, status: 200, latencyMs: 5 }),
      spawnImpl: (): TunnelProcessHandle => {
        const stderrCbs: Array<(line: string) => void> = []
        const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
        setTimeout(() => {
          for (const cb of stderrCbs) {
            cb('INF https://swift-cloud-9999.trycloudflare.com')
            cb('INF Registered tunnel connection connIndex=0')
          }
        }, 10)
        return {
          pid: 55555,
          onStderrLine: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          kill: () => {
            for (const cb of exitCbs) cb(0, 'SIGTERM')
          },
        }
      },
    })

    // The relay/tunnel routes are plugin-owned: assemble the net plugins the
    // way `cli.ts` does, injecting the fake tunnel supervisor for determinism.
    const { CoworkerPluginHost } = await import('@coworker/plugin-host')
    const { NET_RELAY_PLUGIN_ID, createNetRelayPlugin } = await import('@coworker/plugin-net-relay')
    const { NET_TUNNEL_PLUGIN_ID, createNetTunnelPlugin } =
      await import('@coworker/plugin-net-tunnel')
    const { createServerProvider } = await import('../src/plugins/index.js')
    const pluginDispatchers = new ServerPluginDispatchers({
      adminReservedOwners: [
        { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
        { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
      ],
    })
    const pluginHost = new CoworkerPluginHost({})
    pluginHost.register(
      createServerProvider({
        dispatchers: pluginDispatchers,
        dataDir: tmp,
        workspaceRoot: tmp,
        serverInfo: {
          identityName: () => 'test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )
    pluginHost.register(createNetRelayPlugin({ config: cfg, tokens }))
    pluginHost.register(
      createNetTunnelPlugin({
        config: cfg,
        port: 8123,
        dataDir: tmp,
        isCommunicationTokenExplicit: () => tokens.isExplicit,
        isSetupComplete: () => !runtime.state.setup_mode,
        createTunnelManager: () => tunnelManager,
      }),
    )
    await pluginHost.start()
    cleanups.push(async () => {
      await pluginHost.shutdown()
    })

    const relayClient = new RelayClient({ config: cfg })
    cleanups.push(async () => {
      await relayClient.stop()
      await tunnelManager.stop()
    })

    const app = createApp({
      config: cfg,
      runtime,
      tokens,
      adminToken: 'adm-secret',
      pluginHost,
      pluginDispatchers,
    })
    const authHeaders = { authorization: 'Bearer adm-secret' }

    // 1) Prerequisites block tunnel/connect until explicit communication token is set
    const preStatus = (await (
      await app.request('/api/admin/tunnel', { headers: authHeaders })
    ).json()) as {
      phase: string
      prerequisites: { communication_token: boolean; setup_complete: boolean }
      binary: { found: boolean }
    }
    expect(preStatus.phase).toBe('stopped')
    expect(preStatus.binary.found).toBe(true)
    expect(preStatus.prerequisites.communication_token).toBe(false)

    const blockedConnect = await app.request('/api/admin/tunnel/connect', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick' }),
    })
    expect(blockedConnect.status).toBe(409)

    const qrMissing = await app.request('/api/admin/tunnel/qr.png', { headers: authHeaders })
    expect(qrMissing.status).toBe(404)

    // 2) Enable explicit communication token, connect tunnel, verify live URL + QR + test + diagnostics + disconnect
    tokens.setPrimary(commToken, true)
    cfg.api.communicationToken = commToken
    const connectRes = await app.request('/api/admin/tunnel/connect', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick' }),
    })
    expect(connectRes.status).toBe(200)
    await expect.poll(() => tunnelManager.url).toBe('https://swift-cloud-9999.trycloudflare.com')

    const qrRes = await app.request('/api/admin/tunnel/qr.png', { headers: authHeaders })
    expect(qrRes.status).toBe(200)
    expect(qrRes.headers.get('content-type')).toBe('image/png')

    const testTunnelRes = (await (
      await app.request('/api/admin/tunnel/test', { method: 'POST', headers: authHeaders })
    ).json()) as { reachable: boolean; url: string }
    expect(testTunnelRes.reachable).toBe(true)
    expect(testTunnelRes.url).toBe('https://swift-cloud-9999.trycloudflare.com')

    const diagRes = (await (
      await app.request('/api/admin/diagnostics/tasks', { headers: authHeaders })
    ).json()) as { tasks: Array<{ name: string; done: boolean }> }
    expect(diagRes.tasks.some((t) => t.name === 'cloudflare-tunnel' && !t.done)).toBe(true)
    expect(diagRes.tasks.some((t) => t.name === 'relay-e2ee-client')).toBe(true)

    const delTunnelRes = await app.request('/api/admin/tunnel', {
      method: 'DELETE',
      headers: authHeaders,
    })
    expect(delTunnelRes.status).toBe(204)

    // 3) Relay status, token read, rotate-token (unpaired), test when disconnected -> 400
    const relaySnap = (await (
      await app.request('/api/admin/relay', { headers: authHeaders })
    ).json()) as { status: string; e2ee: boolean; enabled: boolean }
    expect(relaySnap.status).toBe('disabled')
    expect(relaySnap.e2ee).toBe(true)

    const relayTokenRes = (await (
      await app.request('/api/admin/relay/token', { headers: authHeaders })
    ).json()) as { communication_token: string }
    expect(relayTokenRes.communication_token).toBe(commToken)

    const rotateRes = (await (
      await app.request('/api/admin/relay/rotate-token', {
        method: 'POST',
        headers: authHeaders,
      })
    ).json()) as { communication_token: string; desktop_reconfiguration_required: boolean }
    expect(rotateRes.communication_token).toMatch(/^cwct_v1_/)
    expect(rotateRes.communication_token).not.toBe(commToken)
    expect(rotateRes.desktop_reconfiguration_required).toBe(true)

    const relayTestFail = await app.request('/api/admin/relay/test', {
      method: 'POST',
      headers: authHeaders,
    })
    expect(relayTestFail.status).toBe(502)
  })

  it('saves POST /messages base64 attachments with repaired PDF extensions instead of .bin', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-rest-attach-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0,
      setupMode: false,
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })
    const app = createApp({
      config: cfg,
      runtime,
      tokens: new CommunicationTokenRegistry({ primaryToken: 'tok', explicit: true }),
    })

    const pdfBytes = Buffer.from('%PDF-1.7\n%rest-test\n')
    const res = await app.request('/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender_id: 'desktop-user',
        content: 'please inspect',
        attachments: [
          {
            filename: 'opaque.bin',
            media_type: 'application/octet-stream',
            data: pdfBytes.toString('base64'),
          },
        ],
      }),
    })
    expect(res.status).toBe(200)
    const drained = runtime.inboxWatcher.getPending()
    expect(drained).toHaveLength(1)
    const att = drained[0]!.attachments![0]!
    expect(att.filename).toBe('opaque.pdf')
    expect(att.media_type).toBe('application/pdf')
    expect(att.saved_path.endsWith('_opaque.pdf')).toBe(true)
    expect(readFileSync(att.saved_path)).toEqual(pdfBytes)
  })

  it('populates /api/admin/model/catalog from PiAIProvider built-in catalogs', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-catalog-pi-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('opencode-go', 'deepseek-v4.1-flash')
    brain.registerProvider(
      createLLMProvider({
        name: 'opencode-go',
        type: 'opencode-go',
        apiKey: 'sk-test',
        defaultModel: 'deepseek-v4.1-flash',
      }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0,
      setupMode: false,
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })
    const app = createApp({
      config: cfg,
      runtime,
      tokens: new CommunicationTokenRegistry({ primaryToken: 'tok', explicit: true }),
      adminToken: 'adm-tok',
    })
    const catalogRes = await app.request('/api/admin/model/catalog', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(catalogRes.status).toBe(200)
    const body = (await catalogRes.json()) as {
      providers: Array<{
        name: string
        type: string
        error: string | null
        provider: string
        provider_type: string
        remote_error: string | null
        static_models: string[]
        capabilities: Record<string, { vision: boolean }>
      }>
    }
    const oc = body.providers.find((p) => p.name === 'opencode-go')
    // Both the Python/Web UI contract (name/type/error) and legacy TS fields are present
    expect(oc?.provider).toBe('opencode-go')
    expect(oc?.type).toBe('opencode-go')
    expect(oc?.provider_type).toBe('opencode-go')
    expect(oc?.error).toBeNull()
    expect(oc?.remote_error).toBeNull()
    expect(oc?.static_models).toContain('deepseek-v4.1-flash')
    expect(oc?.static_models).toContain('deepseek-v4-pro')
    expect(oc?.static_models).toContain('gpt-6-luna')
    expect(oc?.capabilities['deepseek-v4.1-flash']?.vision).toBe(true)
    expect(oc?.capabilities['deepseek-v4-pro']?.vision).toBe(false)

    const provRes = await app.request('/api/admin/model/providers', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(provRes.status).toBe(200)
    const provBody = (await provRes.json()) as {
      provider_types: Array<{ type: string; category: string; models: string[] }>
    }
    expect(provBody.provider_types.find((p) => p.type === 'google')?.category).toBe('featured')
    expect(provBody.provider_types.some((p) => p.type === 'openai_responses_compatible')).toBe(true)

    const bootRes = await app.request('/api/admin/bootstrap', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    const bootBody = (await bootRes.json()) as {
      providers: Array<{ type: string; default_model: string; models: string[] }>
    }
    expect(bootBody.providers.length).toBeGreaterThan(20)
    const bootOc = bootBody.providers.find((p) => p.type === 'opencode-go')
    expect(bootOc?.default_model).toBe('deepseek-v4.1-flash')
    expect(bootOc?.models).toContain('deepseek-v4-pro')

    const cfgRes = await app.request('/api/admin/config', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    const cfgBody = (await cfgRes.json()) as {
      provider_types: Array<{ type: string; models: string[] }>
    }
    expect(cfgBody.provider_types.length).toBeGreaterThan(20)
    expect(cfgBody.provider_types.every((p) => p.models.length === 0)).toBe(true)
  })

  it('exposes Python-compatible tree.nodes fields on /api/admin/memory/short-term and supports POST /api/admin/memory/backfill', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-spine-admin-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const logsDir = path.join(tmp, 'logs')
    const logPath = path.join(logsDir, 'interactions.jsonl')
    const logger = new InteractionLogger(logPath)
    logger.logMessageIn({ participant_id: 'u1', content: 'early message', source: 'rest' })
    const logStore = new InteractionLogStore(logsDir)

    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: 'Compressed spine node digest',
        toolCalls: [],
        stopReason: 'end_turn',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 40, output_tokens: 18 },
        reasoningContent: null,
      })),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0,
      setupMode: false,
      shortTermMaxTokens: 12000,
      treeSpineCapFraction: 0.3,
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })

    runtime.shortTerm.setTreeNodes([
      {
        id: 'node_1',
        level: 0,
        t_start: '2026-11-25T13:33:08.000Z',
        t_end: '2026-11-26T12:52:25.036Z',
        msg_count: 12,
        summary: '记忆脊柱摘要内容',
        token_estimate: 0,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
    ])

    const app = createApp({
      config: cfg,
      runtime,
      interactionLogStore: logStore,
      tokens: new CommunicationTokenRegistry({ primaryToken: 'tok', explicit: true }),
      adminToken: 'adm-tok',
    })

    const snapRes = await app.request('/api/admin/memory/short-term', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(snapRes.status).toBe(200)
    const snap = (await snapRes.json()) as {
      token_watermark: { estimated_short_term_tokens: number }
      stats: { tree_tokens: number; tree_node_count: number }
      tree: {
        nodes: Array<{
          t_start: string
          t_end: string
          msg_count: number
          token_estimate: number
          token_count_source: string
          raw_available: boolean
          children: unknown[]
        }>
      }
      backfill: { running: boolean; done: number; total: number }
    }
    expect(snap.stats.tree_node_count).toBe(1)
    expect(snap.tree.nodes[0]).toMatchObject({
      t_start: '2026-11-25T13:33:08.000Z',
      t_end: '2026-11-26T12:52:25.036Z',
      msg_count: 12,
      token_count_source: 'estimated',
      raw_available: true,
      children: [],
    })
    expect(snap.tree.nodes[0]!.token_estimate).toBeGreaterThan(0)
    expect(snap.stats.tree_tokens).toBe(snap.tree.nodes[0]!.token_estimate)
    expect(snap.token_watermark.estimated_short_term_tokens).toBeGreaterThanOrEqual(
      snap.stats.tree_tokens,
    )

    // 409 when backfill is already marked running
    runtime.shortTerm.backfillProgress = { running: true, done: 0, total: 1 }
    const busyRes = await app.request('/api/admin/memory/backfill', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(busyRes.status).toBe(409)
    runtime.shortTerm.backfillProgress = { running: false, done: 0, total: 0 }

    // 202 starts background backfill
    const okRes = await app.request('/api/admin/memory/backfill?max_leaves=8', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(okRes.status).toBe(202)
    expect(await okRes.json()).toEqual({ started: true })
  })

  it('supports POST /api/admin/restart confirmation, runtime.requestRestart() hook, and CLI --check validation', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-admin-restart-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      identityName: 'Coworker',
      idleSleepSeconds: 0,
      setupMode: false,
    })
    let restartHookFired = false
    runtime.setOnRestartRequested(() => {
      restartHookFired = true
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })

    const app = createApp({
      config: cfg,
      runtime,
      tokens: new CommunicationTokenRegistry({ primaryToken: 'tok', explicit: true }),
      adminToken: 'adm-tok',
    })

    const badConfirm = await app.request('/api/admin/restart', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ confirm_name: 'wrong-name' }),
    })
    expect(badConfirm.status).toBe(400)
    expect(restartHookFired).toBe(false)

    const okConfirm = await app.request('/api/admin/restart', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ confirm_name: 'Coworker' }),
    })
    expect(okConfirm.status).toBe(202)
    expect(await okConfirm.json()).toEqual({ accepted: true })

    for (let i = 0; i < 30 && !restartHookFired; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(restartHookFired).toBe(true)
    expect(runtime.state.restart_requested).toBe(true)

    // Run the CLI from source so the preflight is exercised even without a build.
    const srcCli = path.resolve(process.cwd(), 'packages/server/src/cli.ts')
    const checkRes = await runCliValidationCheck(srcCli, {
      COWORKER_DATA_DIR: tmp,
      NODE_OPTIONS: '--import tsx',
    })
    expect(checkRes.ok).toBe(true)
  })

  it('aligns restart strategy with Python: process.execve on POSIX and IPC supervisor on Windows', () => {
    expect(
      resolveRestartStrategy({ platform: 'linux', hasExecve: true, rawArgs: [], workerEnv: '' }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'execve' })
    expect(
      resolveRestartStrategy({ platform: 'darwin', hasExecve: true, rawArgs: [], workerEnv: '' }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'execve' })
    expect(
      resolveRestartStrategy({ platform: 'win32', hasExecve: true, rawArgs: [], workerEnv: '' }),
    ).toEqual({ useSupervisor: true, inPlaceStrategy: 'spawn' })
    expect(
      resolveRestartStrategy({ platform: 'linux', hasExecve: false, rawArgs: [], workerEnv: '' }),
    ).toEqual({ useSupervisor: true, inPlaceStrategy: 'spawn' })
    expect(
      resolveRestartStrategy({
        platform: 'win32',
        hasExecve: true,
        rawArgs: ['--check'],
        workerEnv: '',
      }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'spawn' })
    expect(
      resolveRestartStrategy({
        platform: 'win32',
        hasExecve: true,
        rawArgs: ['--no-supervisor'],
        workerEnv: '',
      }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'spawn' })
    expect(
      resolveRestartStrategy({ platform: 'win32', hasExecve: true, rawArgs: [], workerEnv: '1' }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'spawn' })
    expect(
      resolveRestartStrategy({
        platform: 'win32',
        hasExecve: true,
        rawArgs: [],
        workerEnv: '',
        hasParentPort: true,
      }),
    ).toEqual({ useSupervisor: false, inPlaceStrategy: 'spawn' })

    let execveCall: { file: string; args?: readonly string[]; env?: NodeJS.ProcessEnv } | null =
      null
    performInPlaceRestart({
      platform: 'linux',
      execPath: '/usr/bin/node',
      execArgv: ['--enable-source-maps'],
      argv: ['/usr/bin/node', '/app/cli.js', '--port', '8000'],
      env: { FOO: 'bar', COWORKER_INTERNAL_WORKER: '1' },
      execveFn: ((file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => {
        execveCall = { file, args, env }
      }) as unknown as (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never,
    })
    expect(execveCall).toEqual({
      file: '/usr/bin/node',
      args: ['/usr/bin/node', '--enable-source-maps', '/app/cli.js', '--port', '8000'],
      env: { FOO: 'bar', COWORKER_STARTUP_REASON: 'restart' },
    })

    let unrefCalled = false
    let spawnedArgs: readonly string[] = []
    performInPlaceRestart({
      platform: 'win32',
      execPath: 'C:\\node.exe',
      execArgv: [],
      argv: ['C:\\node.exe', 'C:\\cli.js'],
      env: { COWORKER_INTERNAL_WORKER: '1' },
      execveFn: (() => {
        throw new Error('must not call execve on win32')
      }) as unknown as (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never,
      spawnFn: ((_file: string, args: readonly string[]) => {
        spawnedArgs = args
        return {
          unref() {
            unrefCalled = true
          },
        }
      }) as unknown as typeof spawn,
    })
    expect(spawnedArgs).toEqual(['C:\\cli.js'])
    expect(unrefCalled).toBe(true)
  })

  it('reports startup_reason=restart in /api/admin/overview and bounds teardown steps cleanly', async () => {
    const okStep = await runTeardownStep('fast', async () => 'done', 500)
    expect(okStep).toBe(true)

    const slowStep = await runTeardownStep('hung', () => new Promise(() => {}), 25)
    expect(slowStep).toBe(false)

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-overview-restart-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      startupReason: 'restart',
      idleSleepSeconds: 0,
      setupMode: false,
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })

    const app = createApp({
      config: cfg,
      runtime,
      tokens: new CommunicationTokenRegistry({ primaryToken: 'tok', explicit: true }),
      adminToken: 'adm-tok',
    })
    const res = await app.request('/api/admin/overview', {
      headers: { authorization: 'Bearer adm-tok' },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: { startup_reason: string } }
    expect(body.status.startup_reason).toBe('restart')
  })

  it('aligns /profile, /status usage_stats, /sse/:id, communication tokens, model follow-main defaults, image preview, usage ranges, and POST /bootstrap', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-web-parity-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })

    const idDir = path.join(tmp, 'identity')
    mkdirSync(idDir, { recursive: true })
    writeFileSync(path.join(idDir, 'name.txt'), 'Lumen', 'utf8')
    writeFileSync(path.join(idDir, 'current_location.txt'), 'Taipei', 'utf8')
    writeFileSync(path.join(idDir, 'profile.md'), 'I am Lumen.', 'utf8')
    const logsDir = path.join(tmp, 'logs')
    const ilog = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    ilog.logMessageIn({ participant_id: 'u1', content: 'hi', source: 'rest' })

    const cfg = loadConfig({
      COWORKER_DATA_DIR: tmp,
      COWORKER_PROFILE: 'desktop',
      ADMIN__CONFIG_FILE: path.join(tmp, 'admin_config.json'),
    })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const usageStats = new UsageStatsStore(':memory:')
    usageStats.recordLlmCall({
      scope: 'main',
      provider: 'mock',
      model: 'm1',
      usage: { input_tokens: 100, output_tokens: 40, cached_tokens: 20, reasoning_tokens: 10 },
      durationMs: 1200,
    })
    usageStats.recordToolCall({ toolName: 'get_skill', isError: false, scope: 'main' })
    usageStats.recordSkillLoad({
      skillName: 'web-check',
      mode: 'explicit',
      isError: false,
      scope: 'main',
    })
    usageStats.recordBubbleOutcome({
      scope: 'bubble',
      status: 'done',
      cycles: 2,
      elapsedSeconds: 3.5,
      resumed: false,
      maxCyclesReached: false,
    })
    usageStats.recordCompression({
      trigger: 'admin',
      messagesCompressed: 8,
      durationMs: 450,
    })

    const ident = new Identity(idDir)
    ident.load()
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      identityName: ident.name,
      systemPromptBuilder: new SystemPromptBuilder({ identity: ident }),
      usageStats,
      idleSleepSeconds: 0,
      setupMode: false,
    })
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    runtime.shortTerm.append({
      role: 'user',
      content: [
        { type: 'text', text: 'check image' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: pngBase64 },
          _filename: 'dot.png',
        },
      ],
      source: 'rest',
    })
    cleanups.push(async () => {
      runtime.close()
      usageStats.close()
      await memory.close()
    })

    const streamHub = new StreamHub()
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'cwct_v1_primary_secret_token_123456',
      explicit: true,
      extraTokens: { cursor: 'cwct_v1_cursor_secret_token_654321' },
    })
    const app = createApp({
      config: cfg,
      runtime,
      tokens,
      streamHub,
      adminToken: 'adm-tok',
      resolvedDirs: { identityDir: idDir, logsDir },
    })
    const adminHeaders = { authorization: 'Bearer adm-tok' }
    const commHeaders = { authorization: 'Bearer cwct_v1_primary_secret_token_123456' }

    // 1. /profile and /status
    const profRes = await app.request('/profile', { headers: commHeaders })
    expect(profRes.status).toBe(200)
    const profBody = (await profRes.json()) as {
      name: string
      is_initialized: boolean
      current_location: string
      earliest_log_ts: string | null
      readme: string | null
    }
    expect(profBody.name).toBe('Lumen')
    expect(profBody.is_initialized).toBe(true)
    expect(profBody.current_location).toBe('Taipei')
    expect(profBody.earliest_log_ts).toBeTruthy()
    expect(profBody.readme).toBe('I am Lumen.')

    const statusRes = await app.request('/status', { headers: commHeaders })
    expect(statusRes.status).toBe(200)
    const statusBody = (await statusRes.json()) as {
      identity?: { name?: string }
      usage_stats?: { today: { llm_calls: number } }
    }
    expect(statusBody.identity?.name).toBe('Lumen')
    expect(statusBody.usage_stats?.today.llm_calls).toBe(1)

    // 2. /sse/:participant_id auth & push
    const unauthSse = await app.request('/sse/w:client1')
    expect(unauthSse.status).toBe(401)
    const sseAc = new AbortController()
    const sseRes = await app.request('/sse/w:client1', {
      headers: commHeaders,
      signal: sseAc.signal,
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    const firstChunk = dec.decode((await reader.read()).value)
    expect(firstChunk).toContain(': connected')
    expect(
      streamHub.send('w:client1', {
        type: 'chat.reply',
        content: 'hello via sse',
        extra: { bubble: { id: 'bbl_1', kind: 'reply', phase: null, resumed: false } },
      }),
    ).toBe(true)
    const pushedChunk = dec.decode((await reader.read()).value)
    expect(pushedChunk).toContain('hello via sse')
    expect(pushedChunk).toContain('"message":"hello via sse"')
    sseAc.abort()
    await reader.cancel().catch(() => {})

    // 3. /api/admin/communication-token & /communication-tokens/:name
    const tokRes = await app.request('/api/admin/communication-token', { headers: adminHeaders })
    expect(tokRes.status).toBe(200)
    expect(await tokRes.json()).toEqual({
      communication_token: 'cwct_v1_primary_secret_token_123456',
      source: 'api.communication_token',
      explicit: true,
    })
    const extraRes = await app.request('/api/admin/communication-tokens/cursor', {
      headers: adminHeaders,
    })
    expect(extraRes.status).toBe(200)
    expect(await extraRes.json()).toEqual({
      name: 'cursor',
      communication_token: 'cwct_v1_cursor_secret_token_654321',
      participant_id: 'openai:cursor',
    })
    expect(
      (await app.request('/api/admin/communication-tokens/missing', { headers: adminHeaders }))
        .status,
    ).toBe(404)
    expect(
      (await app.request('/api/admin/communication-tokens/api', { headers: adminHeaders })).status,
    ).toBe(400)

    // 4. /api/admin/model returns empty strings when mem0/summary/vision unset
    const modelRes = (await (
      await app.request('/api/admin/model', { headers: adminHeaders })
    ).json()) as {
      summary: { provider: string; model: string; thinking: boolean; thinking_effort: string }
      vision: { provider: string; model: string; enabled: boolean }
      mem0: { provider: string; model: string; thinking: boolean }
    }
    expect(modelRes.summary).toEqual({
      provider: '',
      model: '',
      thinking: false,
      thinking_effort: '',
    })
    expect(modelRes.vision.provider).toBe('')
    expect(modelRes.vision.enabled).toBe(false)
    expect(modelRes.mem0).toMatchObject({ provider: '', model: '', thinking: false })

    // 5. Short-term image sanitization + binary content endpoint
    const stRes = (await (
      await app.request('/api/admin/memory/short-term', { headers: adminHeaders })
    ).json()) as {
      messages: Array<{ content: Array<{ type: string; preview_url?: string; source?: unknown }> }>
    }
    const imgBlock = stRes.messages[0]?.content[1]
    expect(imgBlock?.type).toBe('image')
    expect(imgBlock?.preview_url).toBe('/api/admin/memory/short-term/messages/0/content/1')
    expect(imgBlock?.source).toBeUndefined()

    const imgBytesRes = await app.request('/api/admin/memory/short-term/messages/0/content/1', {
      headers: adminHeaders,
    })
    expect(imgBytesRes.status).toBe(200)
    expect(imgBytesRes.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await imgBytesRes.arrayBuffer())).toEqual(Buffer.from(pngBase64, 'base64'))
    expect(
      (
        await app.request('/api/admin/memory/short-term/messages/0/content/0', {
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404)

    // 6. /api/admin/usage with range query, intraday, skills, bubbles, compressions
    const d = new Date()
    const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const usageRes = await app.request(
      `/api/admin/usage?start_date=${todayStr}&end_date=${todayStr}`,
      { headers: adminHeaders },
    )
    expect(usageRes.status).toBe(200)
    const usageBody = (await usageRes.json()) as {
      today: {
        llm_calls: number
        thinking_calls: number
        bubble_runs: number
        bubble_done: number
        memory_compressions: number
        messages_compressed: number
        skill_load_attempts: number
        skills: Record<string, { explicit_attempts: number; explicit_successes: number }>
      }
      today_intraday: Array<{ start_time: string; by_scope: Record<string, unknown> }>
      daily: Array<{ date: string; by_scope: Record<string, unknown> }>
      selected_range?: {
        start_date: string
        end_date: string
        stats: { llm_calls: number }
        intraday?: Array<unknown>
      }
    }
    expect(usageBody.today.llm_calls).toBe(1)
    expect(usageBody.today.thinking_calls).toBe(1)
    expect(usageBody.today.bubble_runs).toBe(1)
    expect(usageBody.today.bubble_done).toBe(1)
    expect(usageBody.today.memory_compressions).toBe(1)
    expect(usageBody.today.messages_compressed).toBe(8)
    expect(usageBody.today.skill_load_attempts).toBe(1)
    expect(usageBody.today.skills['web-check']?.explicit_successes).toBe(1)
    expect(usageBody.today_intraday).toHaveLength(24)
    expect(usageBody.daily[usageBody.daily.length - 1]?.by_scope['main']).toBeDefined()
    expect(usageBody.selected_range?.start_date).toBe(todayStr)
    expect(usageBody.selected_range?.intraday).toHaveLength(24)

    const badRange = await app.request(
      '/api/admin/usage?start_date=2026-11-28&end_date=2026-11-27',
      {
        headers: adminHeaders,
      },
    )
    expect(badRange.status).toBe(422)

    // 7. POST /api/admin/bootstrap returns 409 when already initialized
    const alreadyBootRes = await app.request('/api/admin/bootstrap', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        provider_type: 'openai',
        model: 'gpt-4o-mini',
        api_key: 'sk-test',
      }),
    })
    expect(alreadyBootRes.status).toBe(409)

    // POST /api/admin/bootstrap in setup mode persists overrides + identity
    const setupTmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-bootstrap-post-'))
    cleanups.push(async () => {
      rmSync(setupTmp, { recursive: true, force: true })
    })
    const setupCfg = loadConfig({
      COWORKER_DATA_DIR: setupTmp,
      COWORKER_PROFILE: 'desktop',
      ADMIN__CONFIG_FILE: path.join(setupTmp, 'admin_config.json'),
    })
    const setupBrain = new Brain('', '')
    let restartTriggered = false
    const setupRuntime = new AgentRuntime({
      brain: setupBrain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(setupTmp, 'identity')),
      }),
      setupMode: true,
      onRestartRequested: () => {
        restartTriggered = true
      },
    })
    cleanups.push(async () => {
      setupRuntime.close()
    })
    const setupApp = createApp({
      config: setupCfg,
      runtime: setupRuntime,
      tokens: new CommunicationTokenRegistry(),
      adminToken: 'adm-setup',
    })
    const bootGet = (await (
      await setupApp.request('/api/admin/bootstrap', {
        headers: { authorization: 'Bearer adm-setup' },
      })
    ).json()) as {
      required: boolean
      defaults: {
        configuration: { llm?: Record<string, unknown> }
        secret_status: Record<string, unknown>
      }
    }
    expect(bootGet.required).toBe(true)
    expect(bootGet.defaults.configuration.llm).toBeDefined()

    const bootPost = await setupApp.request('/api/admin/bootstrap', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-setup', 'content-type': 'application/json' },
      body: JSON.stringify({
        provider_type: 'openai',
        model: 'gpt-4o-mini',
        api_key: 'sk-bootstrap-secret',
        coworker_name: 'Nova',
        configuration: { agent: { passive_mode: true } },
      }),
    })
    expect(bootPost.status).toBe(202)
    expect(setupRuntime.identity.name).toBe('Nova')
    const savedOverrides = JSON.parse(readFileSync(setupCfg.admin.configFile, 'utf8')) as {
      llm?: { default_provider?: string; managed_providers?: Array<{ api_key?: string }> }
      agent?: { passive_mode?: boolean }
    }
    expect(savedOverrides.llm?.default_provider).toBe('openai')
    expect(savedOverrides.llm?.managed_providers?.[0]?.api_key).toBe('sk-bootstrap-secret')
    expect(savedOverrides.agent?.passive_mode).toBe(true)
    await new Promise((r) => setTimeout(r, 600))
    expect(restartTriggered).toBe(true)
  })

  it('preserves api.communication_token, tunnel, and relay overrides across unrelated admin patches', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-preserve-overrides-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify(
        {
          admin: { token: 'adm-preserve-tok' },
          api: { communication_token: 'cwct_v1_persisted_comm_token_12345' },
          llm: {
            openai_api_key: 'sk-test-oa',
            default_provider: 'openai',
            default_model: 'gpt-4o-mini',
          },
          tunnel: {
            mode: 'named',
            public_url: 'https://coworker.example.com',
            token: 'cf-tunnel-secret-token',
          },
          relay: {
            enabled: false,
            url: 'https://relay.example.com',
            instance_id: 'cw_testinstance1234',
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir })
    const booted = await createRuntimeFromConfig(config)
    cleanups.push(async () => {
      await booted.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      alarms: booted.alarms,
      bubbles: booted.bubbles,
      subconscious: booted.subconscious,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      auditStore: booted.auditStore,
      trafficStore: booted.trafficStore,
      interactionLogStore: booted.interactionLogStore,
      eventCollector: booted.eventCollector,
      workspaceRoot: booted.workspaceRoot,
      adminToken: booted.adminToken,
      resolvedDirs: booted.resolvedDirs,
      pluginSectionBridges: createPluginSectionBridges(config),
    })
    const adminHeaders = { authorization: 'Bearer adm-preserve-tok' }

    const initialTunnel = (await (
      await app.request('/api/admin/tunnel', { headers: adminHeaders })
    ).json()) as { prerequisites: { communication_token: boolean; setup_complete: boolean } }
    expect(initialTunnel.prerequisites).toEqual({
      communication_token: true,
      setup_complete: true,
    })

    const patchRes = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: { agent: { idle_sleep_seconds: 15 } } }),
    })
    expect(patchRes.status).toBe(200)

    const diskAfterPatch = JSON.parse(
      readFileSync(path.join(dataDir, 'admin_config.json'), 'utf8'),
    ) as {
      api?: { communication_token?: string }
      tunnel?: { mode?: string; public_url?: string; token?: string }
      relay?: { url?: string; instance_id?: string }
      agent?: { idle_sleep_seconds?: number }
    }
    expect(diskAfterPatch.agent?.idle_sleep_seconds).toBe(15)
    expect(diskAfterPatch.api?.communication_token).toBe('cwct_v1_persisted_comm_token_12345')
    expect(diskAfterPatch.tunnel).toMatchObject({
      mode: 'named',
      public_url: 'https://coworker.example.com',
      token: 'cf-tunnel-secret-token',
    })
    expect(diskAfterPatch.relay).toMatchObject({
      url: 'https://relay.example.com',
      instance_id: 'cw_testinstance1234',
    })

    const tunnelAfter = (await (
      await app.request('/api/admin/tunnel', { headers: adminHeaders })
    ).json()) as { prerequisites: { communication_token: boolean; setup_complete: boolean } }
    expect(tunnelAfter.prerequisites.communication_token).toBe(true)

    const tokAfter = (await (
      await app.request('/api/admin/communication-token', { headers: adminHeaders })
    ).json()) as { communication_token: string; source: string; explicit: boolean }
    expect(tokAfter).toEqual({
      communication_token: 'cwct_v1_persisted_comm_token_12345',
      source: 'api.communication_token',
      explicit: true,
    })

    const cfgAfter = (await (
      await app.request('/api/admin/config', { headers: adminHeaders })
    ).json()) as { secret_status: Record<string, { configured: boolean; last4: string }> }
    expect(cfgAfter.secret_status['api.communication_token']?.configured).toBe(true)
    expect(cfgAfter.secret_status['tunnel.token']?.configured).toBe(true)

    const clearRes = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ clear_overrides: ['api.communication_token'] }),
    })
    expect(clearRes.status).toBe(200)

    const tokCleared = (await (
      await app.request('/api/admin/communication-token', { headers: adminHeaders })
    ).json()) as { communication_token: string; source: string; explicit: boolean }
    expect(tokCleared).toEqual({
      communication_token: 'adm-preserve-tok',
      source: 'admin.token',
      explicit: false,
    })

    const tunnelCleared = (await (
      await app.request('/api/admin/tunnel', { headers: adminHeaders })
    ).json()) as { prerequisites: { communication_token: boolean } }
    expect(tunnelCleared.prerequisites.communication_token).toBe(false)
  })

  it('settles orphaned historical thinking_start/tool_call on /logs/stream replay and live pause interruption', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-log-settle-'))
    const logsDir = path.join(tmp, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    logger.logThinkingStart(0, true, 'high')
    logger.logLlmResponse({
      reasoning_content: null,
      content: '',
      tool_calls: [{ id: 'call_stale_sleep', name: 'sleep', arguments: { seconds: 600 } }],
      stop_reason: 'tool_use',
      model: 'm1',
      usage: {},
      provider: 'mock',
    })
    logger.logToolCall('call_stale_sleep', 'sleep', { seconds: 600 })
    logger.logThinkingStart(1, true, 'high')

    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()

    let notifyThinkEntered: (() => void) | null = null
    const enteredThinkPromise = new Promise<void>((resolve) => {
      notifyThinkEntered = resolve
    })
    const brain = new Brain('custom', 'hang-model')
    brain.registerProvider({
      name: 'custom',
      type: 'custom',
      defaultModel: 'hang-model',
      listModels: () => ['hang-model'],
      canUseVision: () => false,
      canUseTools: () => true,
      complete: (req) =>
        new Promise((_resolve, reject) => {
          notifyThinkEntered?.()
          if (req.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'))
            return
          }
          req.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        }),
    })

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
      }),
      interactionLog: logger,
      passiveMode: false,
      idleSleepSeconds: 0.05,
    })
    const interactionLogStore = new InteractionLogStore(logsDir)
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: tmp })
    const app = createApp({
      config,
      runtime,
      tokens: new CommunicationTokenRegistry(),
      interactionLogStore,
      resolvedDirs: { logsDir },
    })

    cleanups.push(async () => {
      await runtime.stopLoop()
      runtime.close()
      await memory.close()
      rmSync(tmp, { recursive: true, force: true })
    })

    // 1. Replay when runtime is idle: orphaned thinking_start + orphaned sleep tool_call are settled
    const replayAc = new AbortController()
    const replayRes = await app.request('/logs/stream?history_limit=20', {
      signal: replayAc.signal,
    })
    expect(replayRes.status).toBe(200)
    const replayReader = replayRes.body!.getReader()
    const dec = new TextDecoder()
    let rawReplay = ''
    for (let i = 0; i < 20; i += 1) {
      const { value, done } = await replayReader.read()
      if (done) break
      rawReplay += dec.decode(value)
      if (
        rawReplay.includes('"type":"tool_result"') &&
        rawReplay.lastIndexOf('"type":"llm_response"') >
          rawReplay.lastIndexOf('"type":"thinking_start"')
      ) {
        break
      }
    }
    replayAc.abort()
    await replayReader.cancel().catch(() => {})

    const replayedEvents = rawReplay
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map(
        (line) =>
          JSON.parse(line.slice(5).trim()) as {
            type: string
            id?: string
            name?: string
            is_error?: boolean
          },
      )
    const lastThinkIdx = replayedEvents.map((e) => e.type).lastIndexOf('thinking_start')
    const lastLlmIdx = replayedEvents.map((e) => e.type).lastIndexOf('llm_response')
    expect(lastThinkIdx).toBeGreaterThanOrEqual(0)
    expect(lastLlmIdx).toBeGreaterThan(lastThinkIdx)
    expect(
      replayedEvents.some(
        (e) =>
          e.type === 'tool_result' &&
          e.id === 'call_stale_sleep' &&
          e.name === 'sleep' &&
          e.is_error === false,
      ),
    ).toBe(true)

    // 2. Live interruption: pause() mid-brain.think() pushes closing llm_response to active SSE subscriber
    const liveAc = new AbortController()
    const liveRes = await app.request('/logs/stream?history_limit=0', {
      signal: liveAc.signal,
    })
    expect(liveRes.status).toBe(200)
    const liveReader = liveRes.body!.getReader()

    runtime.startLoop()
    await enteredThinkPromise
    expect(runtime.isThinking).toBe(true)
    runtime.pause()

    let rawLive = ''
    for (let i = 0; i < 12; i += 1) {
      const { value, done } = await liveReader.read()
      if (done) break
      rawLive += dec.decode(value)
      if (rawLive.includes('"type":"llm_response"')) break
    }
    liveAc.abort()
    await liveReader.cancel().catch(() => {})

    const liveEvents = rawLive
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5).trim()) as { type: string })
    const liveThinkIdx = liveEvents.map((e) => e.type).lastIndexOf('thinking_start')
    const liveLlmIdx = liveEvents.map((e) => e.type).lastIndexOf('llm_response')
    expect(liveThinkIdx).toBeGreaterThanOrEqual(0)
    expect(liveLlmIdx).toBeGreaterThan(liveThinkIdx)
    expect(runtime.isThinking).toBe(false)
  })

  it('base64-encodes StreamChannelAdapter outbound file attachments relative to workspaceRoot', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-stream-att-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })
    const sendDir = path.join(tmp, '.coworker', 'scratch', 'send')
    mkdirSync(sendDir, { recursive: true })
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    writeFileSync(path.join(sendDir, 'channel-test.png'), pngBytes)

    const hub = new StreamHub()
    const received: Array<Record<string, unknown>> = []
    // `registerSse` only returns null for a participant that already has a live stream.
    const unsub = hub.registerSse('w:demo', (payload) => {
      received.push(payload as unknown as Record<string, unknown>)
    })!
    const adapter = new StreamChannelAdapter(hub, tmp)

    await adapter.send({
      participant_id: 'w:demo',
      content: 'image attached',
      attachments: [
        {
          type: 'image',
          path: '.coworker/scratch/send/channel-test.png',
          filename: 'channel-test.png',
        },
      ],
    })
    unsub()

    expect(received).toHaveLength(1)
    expect(received[0]?.['attachments']).toEqual([
      {
        filename: 'channel-test.png',
        media_type: 'image/png',
        data: pngBytes.toString('base64'),
      },
    ])

    expect(() => encodeStreamAttachments([{ type: 'file', path: 'missing.txt' }], tmp)).toThrow(
      /missing\.txt/,
    )
    expect(() =>
      encodeStreamAttachments(
        Array.from({ length: 6 }, () => ({ path: '.coworker/scratch/send/channel-test.png' })),
        tmp,
      ),
    ).toThrow(/5/)
  })

  it('keeps --check read-only so passive_mode resumes immediately after restart_self without consuming pending recovery or env_snapshot', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-passive-restart-'))
    const prevMockEnv = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    cleanups.push(async () => {
      if (prevMockEnv === undefined) {
        delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      } else {
        process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMockEnv
      }
      rmSync(tmp, { recursive: true, force: true })
    })

    mkdirSync(path.join(tmp, 'memory'), { recursive: true })
    writeFileSync(
      path.join(tmp, 'admin_config.json'),
      JSON.stringify({ agent: { passive_mode: true } }, null, 2),
      'utf8',
    )
    const initialEnvSnap = JSON.stringify(
      {
        runtime_version: process.version,
        runtime_executable: process.execPath,
        os: `${os.type()} ${os.release()}`,
        machine: os.arch(),
        cwd: process.cwd(),
        git_commit: '0000000',
        runtime_locale: 'zh-CN',
      },
      null,
      2,
    )
    const envSnapPath = path.join(tmp, 'memory', 'env_snapshot.json')
    writeFileSync(envSnapPath, initialEnvSnap, 'utf8')

    const stmDbPath = path.join(tmp, 'memory', 'short_term_snapshot.json')
    const seedStm = new ShortTermMemory(stmDbPath)
    seedStm.append({ role: 'user', content: '请重启并在重启后继续报告结果', source: 'weixin' })
    seedStm.append({
      role: 'assistant',
      content: '',
      stop_reason: 'tool_use',
      tool_calls: [
        {
          id: 'call_restart_1',
          type: 'function',
          function: { name: 'restart_self', arguments: '{}' },
        },
      ],
    })
    seedStm.close()

    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const cfg = loadConfig({
      COWORKER_DATA_DIR: tmp,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
    })

    const inProcCheck = runConfigCheck(cfg)
    expect(inProcCheck.profile).toBe('desktop')
    expect(inProcCheck.providers).toContain('mock')

    const srcCli = path.resolve(process.cwd(), 'packages/server/src/cli.ts')
    const checkRes = await runCliValidationCheck(srcCli, {
      COWORKER_DATA_DIR: tmp,
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      NODE_OPTIONS: '--import tsx',
    })
    expect(checkRes.ok).toBe(true)

    // Preflight --check must leave short_term_snapshot.json, interactions.jsonl, and env_snapshot.json untouched
    const inspectAfterCheck = new ShortTermMemory(stmDbPath)
    expect(inspectAfterCheck.all()).toHaveLength(2)
    expect(inspectAfterCheck.all().at(-1)?.role).toBe('assistant')
    inspectAfterCheck.close()
    expect(existsSync(path.join(tmp, 'logs', 'interactions.jsonl'))).toBe(false)
    expect(readFileSync(envSnapPath, 'utf8')).toBe(initialEnvSnap)

    // Real restarted worker picks up the dangling restart_self tool call and resumes immediately in passive_mode
    const rt1 = await createRuntimeFromConfig(cfg, { startupReason: 'restart' })
    try {
      expect(rt1.runtime.recoveredFromRestartTool).toBe(true)
      expect(rt1.runtime.startupReason).toBe('restart')
      expect(rt1.runtime.state.passive_mode).toBe(true)

      const ilogText = readFileSync(path.join(tmp, 'logs', 'interactions.jsonl'), 'utf8')
      expect(ilogText).toContain('"type":"tool_result"')
      expect(ilogText).toContain('"id":"call_restart_1"')
      expect(ilogText).toContain('"name":"restart_self"')

      let thinkCalls1 = 0
      rt1.runtime.brain.upsertProvider(
        new MockLLMProvider('mock', 'mock-model', () => {
          thinkCalls1 += 1
          return '已重启完成，继续处理当前任务。'
        }),
      )

      rt1.runtime.startLoop()
      for (let i = 0; i < 80 && thinkCalls1 < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(thinkCalls1).toBeGreaterThanOrEqual(1)
    } finally {
      await rt1.runtime.stopLoop()
      await rt1.close()
    }

    // Subsequent admin/cold restart with no pending restart_self stays asleep in passive_mode
    const rt2 = await createRuntimeFromConfig(cfg, { startupReason: 'restart' })
    try {
      expect(rt2.runtime.recoveredFromRestartTool).toBe(false)
      expect(rt2.runtime.state.passive_mode).toBe(true)

      let thinkCalls2 = 0
      rt2.runtime.brain.upsertProvider(
        new MockLLMProvider('mock', 'mock-model', () => {
          thinkCalls2 += 1
          return 'unexpected wake'
        }),
      )

      rt2.runtime.startLoop()
      for (let i = 0; i < 40 && !rt2.runtime.state.is_sleeping; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
      }
      await new Promise((r) => setTimeout(r, 100))
      expect(rt2.runtime.state.is_sleeping).toBe(true)
      expect(thinkCalls2).toBe(0)
    } finally {
      await rt2.runtime.stopLoop()
      await rt2.close()
    }
  })

  it('routes Desktop Bridge envelopes via POST /messages, tracks StreamChannelAdapter connections/request_id, and exposes root /backfill_tree & /backups routes', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-desktop-routes-'))
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })

    const cfg = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'Restored summary OK'))
    const logDir = path.join(tmp, 'logs')
    const interactionLog = new InteractionLogger(path.join(logDir, 'interactions.jsonl'))
    interactionLog.logMessageIn({
      participant_id: 'u1',
      content: 'early history',
      source: 'telegram',
    })
    const logStore = new InteractionLogStore(logDir)

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'id')),
      }),
      idleSleepSeconds: 0,
      setupMode: false,
      backupDir: path.join(tmp, 'backups'),
    })
    cleanups.push(async () => {
      runtime.close()
      await memory.close()
    })

    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'comm-secret-1',
      explicit: true,
    })
    const streamHub = new StreamHub({
      registrationsPath: path.join(tmp, 'communicate_registrations.json'),
    })
    const { DesktopRegistry, DesktopDispatcher } = await import('@coworker/channels')
    const desktopRegistry = new DesktopRegistry(runtime.shortTerm, path.join(tmp, 'desktop'))
    const desktopDispatcher = new DesktopDispatcher(desktopRegistry)
    streamHub.onConnectionsChange((ids) => desktopRegistry.updateConnections(ids))
    const channels = new ChannelRegistry()
    const streamAdapter = new StreamChannelAdapter(streamHub, tmp, desktopRegistry, channels)
    channels.registerDescriptor(streamChannelDescriptor, streamAdapter, { trustTier: 'builtin' })
    // The unified registry gate needs the inbound destination wired.
    await channels.startAll((msg) => {
      runtime.enqueue({
        sender_id: msg.participant_id,
        content: msg.content,
        conversation_id: msg.conversation_id,
        source: msg.source ?? msg.channel,
        attachments: msg.attachments,
      })
    })

    const app = createApp({
      config: cfg,
      runtime,
      tokens,
      streamHub,
      desktopRegistry,
      desktopDispatcher,
      channels,
      interactionLogStore: logStore,
      adminToken: 'admin-secret',
    })

    const enqueued: Array<{
      sender_id: string
      content: string
      source?: string
      attachments?: unknown[]
    }> = []
    const origEnqueue = runtime.enqueue.bind(runtime)
    runtime.enqueue = (evt) => {
      enqueued.push({
        sender_id: evt.sender_id,
        content: evt.content,
        source: evt.source,
        attachments: evt.attachments,
      })
      return origEnqueue(evt)
    }

    const desktopPid = 'coworker-desktop:desk-1:claude:cw:s1'
    const authHeaders = {
      authorization: 'Bearer comm-secret-1',
      'content-type': 'application/json',
    }

    // 1. Desktop actor snapshot -> consumed (no agent wake), populates system_managed pin
    const snapRes = await app.request('/messages', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sender_id: desktopPid,
        protocol_version: 1,
        message_id: 'm-snap-1',
        type: 'desktop.actor.snapshot',
        payload: {
          desktop_id: 'desk-1',
          actor_id: 'claude',
          display_name: 'Desk One',
          projects: [],
        },
      }),
    })
    expect(snapRes.status).toBe(200)
    expect(await snapRes.json()).toEqual({
      message_id: 'm-snap-1',
      accepted: true,
      duplicate: false,
    })
    expect(enqueued).toHaveLength(0)
    expect(
      runtime.shortTerm.listPinned().some((p) => p.pin_id === 'coworker_desktop_registry'),
    ).toBe(true)

    // StreamChannelAdapter lists desktop actor under channel='desktop'
    const listed = streamAdapter.listConnections()
    expect(
      listed.some(
        (c) =>
          c.participant_id === desktopPid &&
          c.channel === 'desktop' &&
          c.kind === 'desktop:actor:claude',
      ),
    ).toBe(true)

    // 2. Desktop approval request -> enqueues rendered communicate template
    const appRes = await app.request('/messages', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sender_id: desktopPid,
        protocol_version: 1,
        message_id: 'm-app-1',
        conversation_id: 'conv-1',
        type: 'desktop.approval.requested',
        payload: {
          actor_id: 'claude',
          request_id: 'req-42',
          tool_name: 'Bash',
          input: { command: 'ls' },
        },
      }),
    })
    expect(appRes.status).toBe(200)
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]!.content).toContain('"request_id":"req-42"')

    // 3. Thread event with nested attachment
    const threadRes = await app.request('/messages', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sender_id: desktopPid,
        protocol_version: 1,
        message_id: 'm-thread-1',
        type: 'desktop.thread.event',
        payload: {
          message: 'check log',
          attachments: [
            {
              filename: 'note.txt',
              media_type: 'text/plain',
              data: Buffer.from('hi').toString('base64'),
            },
          ],
        },
      }),
    })
    expect(threadRes.status).toBe(200)
    expect(enqueued).toHaveLength(2)
    expect(enqueued[1]!.content).toBe('check log')
    expect(enqueued[1]!.attachments).toHaveLength(1)

    // 4. Outbound StreamChannelAdapter.send to desktop injects request_id and returns desktop_sent
    const sentFrames: string[] = []
    const closeSse = streamHub.registerSse(desktopPid, (p) => sentFrames.push(JSON.stringify(p)))!
    try {
      const sendMsg = await streamAdapter.send({
        participant_id: desktopPid,
        conversation_id: 'conv-1',
        content: 'approve',
        extra: { operation: 'resolve_request' },
      })
      expect(sendMsg).toContain('request_id=req_')
      expect(sendMsg).toContain('conv-1')
      expect(sentFrames).toHaveLength(1)
      expect(sentFrames[0]).toContain('"request_id":"req_')
    } finally {
      closeSse()
    }

    // 5. Root /backfill_tree and /backups routes
    const bfGet1 = await app.request('/backfill_tree')
    expect(bfGet1.status).toBe(200)
    expect(await bfGet1.json()).toEqual({ running: false, done: 0, total: 0 })

    const bfPost = await app.request('/backfill_tree', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ max_leaves: 4 }),
    })
    expect(bfPost.status).toBe(200)
    expect(await bfPost.json()).toMatchObject({ status: 'started', max_leaves: 4 })
    for (let i = 0; i < 40 && runtime.shortTerm.backfillProgress.running; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const backupDir = path.join(tmp, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const bName = 'emergency_backup_20261127_100000.json'
    writeFileSync(
      path.join(backupDir, bName),
      JSON.stringify({ primary: [{ role: 'user', content: 'saved msg' }] }),
      'utf8',
    )

    const bList = await app.request('/backups')
    expect(bList.status).toBe(200)
    expect(await bList.json()).toMatchObject({
      backups: [{ filename: bName, timestamp: '2026-11-27T10:00:00', message_count: 1 }],
    })

    const bRestoreFull = await app.request('/backups/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: bName, mode: 'full' }),
    })
    expect(bRestoreFull.status).toBe(200)
    expect(await bRestoreFull.json()).toMatchObject({
      status: 'restored',
      mode: 'full',
      message_count: 1,
    })

    const bRestoreSum = await app.request('/backups/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: bName, mode: 'summarize' }),
    })
    expect(bRestoreSum.status).toBe(200)
    expect(await bRestoreSum.json()).toMatchObject({
      status: 'restored',
      mode: 'summarize',
      message_count: 1,
    })
  })

  it('reports an online memory-tree backfill: its outcome at info, a failure at error with its cause', async () => {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    const start = () =>
      app.request('/backfill_tree', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ max_leaves: 4 }),
      })
    const settled = async () => {
      expect(await waitFor(() => !harness.runtime.shortTerm.backfillProgress.running, 5_000)).toBe(
        true,
      )
    }
    // What the route itself logged, without the clock prefix; the level label is
    // padded to eight characters.
    const logged = () =>
      consoleLines
        .filter((line) => line.includes(' | [server.app] '))
        .map((line) => line.replace(/^\d{2}:\d{2}:\d{2} \| /, ''))
    const failing = vi.spyOn(harness.runtime.shortTerm, 'backfillTreeOnline')
    try {
      // Nothing to rebuild from still ends in the completion notice.
      expect((await start()).status).toBe(200)
      await settled()
      expect(logged()).toContain(
        `${'INFO'.padEnd(8)} | [server.app] ${tr('notification.backfill_empty')}`,
      )

      // A rebuild that throws is one error line, carrying the error as its cause.
      consoleLines.length = 0
      failing.mockRejectedValue(new Error('log shard unreadable'))
      expect((await start()).status).toBe(200)
      await settled()
      expect(logged()).toEqual([
        `${'ERROR'.padEnd(8)} | [server.app] Memory tree backfill failed: log shard unreadable`,
      ])
    } finally {
      failing.mockRestore()
      resetLogging()
    }
  })

  it('updates live progress placeholders with the restarting notice when restart_self triggers teardown', async () => {
    vi.stubEnv('COWORKER_ENABLE_MOCK_PROVIDER', '1')
    try {
      for (const [locale, expectedRestartNotice, expectedShutdownNotice] of [
        ['zh-CN', '当前正在重启，稍后用新消息回你', '这条我还在处理，稍后用新消息回你'],
        [
          'en',
          "Restarting now; I'll reply in a new message",
          "Still working on this; I'll reply in a new message",
        ],
      ] as const) {
        const tmp = mkdtempSync(path.join(os.tmpdir(), `coworker-restart-placeholder-${locale}-`))
        cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
        const cfg = loadConfig({
          COWORKER_DATA_DIR: tmp,
          COWORKER_PROFILE: 'desktop',
          COWORKER_ENABLE_MOCK_PROVIDER: '1',
          AGENT__CHANNEL_PROGRESS_ENABLED: 'true',
          MEMORY__BACKEND: 'file',
        })

        // 1) Agent invokes `restart_self`: teardown closes the placeholder with the restarting notice.
        let restartRequestedCount = 0
        const booted = await createRuntimeFromConfig(cfg, {
          onRestartRequested: () => {
            restartRequestedCount += 1
          },
        })
        const closedOnRestart: string[] = []
        const makeProbeAdapter = (closed: string[]): ContractChannelAdapter => ({
          async start() {},
          async stop() {},
          async send() {},
          status: () => ({ name: 'probe', running: true, health: 'healthy' }),
          capabilitiesFor: () => ({
            conversation_id: true,
            attachments: false,
            extra: false,
            progress: true,
          }),
          progress: {
            async open(event) {
              return {
                channel: 'probe',
                participant_id: event.participant_id,
                state: {},
                restorable: false,
              }
            },
            async overwrite() {
              return { ok: true }
            },
            async close(_handle, text) {
              closed.push(text)
            },
          },
        })
        booted.channels.registerDescriptor(
          { id: 'probe', displayName: 'probe', prefixes: ['probe:'] },
          makeProbeAdapter(closedOnRestart),
          { trustTier: 'builtin' },
        )
        await withLocale(locale, async () => {
          await booted.progressCoordinator.onInbound({
            channel: 'probe',
            participant_id: 'probe:u1',
            conversation_id: null,
            content: 'please restart',
          })
          expect(booted.progressCoordinator.livePlaceholders()).toHaveLength(1)
          await expect(booted.runtime.tools.get('restart_self')!.execute({}, {})).rejects.toThrow(
            RestartRequestedError,
          )
          expect(restartRequestedCount).toBe(1)
          expect(booted.runtime.state.restart_requested).toBe(true)
          await booted.close()
        })
        expect(closedOnRestart).toEqual([expectedRestartNotice])

        // 2) Failed restart pre-check or ordinary shutdown keeps the generic expiry notice.
        const tmp2 = mkdtempSync(path.join(os.tmpdir(), `coworker-shutdown-placeholder-${locale}-`))
        cleanups.push(async () => rmSync(tmp2, { recursive: true, force: true }))
        const cfg2 = loadConfig({
          COWORKER_DATA_DIR: tmp2,
          COWORKER_PROFILE: 'desktop',
          COWORKER_ENABLE_MOCK_PROVIDER: '1',
          AGENT__CHANNEL_PROGRESS_ENABLED: 'true',
          MEMORY__BACKEND: 'file',
        })
        const booted2 = await createRuntimeFromConfig(cfg2, {
          validateBeforeRestart: async () => ({ ok: false, error: 'bad config' }),
          onRestartRequested: () => {
            throw new Error('should not restart when pre-check fails')
          },
        })
        const closedOnShutdown: string[] = []
        booted2.channels.registerDescriptor(
          { id: 'probe', displayName: 'probe', prefixes: ['probe:'] },
          makeProbeAdapter(closedOnShutdown),
          { trustTier: 'builtin' },
        )
        await withLocale(locale, async () => {
          await booted2.progressCoordinator.onInbound({
            channel: 'probe',
            participant_id: 'probe:u2',
            conversation_id: null,
            content: 'try restart',
          })
          expect(booted2.progressCoordinator.livePlaceholders()).toHaveLength(1)
          await expect(booted2.runtime.tools.get('restart_self')!.execute({}, {})).rejects.toThrow(
            'bad config',
          )
          expect(booted2.runtime.state.restart_requested).toBe(false)
          expect(closedOnShutdown).toEqual([])
          await booted2.close()
        })
        expect(closedOnShutdown).toEqual([expectedShutdownNotice])
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('reads identity files on demand for /status, /profile, and /api/admin/identity without log spam', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const adminHeaders = { authorization: 'Bearer adm-tok' }
    const identityDir = path.join(harness.tmp, 'identity')
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    const identityLogs = () => consoleLines.filter((line) => line.includes('[core.identity]'))
    try {
      expect((await app.request('/status')).status).toBe(200)
      expect((await app.request('/status')).status).toBe(200)
      const emptyProfile = await app.request('/profile')
      expect(emptyProfile.status).toBe(200)
      expect(await emptyProfile.json()).toMatchObject({
        name: null,
        is_initialized: false,
        personality: null,
        current_location: null,
      })
      const emptyAdminIdentity = await app.request('/api/admin/identity', {
        headers: adminHeaders,
      })
      expect(emptyAdminIdentity.status).toBe(200)
      expect(await emptyAdminIdentity.json()).toMatchObject({
        name: '',
        location: '',
        personality: '',
      })
      expect(existsSync(identityDir)).toBe(false)
      expect(identityLogs()).toEqual([])

      mkdirSync(identityDir, { recursive: true })
      writeFileSync(path.join(identityDir, 'name.txt'), 'Lumen\n', 'utf8')
      writeFileSync(path.join(identityDir, 'personality.md'), 'Curious\n', 'utf8')

      const liveStatus = await app.request('/status')
      expect(liveStatus.status).toBe(200)
      expect(await liveStatus.json()).toMatchObject({ identity: { name: 'Lumen' } })
      const liveProfile = await app.request('/profile')
      expect(liveProfile.status).toBe(200)
      expect(await liveProfile.json()).toMatchObject({
        name: 'Lumen',
        is_initialized: true,
        personality: 'Curious',
      })
      const liveAdminIdentity = await app.request('/api/admin/identity', {
        headers: adminHeaders,
      })
      expect(liveAdminIdentity.status).toBe(200)
      expect(await liveAdminIdentity.json()).toMatchObject({
        name: 'Lumen',
        personality: 'Curious',
      })
      expect(identityLogs()).toEqual([])

      const updateRes = await app.request('/api/admin/identity', {
        method: 'PUT',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Nova', current_location: 'Kyoto' }),
      })
      expect(updateRes.status).toBe(200)
      expect(await updateRes.json()).toMatchObject({
        name: 'Nova',
        location: 'Kyoto',
        personality: 'Curious',
      })
      expect(identityLogs()).toEqual([
        expect.stringMatching(/\| INFO\s+\| \[core\.identity\] Identity loaded: name='Nova'$/),
      ])
    } finally {
      resetLogging()
    }
  })
})
