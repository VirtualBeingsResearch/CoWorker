import type { Server } from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { ChannelAccessRule } from '@coworker/channels'
import { CommunicationTokenRegistry } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createApp } from '../src/app.js'
import {
  parseGenericStreamFrame,
  streamInboundAccessChannels,
  StreamHub,
  type StreamInboundMessage,
} from '../src/streamHub.js'
import { createHarness, waitFor } from './helpers/runtimeHarness.js'

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/**
 * WebSocket test client that buffers frames from the moment it is created, so
 * a rejection sent right after the handshake is never lost between `open` and
 * the first `message` listener.
 */
class TestClient {
  readonly socket: WebSocket
  readonly pings: Buffer[] = []
  private readonly messages: string[] = []
  private readonly messageWaiters: Array<(text: string) => void> = []
  private readonly closeWaiters: Array<(code: number) => void> = []
  private closeCode: number | null = null

  constructor(url: string, headers?: Record<string, string>, autoPong = true) {
    this.socket = new WebSocket(url, { headers, autoPong })
    this.socket.on('message', (data) => {
      const text = data.toString('utf8')
      const waiter = this.messageWaiters.shift()
      if (waiter) waiter(text)
      else this.messages.push(text)
    })
    this.socket.on('ping', (data) => this.pings.push(data))
    this.socket.on('close', (code) => {
      this.closeCode = code
      for (const waiter of this.closeWaiters.splice(0)) waiter(code)
    })
    this.socket.on('error', () => {
      // a closed socket surfaces as an error after the assertions ran
    })
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState === WebSocket.OPEN) return resolve()
      this.socket.once('open', () => resolve())
      this.socket.once('unexpected-response', (_req, res) =>
        reject(new Error(`handshake rejected with HTTP ${res.statusCode ?? '?'}`)),
      )
      this.socket.once('error', reject)
    })
  }

  nextMessage(): Promise<string> {
    if (this.messages.length > 0) return Promise.resolve(this.messages.shift()!)
    return new Promise((resolve, reject) => {
      this.messageWaiters.push(resolve)
      this.socket.once('error', reject)
    })
  }

  closed(): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode)
    return new Promise((resolve) => {
      this.closeWaiters.push(resolve)
    })
  }

  send(text: string): void {
    this.socket.send(text)
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN
  }

  terminate(): void {
    this.socket.terminate()
  }
}

/** Resolve with the HTTP status of a rejected WebSocket handshake. */
function handshakeStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.on('unexpected-response', (_req, res) => {
      res.resume()
      ws.terminate()
      resolve(res.statusCode ?? undefined)
    })
    ws.once('open', () => {
      ws.close()
      reject(new Error('expected the handshake to be rejected'))
    })
    ws.on('error', () => {
      // ws reports the already-terminated socket as an error; the status was captured above
    })
  })
}

async function readSseHead(response: Response): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const reader = response.body!.getReader()
  await reader.read()
  return reader
}

describe('generic stream frame parsing', () => {
  it('passes plain text through and unpacks the generic JSON frame', () => {
    expect(parseGenericStreamFrame('hello there')).toEqual({
      content: 'hello there',
      conversation_id: null,
      attachments: [],
    })
    // JSON that is not an object, or an object without the frame keys, stays raw text.
    expect(parseGenericStreamFrame('123').content).toBe('123')
    expect(parseGenericStreamFrame('[1,2]').content).toBe('[1,2]')
    expect(parseGenericStreamFrame('"quoted"').content).toBe('"quoted"')
    expect(parseGenericStreamFrame('{"foo": "bar"}').content).toBe('{"foo": "bar"}')

    const frame = parseGenericStreamFrame(
      JSON.stringify({
        message: 'look at this',
        conversation_id: 'thr_1',
        attachments: [
          { filename: 'a.png', media_type: 'image/png', data: PNG_B64 },
          'not-an-object',
        ],
      }),
    )
    expect(frame.content).toBe('look at this')
    expect(frame.conversation_id).toBe('thr_1')
    expect(frame.attachments).toEqual([
      { filename: 'a.png', media_type: 'image/png', data: PNG_B64 },
    ])
  })

  it('collapses non-string conversation ids and empty messages like Python', () => {
    expect(parseGenericStreamFrame('{"message": "hi", "conversation_id": 5}')).toEqual({
      content: 'hi',
      conversation_id: null,
      attachments: [],
    })
    expect(parseGenericStreamFrame('{"conversation_id": "thr_2"}').content).toBe('')
    expect(parseGenericStreamFrame('{"message": null}').content).toBe('')
    expect(parseGenericStreamFrame('{"message": 12}').content).toBe('12')
  })
})

