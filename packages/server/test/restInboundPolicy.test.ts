import { afterEach, describe, expect, it } from 'vitest'
import { CommunicationTokenRegistry } from '@coworker/core'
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
})
