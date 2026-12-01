import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CommunicationTokenRegistry,
  configureLogging,
  flushLogging,
  resetLogging,
} from '@coworker/core'
import { createApp } from '../src/app.js'
import { createHarness } from './helpers/runtimeHarness.js'

const jsonHeaders = { 'content-type': 'application/json' }

function postMessage(
  app: ReturnType<typeof createApp>,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.request('/messages', {
    method: 'POST',
    headers: { ...jsonHeaders, ...headers },
    body: JSON.stringify(body),
  })
}

describe('REST /messages inbound policy namespace and relay authentication', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    resetLogging()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(
    access: Record<string, { inbound_deny?: string[]; inbound_allow?: string[] }>,
  ) {
    const harness = await createHarness({ access })
    cleanups.push(() => harness.close())
    const app = createApp({
      config: harness.config,
      runtime: harness.runtime,
      tokens: harness.tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
    })
    return { ...harness, app }
  }

  it('applies {"stream": {"inbound_deny": [...]}} to ordinary REST messages and returns 403', async () => {
    const { app, runtime, traffic } = await boot({ stream: { inbound_deny: ['blocked', 'spam*'] } })

    const denied = await postMessage(app, { sender_id: 'blocked', content: 'let me in' })
    expect(denied.status).toBe(403)
    const detail = (await denied.json()) as { detail: string }
    expect(detail.detail).toContain('stream')
    expect(detail.detail).toContain('blocked')

    const globDenied = await postMessage(app, { sender_id: 'spammer-1', content: 'x' })
    expect(globDenied.status).toBe(403)

    // Nothing from the denied senders reached the agent.
    expect(runtime.inboxWatcher.getPending().map((evt) => evt.content)).toEqual([])

    const deniedRecords = traffic.recent(10, { status: 'denied' })
    expect(deniedRecords.map((e) => [e.channel, e.participant_id, e.source, e.reason])).toEqual([
      ['stream', 'spammer-1', 'rest', 'policy'],
      ['stream', 'blocked', 'rest', 'policy'],
    ])

    // Unlisted senders are queued as before and logged under the same namespace.
    const allowed = await postMessage(app, {
      sender_id: 'alice',
      content: 'hello',
      conversation_id: 'conv-1',
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({
      status: 'queued',
      sender_id: 'alice',
      conversation_id: 'conv-1',
    })
    const received = traffic.recent(1, { status: 'received' })[0]!
    expect([received.channel, received.participant_id, received.source]).toEqual([
      'stream',
      'alice',
      'rest',
    ])
    expect(runtime.inboxWatcher.getPending().map((evt) => evt.content)).toEqual(['hello'])
  })

  it('acknowledges a message with neither text nor an attachment without queueing it', async () => {
    const { app, runtime, traffic, tmp } = await boot({})
    const logFile = path.join(tmp, 'coworker.log')
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: () => {},
    })

    const empty = await postMessage(app, { sender_id: 'alice' })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({
      status: 'queued',
      sender_id: 'alice',
      conversation_id: null,
    })
    const blank = await postMessage(app, { sender_id: 'alice', content: '   ' })
    expect(blank.status).toBe(200)
    expect(runtime.inboxWatcher.getPending()).toEqual([])
    expect(traffic.recent(5).filter((entry) => entry.reason === 'empty')).toHaveLength(2)

    // An attachment alone is still a message.
    const attachmentOnly = await postMessage(app, {
      sender_id: 'alice',
      attachments: [{ filename: 'note.txt', media_type: 'text/plain', data: 'aGVsbG8=' }],
    })
    expect(attachmentOnly.status).toBe(200)
    const pending = runtime.inboxWatcher.getPending()
    expect(pending.map((event) => event.content)).toEqual([''])
    expect(pending[0]?.attachments).toHaveLength(1)

    await flushLogging()
    expect(readFileSync(logFile, 'utf8')).toContain(
      `${'DEBUG'.padEnd(8)} | server.app | Dropped empty inbound message from alice via rest`,
    )
  })

  it('drops a desktop thread event that carries nothing', async () => {
    const { app, runtime } = await boot({})
    const res = await postMessage(
      app,
      {
        sender_id: 'coworker-desktop:desk-1',
        protocol_version: 1,
        message_id: 'msg-empty-thread',
        type: 'desktop.thread.event',
        payload: { message: '   ' },
      },
      { authorization: 'Bearer comm-tok' },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      message_id: 'msg-empty-thread',
      accepted: true,
      duplicate: false,
    })
    expect(runtime.inboxWatcher.getPending()).toEqual([])
  })

  it('uses the owning channel namespace when the sender resolves to a specific channel', async () => {
    const { app } = await boot({
      openai: { inbound_deny: ['openai:api'] },
      stream: { inbound_allow: ['alice'] },
    })
    // `openai:api` belongs to the OpenAI channel, so `stream` rules do not apply to it.
    const denied = await postMessage(app, { sender_id: 'openai:api', content: 'x' })
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as { detail: string }).detail).toContain('openai')

    const otherToken = await postMessage(app, { sender_id: 'openai:cursor', content: 'y' })
    expect(otherToken.status).toBe(200)
  })

  it('forces token verification on relayed requests even without an explicit communication token', async () => {
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'admin-fallback-tok',
      explicit: false,
    })
    const harness = await createHarness({ tokens })
    cleanups.push(() => harness.close())
    const app = createApp({
      config: harness.config,
      runtime: harness.runtime,
      tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
    })

    // Legacy behaviour is kept for direct local requests: no token required.
    const direct = await postMessage(app, { sender_id: 'alice', content: 'local' })
    expect(direct.status).toBe(200)

    // A request that arrived through the Relay tunnel must prove the token.
    const relay = { 'x-coworker-relay': 'v1', 'x-coworker-relay-instance': 'cw_abcdefgh' }
    const missing = await postMessage(app, { sender_id: 'alice', content: 'x' }, relay)
    expect(missing.status).toBe(401)
    const wrong = await postMessage(
      app,
      { sender_id: 'alice', content: 'x' },
      { ...relay, authorization: 'Bearer not-the-token' },
    )
    expect(wrong.status).toBe(401)
    expect(harness.runtime.inboxWatcher.getPending().map((evt) => evt.content)).toEqual(['local'])

    const authenticated = await postMessage(
      app,
      { sender_id: 'alice', content: 'via relay' },
      { ...relay, authorization: 'Bearer admin-fallback-tok' },
    )
    expect(authenticated.status).toBe(200)
    expect(harness.runtime.inboxWatcher.getPending().map((evt) => evt.content)).toEqual([
      'via relay',
    ])
  })

  it('acknowledges a repeated desktop message_id and keeps the notice at debug', async () => {
    const { app, tmp } = await boot({})
    const logFile = path.join(tmp, 'coworker.log')
    const consoleLines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    const desktopMessage = {
      sender_id: 'coworker-desktop:desk-1',
      protocol_version: 1,
      message_id: 'msg-retried-by-bridge',
      type: 'desktop.thread.event',
      payload: { message: 'check log' },
    }
    // Desktop envelopes always prove the communication token.
    const bridge = { authorization: 'Bearer comm-tok' }
    const first = await postMessage(app, desktopMessage, bridge)
    expect(await first.json()).toMatchObject({ duplicate: false })

    // The Bridge retries a delivery until it is acknowledged: the copy is
    // acknowledged again, as a duplicate.
    const retry = await postMessage(app, desktopMessage, bridge)
    expect(await retry.json()).toEqual({
      message_id: 'msg-retried-by-bridge',
      accepted: true,
      duplicate: true,
    })

    // The notice recurs with every retry, so the default console stays free of
    // it while the file keeps what tells the deliveries apart.
    expect(consoleLines.filter((line) => line.includes('Duplicate desktop message_id'))).toEqual([])
    await flushLogging()
    expect(readFileSync(logFile, 'utf8')).toContain(
      `${'DEBUG'.padEnd(8)} | server.app | Duplicate desktop message_id msg-retried-by-bridge ignored {"sender_id":"coworker-desktop:desk-1","type":"desktop.thread.event"}`,
    )
  })
})