describe('WS / SSE inbound security parity', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function bootTestServer(
    options: {
      access?: Record<string, ChannelAccessRule>
      tokens?: CommunicationTokenRegistry
      heartbeatMs?: number
    } = {},
  ) {
    const harness = await createHarness({ access: options.access, tokens: options.tokens })
    const { config, runtime, traffic, channels, streamHub, tokens, tmp } = harness
    const app = createApp({ config, runtime, tokens, streamHub, channels, trafficStore: traffic })
    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(s as unknown as Server)
      })
    })
    const inbound: StreamInboundMessage[] = []
    streamHub.attach(server, {
      tokens,
      access: channels.access,
      traffic,
      dataDir: tmp,
      heartbeatMs: options.heartbeatMs,
      onInbound: (message) => {
        inbound.push(message)
      },
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    cleanups.push(async () => {
      streamHub.closeAll()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.close()
    })
    return { baseUrl, port, streamHub, traffic, inbound, tmp, app }
  }

  it('rejects a policy-denied WebSocket message with a notice and close 1008, and records traffic', async () => {
    const { port, traffic, inbound } = await bootTestServer({
      access: { stream: { inbound_deny: ['blocked'] } },
    })
    const client = new TestClient(`ws://127.0.0.1:${port}/ws/blocked?token=comm-tok`)
    await client.opened()
    client.send('hello')

    expect(await client.nextMessage()).toBe(tr('channel.access.inbound_denied_reply'))
    expect(await client.closed()).toBe(1008)
    expect(inbound).toEqual([])
    const recent = traffic.recent(5)
    expect(
      recent.map((entry) => [entry.direction, entry.channel, entry.status, entry.source]),
    ).toEqual([
      ['outbound', 'stream', 'sent', 'access_policy'],
      ['inbound', 'stream', 'denied', 'websocket'],
    ])
    expect(recent[1]?.reason).toBe('policy')
    expect(recent[0]?.reason).toBe('rejection_notice')
  })

  it('enforces glob stream inbound rules configured through the admin policy namespace', async () => {
    const { port, traffic, streamHub } = await bootTestServer({
      access: { stream: { inbound_allow: ['alice'] } },
    })
    // Not on the allow list: denied even though the payload is a valid frame.
    const denied = new TestClient(`ws://127.0.0.1:${port}/ws/blocked-client?token=comm-tok`)
    await denied.opened()
    denied.send(JSON.stringify({ message: 'sneaky json' }))
    expect(await denied.closed()).toBe(1008)
    expect(await waitFor(() => streamHub.connectedParticipants().length === 0)).toBe(true)

    // On the allow list: accepted.
    const alice = new TestClient(`ws://127.0.0.1:${port}/ws/alice?token=comm-tok`)
    await alice.opened()
    alice.send('hi')
    expect(await waitFor(() => traffic.recent(3).some((e) => e.status === 'received'))).toBe(true)
    expect(alice.open).toBe(true)
    alice.socket.close()
  })

  it('unpacks the generic frame and persists attachments before publishing inbound', async () => {
    const { port, inbound, tmp, traffic } = await bootTestServer()
    const client = new TestClient(`ws://127.0.0.1:${port}/ws/alice?token=comm-tok`)
    await client.opened()
    client.send('plain text')
    client.send(
      JSON.stringify({
        message: 'with image',
        conversation_id: 'thr_1',
        attachments: [
          { filename: 'shot.png', media_type: 'image/png', data: PNG_B64 },
          { filename: 'broken.bin', media_type: 'application/octet-stream', data: 'not base64!!' },
        ],
      }),
    )
    expect(
      await waitFor(() => traffic.recent(5).filter((e) => e.status === 'received').length === 2),
    ).toBe(true)

    expect(inbound.map((m) => [m.participant_id, m.source, m.content, m.conversation_id])).toEqual([
      ['alice', 'websocket', 'plain text', null],
      ['alice', 'websocket', 'with image', 'thr_1'],
    ])
    const attachment = inbound[1]?.attachments
    // The malformed Base64 attachment is dropped instead of persisting truncated bytes.
    expect(attachment).toHaveLength(1)
    expect(attachment?.[0]?.media_type).toBe('image/png')
    expect(attachment?.[0]?.data).toBe(PNG_B64)
    const savedPath = attachment?.[0]?.saved_path ?? ''
    expect(existsSync(savedPath)).toBe(true)
    expect(savedPath.startsWith(path.resolve(tmp, 'attachments') + path.sep)).toBe(true)
    expect(readdirSync(path.join(tmp, 'attachments'))).toHaveLength(1)
    client.socket.close()
  })

  it('drops a frame that carries neither text nor an attachment', async () => {
    const { port, inbound, traffic } = await bootTestServer()
    const client = new TestClient(`ws://127.0.0.1:${port}/ws/alice?token=comm-tok`)
    await client.opened()
    // A client keepalive, a blank body, and an envelope for something that is
    // not a message: none of them may reach the agent as an empty message.
    client.send('')
    client.send(JSON.stringify({ message: '   ' }))
    client.send(JSON.stringify({ conversation_id: 'thr_empty' }))
    expect(
      await waitFor(
        () => traffic.recent(10).filter((entry) => entry.reason === 'empty').length === 3,
      ),
    ).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(inbound).toEqual([])

    // The same socket still carries a real message.
    client.send('hi')
    expect(await waitFor(() => inbound.length === 1)).toBe(true)
    expect(inbound[0]?.content).toBe('hi')
    client.socket.close()
  })

  it('consumes raw frames from Desktop identities instead of enqueueing them', async () => {
    const { port, inbound, streamHub, traffic } = await bootTestServer()
    const participantId = 'coworker-desktop:d:claude:x1'
    const client = new TestClient(
      `ws://127.0.0.1:${port}/ws/${encodeURIComponent(participantId)}?token=comm-tok`,
    )
    await client.opened()
    client.send('raw desktop text')
    expect(await waitFor(() => Boolean(streamHub.activityFor(participantId).received))).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(inbound).toEqual([])
    expect(traffic.recent(5)).toEqual([])
    client.socket.close()
  })

  it('generates Desktop-style participant IDs for coworker-dsh registrations', () => {
    const hub = new StreamHub()
    const registration = hub.registerParticipant({
      kind: 'coworker-dsh',
      client_id: 'desk-dsh:dsh:standard',
    })
    expect(registration.participant_id).toMatch(/^coworker-dsh:d:dsh:[A-Za-z0-9_-]+$/)
    expect(streamInboundAccessChannels(registration.participant_id)).toEqual([
      'desktop',
      'coworker_desktop',
    ])
  })

  it('authenticates coworker-dsh HTTP registration and negotiates protocol version 1', async () => {
    const { baseUrl } = await bootTestServer()
    const payload = JSON.stringify({
      kind: 'coworker-dsh',
      client_id: 'desk-dsh:dsh:standard',
      display_name: 'DSH Standard',
      metadata: { protocol_versions: [1], desktop_id: 'desk-dsh' },
    })

    const unauth = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    })
    expect(unauth.status).toBe(401)

    const registered = await fetch(`${baseUrl}/api/communicate/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer comm-tok',
      },
      body: payload,
    })
    expect(registered.status).toBe(200)
    const body = (await registered.json()) as {
      registration_id: string
      participant_id: string
      negotiated_protocol_version: number
      active: boolean
    }
    expect(body.participant_id).toMatch(/^coworker-dsh:d:dsh:[A-Za-z0-9_-]+$/)
    expect(body.negotiated_protocol_version).toBe(1)
    expect(body.active).toBe(false)

    const listed = await fetch(`${baseUrl}/api/communicate/register`, {
      headers: { authorization: 'Bearer comm-tok' },
    })
    expect(listed.status).toBe(200)
    const list = (await listed.json()) as {
      registrations: Array<{ registration_id: string; kind: string; active: boolean }>
    }
    expect(list.registrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          registration_id: body.registration_id,
          kind: 'coworker-dsh',
          active: false,
        }),
      ]),
    )
  })

  it('guards coworker-dsh streams with the communication token and desktop policy', async () => {
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'admin-fallback',
      explicit: false,
    })
    const { port, inbound, streamHub, traffic } = await bootTestServer({ tokens })
    const participantId = 'coworker-dsh:d:dsh:x1'
    const url = `ws://127.0.0.1:${port}/ws/${encodeURIComponent(participantId)}`

    expect(await handshakeStatus(url)).toBe(401)
    expect(await handshakeStatus(url, { authorization: 'Bearer wrong' })).toBe(401)
    expect(streamHub.hasWebsocket(participantId)).toBe(false)

    const client = new TestClient(url, { authorization: 'Bearer admin-fallback' })
    await client.opened()
    expect(streamHub.hasWebsocket(participantId)).toBe(true)
    client.send('raw dsh text')
    expect(await waitFor(() => Boolean(streamHub.activityFor(participantId).received))).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(inbound).toEqual([])
    expect(traffic.recent(5)).toEqual([])
    client.socket.close()
  })

  it('requires a token for Desktop identities even when no explicit token is configured', async () => {
    // `explicit: false` keeps generic endpoints open, matching a token-less desktop profile.
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'admin-fallback',
      explicit: false,
    })
    const { port, streamHub } = await bootTestServer({ tokens })

    const generic = new TestClient(`ws://127.0.0.1:${port}/ws/alice`)
    await generic.opened()
    expect(streamHub.hasWebsocket('alice')).toBe(true)
    generic.socket.close()

    const desktopUrl = `ws://127.0.0.1:${port}/ws/${encodeURIComponent('coworker-desktop:d:claude:x1')}`
    expect(await handshakeStatus(desktopUrl)).toBe(401)
    expect(await handshakeStatus(desktopUrl, { authorization: 'Bearer wrong' })).toBe(401)
    expect(streamHub.hasWebsocket('coworker-desktop:d:claude:x1')).toBe(false)

    const desktop = new TestClient(desktopUrl, { authorization: 'Bearer admin-fallback' })
    await desktop.opened()
    expect(streamHub.hasWebsocket('coworker-desktop:d:claude:x1')).toBe(true)
    desktop.socket.close()
  })

  it('answers 503 for a Desktop identity when no token is configured at all', async () => {
    const { port } = await bootTestServer({ tokens: new CommunicationTokenRegistry() })
    const desktopUrl = `ws://127.0.0.1:${port}/ws/${encodeURIComponent('coworker-desktop:d:a:x')}`
    // Missing credentials are reported before the unconfigured state, as in Python.
    expect(await handshakeStatus(desktopUrl)).toBe(401)
    expect(await handshakeStatus(desktopUrl, { authorization: 'Bearer anything' })).toBe(503)
  })

  it('answers 400 for a malformed participant id without taking the server down', async () => {
    const { port, streamHub } = await bootTestServer()
    expect(await handshakeStatus(`ws://127.0.0.1:${port}/ws/%E0%A4%A?token=comm-tok`)).toBe(400)
    expect(await handshakeStatus(`ws://127.0.0.1:${port}/ws/%20?token=comm-tok`)).toBe(400)
    // The upgrade handler survived and still accepts a valid connection.
    const client = new TestClient(`ws://127.0.0.1:${port}/ws/alice?token=comm-tok`)
    await client.opened()
    expect(streamHub.hasWebsocket('alice')).toBe(true)
    client.socket.close()
  })

  it('keeps the first WebSocket and rejects a duplicate with a notice before closing 1008', async () => {
    const { port, streamHub } = await bootTestServer()
    const url = `ws://127.0.0.1:${port}/ws/alice?token=comm-tok`
    const first = new TestClient(url)
    await first.opened()
    expect(streamHub.send('alice', { type: 'chat.reply', content: 'for the owner' })).toBe(true)
    expect(await first.nextMessage()).toContain('for the owner')

    const duplicate = new TestClient(url)
    await duplicate.opened()
    expect(await duplicate.nextMessage()).toBe(
      tr('api.desktop.connection_rejected', { participant: 'alice' }),
    )
    expect(await duplicate.closed()).toBe(1008)
    expect(first.open).toBe(true)
    expect(streamHub.hasWebsocket('alice')).toBe(true)

    // The owner keeps receiving after the duplicate was turned away.
    expect(streamHub.send('alice', { type: 'chat.reply', content: 'still yours' })).toBe(true)
    expect(await first.nextMessage()).toContain('still yours')

    // Once the owner leaves, the participant id becomes available again.
    const firstClosed = first.closed()
    first.socket.close()
    await firstClosed
    expect(await waitFor(() => !streamHub.hasLiveConnection('alice'))).toBe(true)
    const rejoined = new TestClient(url)
    await rejoined.opened()
    expect(streamHub.hasWebsocket('alice')).toBe(true)
    rejoined.socket.close()
  })

  it('rejects a later SSE stream with X-Connection-Rejected and one rejection event', async () => {
    const { baseUrl, streamHub } = await bootTestServer()
    const ownerAbort = new AbortController()
    const owner = await fetch(`${baseUrl}/sse/alice?token=comm-tok`, { signal: ownerAbort.signal })
    expect(owner.status).toBe(200)
    expect(owner.headers.get('x-connection-rejected')).toBeNull()
    const ownerReader = await readSseHead(owner)

    const duplicate = await fetch(`${baseUrl}/sse/alice?token=comm-tok`)
    expect(duplicate.status).toBe(200)
    expect(duplicate.headers.get('x-connection-rejected')).toBe('duplicate-participant')
    expect(duplicate.headers.get('content-type')).toContain('text/event-stream')
    expect(duplicate.headers.get('cache-control')).toBe('no-cache')
    const duplicateBody = await duplicate.text()
    // One rejection event, then the stream ends on its own (`.text()` resolved).
    expect(duplicateBody).toBe(
      `retry: 60000\ndata: ${tr('api.desktop.connection_rejected', { participant: 'alice' })}\n\n`,
    )

    // The owner still receives pushes, and outbound frames carry the `message` field.
    const pushed = ownerReader.read()
    expect(streamHub.send('alice', { type: 'chat.reply', content: 'owner only' })).toBe(true)
    const pushedText = new TextDecoder().decode((await pushed).value)
    expect(pushedText).toContain('"message":"owner only"')
    expect(pushedText).toContain('"content":"owner only"')

    ownerAbort.abort()
    await ownerReader.cancel().catch(() => {})
  })

  it('treats WebSocket and SSE as the same first-come-first-served slot', async () => {
    const { baseUrl, port, streamHub } = await bootTestServer()
    const ws = new TestClient(`ws://127.0.0.1:${port}/ws/shared?token=comm-tok`)
    await ws.opened()

    const sseDuplicate = await fetch(`${baseUrl}/sse/shared?token=comm-tok`)
    expect(sseDuplicate.headers.get('x-connection-rejected')).toBe('duplicate-participant')
    await sseDuplicate.text()
    expect(streamHub.hasWebsocket('shared')).toBe(true)

    const wsClosed = ws.closed()
    ws.socket.close()
    await wsClosed
    expect(await waitFor(() => !streamHub.hasLiveConnection('shared'))).toBe(true)

    const sseAbort = new AbortController()
    const sse = await fetch(`${baseUrl}/sse/shared?token=comm-tok`, { signal: sseAbort.signal })
    expect(sse.status).toBe(200)
    expect(sse.headers.get('x-connection-rejected')).toBeNull()
    const reader = await readSseHead(sse)

    const wsDuplicate = new TestClient(`ws://127.0.0.1:${port}/ws/shared?token=comm-tok`)
    await wsDuplicate.opened()
    expect(await wsDuplicate.nextMessage()).toBe(
      tr('api.desktop.connection_rejected', { participant: 'shared' }),
    )
    expect(await wsDuplicate.closed()).toBe(1008)
    expect(streamHub.connectedParticipants()).toEqual(['shared'])

    sseAbort.abort()
    await reader.cancel().catch(() => {})
  })

  it('releases the SSE slot as soon as the client disconnects', async () => {
    const { baseUrl, streamHub } = await bootTestServer()
    const firstAbort = new AbortController()
    const first = await fetch(`${baseUrl}/sse/alice?token=comm-tok`, { signal: firstAbort.signal })
    const reader = await readSseHead(first)
    expect(streamHub.hasLiveConnection('alice')).toBe(true)

    firstAbort.abort()
    await reader.cancel().catch(() => {})
    expect(await waitFor(() => !streamHub.hasLiveConnection('alice'))).toBe(true)

    const second = await fetch(`${baseUrl}/sse/alice?token=comm-tok`, {
      signal: AbortSignal.timeout(5_000),
    })
    expect(second.status).toBe(200)
    expect(second.headers.get('x-connection-rejected')).toBeNull()
    await second.body!.cancel()
  })

  it('pings WebSocket clients from the server and drops a socket that never pongs', async () => {
    const { port, streamHub } = await bootTestServer({ heartbeatMs: 40 })
    const url = `ws://127.0.0.1:${port}/ws/pinger?token=comm-tok`

    // A client that swallows pongs is terminated after it misses a ping.
    const silent = new TestClient(url.replace('pinger', 'silent'), undefined, false)
    await silent.opened()
    expect(await silent.closed()).toBe(1006)
    expect(await waitFor(() => !streamHub.hasWebsocket('silent'))).toBe(true)

    // A client that answers pongs stays connected and keeps receiving server pings.
    const healthy = new TestClient(url)
    await healthy.opened()
    expect(await waitFor(() => healthy.pings.length >= 2, 3_000)).toBe(true)
    expect(healthy.open).toBe(true)
    expect(streamHub.hasWebsocket('pinger')).toBe(true)
    healthy.socket.close()
  })
})
