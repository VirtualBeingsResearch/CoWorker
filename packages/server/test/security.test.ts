import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  loadConfig,
  MockLLMProvider,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import { createApp, StreamHub } from '../src/index.js'
import { ServerPluginDispatchers } from '../src/plugins/index.js'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  createOpenAICompatService,
} from '@coworker/plugin-channel-openai-compat'

describe('@coworker/server adversarial security & boundary torture tests', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function bootServer(opts: { token?: string; adminToken?: string } = {}) {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-sec-'))
    const webDir = path.join(tmp, 'web')
    mkdirSync(path.join(webDir, 'assets'), { recursive: true })
    writeFileSync(path.join(webDir, 'index.html'), '<html>ok</html>')
    writeFileSync(path.join(webDir, 'assets', 'ok.js'), 'export {}')
    writeFileSync(path.join(tmp, 'secret.txt'), 'DO_NOT_LEAK')

    const config = loadConfig({
      COWORKER_PROFILE: 'server',
      COWORKER_DATA_DIR: path.join(tmp, 'data'),
    })
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain()
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory })
    const tokens = new CommunicationTokenRegistry({
      primaryToken: opts.token ?? '',
      explicit: Boolean(opts.token),
    })
    const streamHub = new StreamHub()
    // `/v1` is plugin-owned in production: assemble the dispatcher the way the
    // OpenAI-compat plugin does.
    const dispatchers = new ServerPluginDispatchers({
      publicReservedOwners: [{ prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID }],
    })
    const compatService = createOpenAICompatService({ runtime, tokens })
    dispatchers.publicHttp.register(OPENAI_COMPAT_PLUGIN_ID, {
      method: 'ALL',
      path: '/v1/*',
      handler: ({ request }) => compatService.fetch(request),
    })
    const app = createApp({
      config,
      runtime,
      tokens,
      streamHub,
      pluginDispatchers: dispatchers,
      adminToken: opts.adminToken,
      webDistDir: webDir,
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
      rmSync(tmp, { recursive: true, force: true })
    })
    return { baseUrl, port, tokens }
  }

  it('blocks static SPA path traversal (raw and URL-encoded)', async () => {
    const { baseUrl } = await bootServer()
    for (const p of [
      '/assets/../secret.txt',
      '/assets/%2e%2e/secret.txt',
      '/assets/%2e%2e%2fsecret.txt',
      '/assets/..%5csecret.txt',
    ]) {
      const res = await fetch(`${baseUrl}${p}`)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('DO_NOT_LEAK')
    }
  })

  it('returns 400/422 cleanly on malformed JSON across all mutation endpoints', async () => {
    const { baseUrl } = await bootServer({ token: 'tok-12345678', adminToken: 'adm-12345678' })
    const badJsonHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer tok-12345678',
    }
    const adminHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer adm-12345678',
    }

    expect(
      (
        await fetch(`${baseUrl}/messages`, {
          method: 'POST',
          headers: badJsonHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(422)
    expect(
      (
        await fetch(`${baseUrl}/switch_model`, {
          method: 'POST',
          headers: badJsonHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(422)
    expect(
      (
        await fetch(`${baseUrl}/model_config`, {
          method: 'PATCH',
          headers: badJsonHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(422)
    expect(
      (
        await fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: badJsonHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${baseUrl}/api/admin/config`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(422)
    expect(
      (
        await fetch(`${baseUrl}/api/admin/tokens/primary`, {
          method: 'POST',
          headers: adminHeaders,
          body: '{bad',
        })
      ).status,
    ).toBe(422)
  })

  it('returns 503 unconfigured on /v1/models when no token is configured and rejects unauthorized WS upgrades', async () => {
    const { baseUrl: noTokUrl } = await bootServer({ token: '' })
    const res503 = await fetch(`${noTokUrl}/v1/models`, {
      headers: { authorization: 'Bearer anything' },
    })
    expect(res503.status).toBe(503)

    const { port } = await bootServer({ token: 'ws-secret-123' })
    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client-x?token=wrong`)
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode === 401))
      ws.once('open', () => {
        ws.close()
        resolve(false)
      })
      ws.once('error', () => resolve(true))
    })
    expect(rejected).toBe(true)
  })

  it('handles 20 concurrent /messages requests cleanly without dropping any', async () => {
    const { baseUrl } = await bootServer({ token: 'burst-token-123' })
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`${baseUrl}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer burst-token-123',
          },
          body: JSON.stringify({ sender_id: `u-${i}`, content: `msg-${i}` }),
        }),
      ),
    )
    expect(responses.every((r) => r.status === 200)).toBe(true)
  })
})
