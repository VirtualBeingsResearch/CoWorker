import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelRegistry, OutboundChannelMessage } from '@coworker/channels'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  flushLogging,
  LLMRequestError,
  loadConfig,
  MockLLMProvider,
  resetLogging,
  tr,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { StreamHub } from '../src/streamHub.js'

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return pred()
}

describe('Runtime error_state API exposure and outbound error notices', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    await flushLogging()
    while (cleanups.length > 0) await cleanups.pop()?.()
    await flushLogging()
    resetLogging()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exposes error_state on authenticated /status, /api/admin/status, and /api/admin/overview, while hiding it from unauthenticated /status', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-error-status-'))
    dirs.push(tmp)

    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        throw new LLMRequestError('HTTP 401 invalid_api_key', {
          category: 'auth',
          statusCode: 401,
          provider: 'primary',
          model: 'p1',
        })
      }),
    )

    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()

    const runtime = new AgentRuntime({
      brain,
      memory,
      enforceToolRequired: false,
    })
    cleanups.push(async () => {
      await runtime.stopLoop()
      runtime.close()
    })

    const config = loadConfig({
      COWORKER_DATA_DIR: tmp,
      ADMIN__TOKEN: 'admin-secret-token',
      API__COMMUNICATION_TOKEN: 'comm-secret-token',
    })
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'comm-secret-token',
      explicit: true,
    })
    const app = createApp({
      runtime,
      config,
      streamHub: new StreamHub(),
      tokens,
      adminToken: 'admin-secret-token',
    })

    runtime.startLoop()
    expect(await waitUntil(() => runtime.state.error_state !== null)).toBe(true)

    // Unauthenticated /status must NOT expose internal error_state.
    const pubRes = await app.request('/status')
    expect(pubRes.status).toBe(200)
    const pubBody = (await pubRes.json()) as Record<string, unknown>
    expect(pubBody['authenticated']).toBe(false)
    expect(pubBody['error_state']).toBeUndefined()

    // Authenticated /status returns structured error_state.
    const authRes = await app.request('/status', {
      headers: { authorization: 'Bearer comm-secret-token' },
    })
    expect(authRes.status).toBe(200)
    const authBody = (await authRes.json()) as {
      error_state: { category: string; status_code: number; recovery_action: string } | null
    }
    expect(authBody.error_state).toMatchObject({
      category: 'auth',
      status_code: 401,
      recovery_action: 'long_backoff',
    })

    // /api/admin/status and /api/admin/overview expose error_state as well.
    const adminHeaders = { authorization: 'Bearer admin-secret-token' }
    const adminStatus = (await (
      await app.request('/api/admin/status', { headers: adminHeaders })
    ).json()) as { error_state: { category: string } | null }
    expect(adminStatus.error_state?.category).toBe('auth')

    const overview = (await (
      await app.request('/api/admin/overview', { headers: adminHeaders })
    ).json()) as { status: { error_state: { category: string } | null } }
    expect(overview.status.error_state?.category).toBe('auth')
  })

  it('delivers user-facing error notices through channels.dispatch in createRuntimeFromConfig', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-user-notice-'))
    dirs.push(tmp)

    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      const booted = await createRuntimeFromConfig(cfg, {
        onRestartRequested: () => {},
        retryBackoffMs: 0,
      })
      cleanups.push(async () => {
        await booted.close()
      })

      const sent: OutboundChannelMessage[] = []
      ;(booted.channels as ChannelRegistry).registerDescriptor(
        // A distinct id: the real telegram plugin (if enabled) owns 'telegram'.
        { id: 'notice-fake', displayName: 'Notice Fake', prefixes: ['notice:'] },
        {
          start: async () => {},
          stop: async () => {},
          send: async (msg) => {
            sent.push(msg)
            return 'sent'
          },
          status: () => ({ name: 'notice-fake', running: true, health: 'healthy' }),
          capabilitiesFor: () => ({
            conversation_id: true,
            attachments: false,
            extra: false,
            progress: false,
          }),
          knownParticipantIds: () => ['notice:user-1'],
        },
        { trustTier: 'builtin' },
      )

      booted.runtime.brain.upsertProvider(
        new MockLLMProvider('mock', 'mock-model', () => {
          throw new LLMRequestError('HTTP 402 insufficient_quota', {
            category: 'quota',
            statusCode: 402,
            provider: 'mock',
            model: 'mock-model',
          })
        }),
      )
      booted.runtime.brain.switchModel('mock', 'mock-model')

      booted.runtime.enqueue({
        sender_id: 'notice:user-1',
        content: 'hello coworker',
        conversation_id: 'chat-1',
        source: 'telegram',
      })
      booted.runtime.startLoop()

      expect(await waitUntil(() => sent.length > 0)).toBe(true)
      expect(sent[0]).toMatchObject({
        participant_id: 'notice:user-1',
        conversation_id: 'chat-1',
        content: tr('loop.user_error_quota'),
      })
    } finally {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })

  it('routes IM peer error notices off the channel bus so the traffic audit stays clean', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-peer-notice-'))
    dirs.push(tmp)

    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      const booted = await createRuntimeFromConfig(cfg, {
        onRestartRequested: () => {},
        retryBackoffMs: 0,
      })
      cleanups.push(async () => {
        await booted.close()
      })

      booted.runtime.brain.upsertProvider(
        new MockLLMProvider('mock', 'mock-model', () => {
          throw new LLMRequestError('HTTP 402 insufficient_quota', {
            category: 'quota',
            statusCode: 402,
            provider: 'mock',
            model: 'mock-model',
          })
        }),
      )
      booted.runtime.brain.switchModel('mock', 'mock-model')

      // An IM peer awaiting a reply must never receive its error notice through
      // the channel bus: the stream fallback cannot deliver it, so every cycle
      // error would record a bogus `failed` traffic entry for the peer address.
      booted.runtime.enqueue({
        sender_id: 'peer:im_testnode:default',
        content: 'hello coworker',
        conversation_id: null,
        source: 'im',
      })
      booted.runtime.startLoop()

      expect(await waitUntil(() => booted.runtime.state.error_state !== null)).toBe(true)
      // Let the pending-participant notice fan-out settle before inspecting traffic.
      await new Promise((r) => setTimeout(r, 500))

      // D2: peer:* addresses ride the unified bus through the IM channel and
      // only that channel — the stream fallback must never see them. The fake
      // peer here fails at the IM address grammar, which surfaces as one
      // failed `im` row (the unified audit), never as a stream row.
      const peerRows = booted.trafficStore
        .recent(100)
        .filter((entry) => entry.participant_id.startsWith('peer:'))
      for (const row of peerRows) {
        expect(row.channel).toBe('im')
      }
      expect(peerRows.some((entry) => entry.channel === 'stream')).toBe(false)
    } finally {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })
})
