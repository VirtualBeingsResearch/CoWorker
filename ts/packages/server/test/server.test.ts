import { readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  ChannelRegistry,
  OpenAIChannel,
  TelegramChannelManager,
  WeComChannelManager,
  type WeComWebSocketLike,
} from '@coworker/channels'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  createCommunicateTools,
  loadConfig,
  MockLLMProvider,
  ToolRegistry,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import { createApp, StreamHub } from '../src/index.js'

describe('@coworker/server Slice 3 (OpenAI Compat, Admin QR/Tokens, StreamHub WS)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function bootTestServer() {
    const config = loadConfig({ COWORKER_PROFILE: 'desktop' })
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const channels = new ChannelRegistry()
    const openaiChannel = new OpenAIChannel({ timeoutMs: 5_000 })
    channels.register(openaiChannel)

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

    const app = createApp({
      config,
      runtime,
      tokens,
      streamHub,
      channels,
      openaiChannel,
      getTunnelUrl: () => 'https://demo.trycloudflare.com',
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

    return { baseUrl, port, streamHub, tokens }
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
    const { baseUrl } = await bootTestServer()

    const qrRes = await fetch(`${baseUrl}/api/admin/tunnel/qr`)
    expect(qrRes.status).toBe(200)
    expect(qrRes.headers.get('content-type')).toBe('image/png')
    const png = Buffer.from(await qrRes.arrayBuffer())
    expect(png.readUInt32BE(16)).toBe(256)
    expect(png.readUInt32BE(20)).toBe(256)

    // Rotate primary token via Admin API -> old token immediately rejected, new token accepted
    const rot = await fetch(`${baseUrl}/api/admin/tokens/primary`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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

  it('delivers real-time messages over StreamHub WebSocket and replaces duplicate clients', async () => {
    const { port, streamHub } = await bootTestServer()

    const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws/electron-client-1?token=secret-token-123456`)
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

    // Connecting a second client with the same participant_id closes the first with code 1008
    const ws1Closed = new Promise<number>((resolve) => {
      ws1.once('close', (code) => resolve(code))
    })
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws/electron-client-1?token=secret-token-123456`)
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve())
      ws2.once('error', reject)
    })
    expect(await ws1Closed).toBe(1008)
    ws2.close()
  })

  it('serves built web SPA, enforces admin token, and redirects non-admin routes in setup mode', async () => {
    const webDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-web-spa-'))
    mkdirSync(path.join(webDir, 'assets'), { recursive: true })
    writeFileSync(path.join(webDir, 'index.html'), '<html><body>CoWorker Admin SPA</body></html>')
    writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("ok")')

    const config = loadConfig({ COWORKER_PROFILE: 'desktop' })
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    const runtime = new AgentRuntime({ brain, memory, setupMode: true })
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'comm-token-123' })

    const app = createApp({
      config,
      runtime,
      tokens,
      adminToken: 'admin-secret-xyz',
      webDistDir: webDir,
      enforceSetupRedirect: true,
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

    // Setup mode redirects /status -> 303 /admin, and /v1/* -> 503 setup_required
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
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory })
    const channels = new ChannelRegistry()
    const openaiChannel = new OpenAIChannel()
    const telegramManager = new TelegramChannelManager()
    channels.register(openaiChannel)
    channels.register(telegramManager)
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'init-tok' })
    let updatedSearchProvider = ''

    const app = createApp({
      config,
      runtime,
      tokens,
      channels,
      openaiChannel,
      telegramManager,
      onWebSearchChange: (next) => {
        updatedSearchProvider = next.provider ?? ''
      },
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

    const getRes = await fetch(`${baseUrl}/api/admin/config`)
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
      headers: { 'content-type': 'application/json' },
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
        'api.compat_timeout_seconds',
        'api.communication_token',
        'channel_access',
        'web_search',
        'telegram',
      ]),
    )
    // Hot-applied effects in running instances
    expect(brain.getMaxTokens()).toBe(16384)
    expect(runtime.state.paused).toBe(true)
    expect(openaiChannel.timeoutMs).toBe(90_000)
    expect(tokens.matches('Bearer new-comm-secret')).toBe(true)
    expect(updatedSearchProvider).toBe('tavily')
    expect(channels.access.allows('telegram', 'inbound', 'tg:default:42')).toBe(true)
    expect(channels.access.allows('telegram', 'inbound', 'tg:default:99')).toBe(false)

    // Sparse persistence: unchanged agent.idle_sleep_seconds=30 omitted; env bot_token NOT copied to file
    const savedRaw = JSON.parse(readFileSync(path.join(dataDir, 'admin_config.json'), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(savedRaw['agent']).toEqual({ paused: true })
    const savedTgDefault = (savedRaw['telegram']?.['bots'] as Record<string, Record<string, unknown>>)[
      'default'
    ]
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
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir })
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory })
    const channels = new ChannelRegistry()
    const wecomManager = new WeComChannelManager({
      dataDir,
      createWebSocket: (): WeComWebSocketLike => ({
        readyState: 1,
        send() {},
        close() {},
        addEventListener() {},
      }),
    })
    channels.register(wecomManager)
    await channels.startAll(async () => {})
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'wc-tok' })

    const app = createApp({
      config,
      runtime,
      tokens,
      channels,
      wecomManager,
      adminToken: 'persisted-admin-token',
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

    cleanups.push(async () => {
      await channels.stopAll()
      server.close()
      runtime.close()
      await memory.close()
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
    expect(wecomManager.status().details).toMatchObject({ accounts: 1, active: 1, instances: ['corp'] })

    // Verify admin.token was NOT stripped by sparseAdminOverrides
    const savedAfterAdd = JSON.parse(readFileSync(path.join(dataDir, 'admin_config.json'), 'utf8')) as {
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
    expect(snap.secret_status['wecom.bots.corp.secret']).toEqual({ configured: true, last4: '5678' })

    // 3) Remove bot atomically via PATCH { changes: { wecom: { bots: {} } } }
    const rmRes = await fetch(`${baseUrl}/api/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ changes: { wecom: { bots: {} } } }),
    })
    expect(rmRes.status).toBe(200)
    expect(wecomManager.status().details).toMatchObject({ accounts: 0, active: 0, instances: [] })
  })
})