describe('setup-mode redirect is always wired', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('redirects every non-setup route to /admin and answers /v1 with setup_required', async () => {
    const harness = await createHarness({ setupMode: true, adminToken: 'adm-setup' })
    cleanups.push(() => harness.close())
    // No `enforceSetupRedirect` style opt-in: production wiring is the default.
    const app = createApp({
      config: harness.config,
      runtime: harness.runtime,
      tokens: harness.tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
      adminToken: 'adm-setup',
    })
    const auth = { authorization: 'Bearer comm-tok' }

    for (const [method, pathname] of [
      ['GET', '/status'],
      ['GET', '/profile'],
      ['POST', '/messages'],
      ['GET', '/api/admin/config'],
      ['GET', '/'],
    ] as const) {
      const res = await app.request(pathname, {
        method,
        headers: method === 'POST' ? { ...jsonHeaders, ...auth } : auth,
        ...(method === 'POST' ? { body: JSON.stringify({ sender_id: 'a', content: 'b' }) } : {}),
      })
      expect(res.status, `${method} ${pathname}`).toBe(303)
      expect(res.headers.get('location'), `${method} ${pathname}`).toBe('/admin')
      expect(res.headers.get('cache-control'), `${method} ${pathname}`).toBe('no-store')
    }

    for (const [method, pathname, body] of [
      ['GET', '/v1/models', undefined],
      [
        'POST',
        '/v1/chat/completions',
        { model: 'coworker', messages: [{ role: 'user', content: 'hi' }] },
      ],
    ] as const) {
      const res = await app.request(pathname, {
        method,
        headers: { ...jsonHeaders, ...auth },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      expect(res.status, `${method} ${pathname}`).toBe(503)
      const payload = (await res.json()) as { error: { code: string; message: string } }
      expect(payload.error.code, `${method} ${pathname}`).toBe('setup_required')
    }

    // CORS preflights still pass through so the console can probe the API.
    const preflight = await app.request('/v1/models', { method: 'OPTIONS' })
    expect(preflight.status).not.toBe(503)

    // Setup endpoints stay reachable for the administrator token.
    const adminHeaders = { authorization: 'Bearer adm-setup' }
    const verify = await app.request('/api/admin/session/verify', {
      method: 'POST',
      headers: adminHeaders,
    })
    expect(verify.status).toBe(200)
    const bootstrap = await app.request('/api/admin/bootstrap', { headers: adminHeaders })
    expect(bootstrap.status).toBe(200)
    expect(((await bootstrap.json()) as { required: boolean }).required).toBe(true)
    const reconnect = await app.request('/api/bootstrap/reconnect')
    expect(reconnect.status).toBe(404)
    const health = await app.request('/health')
    expect(health.status).toBe(200)
    for (const pathname of ['/admin', '/admin/', '/favicon.png', '/assets/app.js']) {
      const res = await app.request(pathname)
      expect(res.status, pathname).not.toBe(303)
    }
  })

  it('leaves routes alone and serves /v1/models once setup is complete', async () => {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = createApp({
      config: harness.config,
      runtime: harness.runtime,
      tokens: harness.tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
      openaiChannel: harness.openaiChannel,
    })
    const status = await app.request('/status')
    expect(status.status).toBe(200)
    const models = await app.request('/v1/models', {
      headers: { authorization: 'Bearer comm-tok' },
    })
    expect(models.status).toBe(200)
    expect(((await models.json()) as { data: Array<{ id: string }> }).data[0]?.id).toBe('coworker')
  })
})
