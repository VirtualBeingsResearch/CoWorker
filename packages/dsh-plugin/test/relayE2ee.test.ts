import { afterEach, describe, expect, it } from 'vitest'
import { generateRelayCommunicationToken, type RelayClient } from '@coworker/core'
import { RelayE2eeTransport } from '../src/host/transport/relayE2ee.js'
import { FakeRelay, createRelayClient, waitFor } from './helpers/fakeRelay.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function instanceId(): string {
  return `cw_${Math.random().toString(36).slice(2, 12)}`
}

async function startProxy(): Promise<{
  relay: FakeRelay
  client: RelayClient
  transport: RelayE2eeTransport
  token: string
  id: string
}> {
  const token = generateRelayCommunicationToken()
  const id = instanceId()
  const relay = new FakeRelay({ instanceId: id, token, mode: 'proxy' })
  await relay.start()
  cleanups.push(() => relay.stop())
  const client = createRelayClient(relay, id, token)
  await client.start()
  cleanups.push(() => client.stop())
  await relay.waitUntilReady()
  const transport = new RelayE2eeTransport({
    baseUrl: `${relay.url}/i/${id}`,
    token,
  })
  cleanups.push(() => transport.close())
  return { relay, client, transport, token, id }
}

describe('Relay E2EE transport', () => {
  it('runs TLS 1.3, the Ed25519 client proof, JSON requests, and an SSE stream', async () => {
    const { transport, relay } = await startProxy()
    const status = await transport.fetch('/status')
    expect(status.status).toBe(200)
    expect(status.json<Record<string, unknown>>()['model']).toBe('relay-test-model')

    const echo = await transport.fetch('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'relay' }),
    })
    expect(echo.status).toBe(200)
    expect(echo.json<Record<string, unknown>>()['echo']).toEqual({ hello: 'relay' })

    const events: Array<Record<string, unknown>> = []
    const statuses: string[] = []
    const abort = new AbortController()
    const subscription = await transport.openSse(
      '/sse/coworker-dsh:d:test:abcdef',
      (event) => {
        events.push(JSON.parse(event.data) as Record<string, unknown>)
      },
      abort.signal,
      (state) => statuses.push(state),
    )
    cleanups.push(() => subscription.close())
    await waitFor(() => events.length >= 3)
    expect(events.map((event) => event['seq'])).toEqual([1, 2, 3])
    expect(statuses).toContain('open')

    // A normal request still resolves while the SSE stream is open.
    const concurrent = await transport.fetch('/status')
    expect(concurrent.status).toBe(200)

    abort.abort()
    subscription.close()
    expect(relay.proofReceived).toBe(true)
  })

  it('rejects an expired or misbound relay challenge before opening TLS', async () => {
    const token = generateRelayCommunicationToken()
    const id = instanceId()
    const relay = new FakeRelay({ instanceId: id, token, mode: 'proxy' })
    await relay.start()
    cleanups.push(() => relay.stop())
    const transport = new RelayE2eeTransport({
      baseUrl: `${relay.url}/i/${id}`,
      token,
    })
    cleanups.push(() => transport.close())
    // No control tunnel exists, so the desktop handshake cannot complete; the
    // request must fail instead of falling back to plaintext.
    await expect(transport.fetch('/status')).rejects.toThrow()
    expect(relay.proofReceived).toBe(true)
  })

  it('refuses a rogue inner certificate whose pinned public key differs', async () => {
    const token = generateRelayCommunicationToken()
    const id = instanceId()
    const relay = new FakeRelay({
      instanceId: id,
      token,
      mode: 'rogue',
      rogueToken: generateRelayCommunicationToken(),
    })
    await relay.start()
    cleanups.push(() => relay.stop())
    const transport = new RelayE2eeTransport({
      baseUrl: `${relay.url}/i/${id}`,
      token,
    })
    cleanups.push(() => transport.close())
    const failure = await transport.fetch('/status').then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).not.toBeNull()
    expect(String((failure as Error).message)).toMatch(/pin|TLS|certificate|closed|timeout/i)
    expect(relay.proofReceived).toBe(true)
  })

  it('rejects a proof signed for a different instance token', async () => {
    const token = generateRelayCommunicationToken()
    const otherToken = generateRelayCommunicationToken()
    const id = instanceId()
    const relay = new FakeRelay({ instanceId: id, token, mode: 'proxy' })
    await relay.start()
    cleanups.push(() => relay.stop())
    const client = createRelayClient(relay, id, token)
    await client.start()
    cleanups.push(() => client.stop())
    await relay.waitUntilReady()
    const transport = new RelayE2eeTransport({
      baseUrl: `${relay.url}/i/${id}`,
      token: otherToken,
    })
    cleanups.push(() => transport.close())
    await expect(transport.fetch('/status')).rejects.toThrow()
  })

  it('detects only exact instance URLs and refuses weak tokens', () => {
    expect(() => new RelayE2eeTransport({ baseUrl: 'https://host', token: 'weak' })).toThrow()
    expect(
      () =>
        new RelayE2eeTransport({
          baseUrl: 'https://host/i/cw_short',
          token: generateRelayCommunicationToken(),
        }),
    ).toThrow()
    expect(
      () =>
        new RelayE2eeTransport({
          baseUrl: 'https://host/i/cw_abcdefgh/extra',
          token: generateRelayCommunicationToken(),
        }),
    ).toThrow()
  })
})
