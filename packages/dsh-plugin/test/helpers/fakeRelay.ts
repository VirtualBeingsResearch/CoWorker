import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { WebSocket, WebSocketServer } from 'ws'
import {
  RelayClient,
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  exportRelayPrivateKeyText,
  generateRelayCommunicationToken,
  generateRelayInstanceKeyPair,
  loadRelayPublicKey,
  relayChallengePayload,
  relayKeySyncPayload,
  relayPublicKeyText,
  relaySessionPayload,
  signRelayText,
  verifyRelayText,
  type RelayWebSocketLike,
  type RuntimeConfig,
} from '@coworker/core'

const PROTOCOL = 1
const DEBUG = process.env['DEBUG_FAKE_RELAY'] === '1'

function debug(...values: unknown[]): void {
  if (DEBUG) console.error('[fake-relay]', ...values)
}

type Json = Record<string, unknown>

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function sendJson(ws: WebSocket, value: Json): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value))
}

function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error('timed out waiting for condition'))
      }
    }, 10)
    timer.unref?.()
  })
}

interface FakeRelayOptions {
  readonly instanceId: string
  readonly token: string
  readonly mode: 'proxy' | 'rogue'
  readonly rogueToken?: string
}

/**
 * In-memory Relay that speaks the real control and desktop wire protocols.
 * In `proxy` mode it forwards desktop ciphertext to a live `RelayClient`; in
 * `rogue` mode it terminates the inner TLS with a certificate derived from a
 * different token, which must be rejected by the client's pinned public key.
 */
class FakeRelay {
  private readonly server: Server
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly options: FakeRelayOptions
  private readonly instancePublicKey: string
  private readonly relayKeys = generateRelayInstanceKeyPair()
  private readonly sessions = new Map<string, WebSocket>()
  private readonly desktopBySession = new Map<string, WebSocket>()
  private control: WebSocket | null = null
  private controlConnectionId = ''
  private authPublicKey = ''
  private controlAuthenticated = false
  private authKeySynced = false
  proofReceived = false
  port = 0

  constructor(options: FakeRelayOptions) {
    this.options = options
    this.instancePublicKey = relayPublicKeyText(
      deriveRelayPrivateKey(options.token, options.instanceId, 'relay-entry-auth'),
    )
    this.server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/_relay/v1/coworker') {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.acceptControl(ws))
        return
      }
      const match = /^\/i\/([^/]+)\/_relay\/v1\/connect$/.exec(url.pathname)
      if (match && match[1] === this.options.instanceId) {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.acceptDesktop(ws))
        return
      }
      socket.destroy()
    })
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('fake relay did not bind')
    this.port = address.port
    return this.port
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get relayPublicKey(): string {
    return this.relayKeys.publicKeyText
  }

  async waitUntilReady(): Promise<void> {
    await waitFor(() => this.controlAuthenticated && this.authKeySynced)
  }

  async stop(): Promise<void> {
    for (const ws of [...this.sessions.values(), ...this.desktopBySession.values()]) {
      try {
        ws.close(1000, 'fake relay stopping')
      } catch {
        // already closed
      }
    }
    this.sessions.clear()
    this.desktopBySession.clear()
    this.control?.close(1000, 'fake relay stopping')
    this.control = null
    this.wss.close()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private acceptControl(ws: WebSocket): void {
    this.control = ws
    const connectionId = randomBytes(16).toString('base64url')
    this.controlConnectionId = connectionId
    const nonce = randomBytes(32).toString('base64url')
    const epoch = 0
    const expiresAt = nowSeconds() + 30
    const payload = relayChallengePayload(
      'control',
      this.options.instanceId,
      connectionId,
      nonce,
      epoch,
      expiresAt,
    )
    sendJson(ws, {
      type: 'control_challenge',
      protocol_version: PROTOCOL,
      instance_id: this.options.instanceId,
      connection_id: connectionId,
      nonce,
      epoch,
      expires_at: expiresAt,
      signature: signRelayText(this.relayKeys.privateKey, payload),
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const raw = Buffer.from(data as Buffer)
        debug('control binary', raw.byteLength)
        if (raw.byteLength < 17) return
        const sessionId = raw.subarray(0, 16).toString('hex')
        const desktop = this.desktopBySession.get(sessionId)
        debug('control forward', sessionId, Boolean(desktop), desktop?.readyState)
        if (desktop && desktop.readyState === WebSocket.OPEN) desktop.send(raw.subarray(16))
        return
      }
      let message: Json
      try {
        message = JSON.parse(Buffer.from(data as Buffer).toString('utf8')) as Json
      } catch {
        return
      }
      if (message['type'] === 'control_proof') {
        const proofPayload = relayChallengePayload(
          'control',
          this.options.instanceId,
          connectionId,
          nonce,
          epoch,
          expiresAt,
        )
        const valid = verifyRelayText(
          loadRelayPublicKey(this.instancePublicKey),
          proofPayload,
          text(message['signature']),
        )
        if (!valid) {
          ws.close(1008, 'invalid control proof')
          return
        }
        sendJson(ws, {
          type: 'control_ready',
          protocol_version: PROTOCOL,
          instance_id: this.options.instanceId,
          connection_id: connectionId,
        })
        this.controlAuthenticated = true
        return
      }
      if (message['type'] === 'auth_key') {
        const publicKey = text(message['public_key'])
        const keyPayload = relayKeySyncPayload(
          this.options.instanceId,
          connectionId,
          publicKey,
          Number(message['epoch']),
        )
        const valid = verifyRelayText(
          loadRelayPublicKey(this.instancePublicKey),
          keyPayload,
          text(message['signature']),
        )
        if (!valid) {
          ws.close(1008, 'invalid auth key')
          return
        }
        this.authPublicKey = publicKey
        this.authKeySynced = true
        sendJson(ws, {
          type: 'auth_key_ack',
          protocol_version: PROTOCOL,
          epoch: Number(message['epoch']),
        })
        return
      }
      if (message['type'] === 'pong') return
    })
    ws.on('close', () => {
      if (this.control === ws) {
        this.control = null
        this.controlAuthenticated = false
        this.authKeySynced = false
      }
    })
  }

  private acceptDesktop(ws: WebSocket): void {
    const connectionId = randomBytes(16).toString('base64url')
    const nonce = randomBytes(32).toString('base64url')
    const epoch = 0
    const expiresAt = nowSeconds() + 30
    sendJson(ws, {
      type: 'auth_challenge',
      protocol_version: PROTOCOL,
      instance_id: this.options.instanceId,
      connection_id: connectionId,
      nonce,
      epoch,
      expires_at: expiresAt,
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.handleDesktopBinary(ws, Buffer.from(data as Buffer))
        return
      }
      let message: Json
      try {
        message = JSON.parse(Buffer.from(data as Buffer).toString('utf8')) as Json
      } catch {
        return
      }
      if (message['type'] === 'auth_proof') {
        if (message['connection_id'] !== connectionId) {
          ws.close(1008, 'invalid connection id')
          return
        }
        const payload = relayChallengePayload(
          'desktop',
          this.options.instanceId,
          connectionId,
          nonce,
          epoch,
          expiresAt,
        )
        const key = this.options.mode === 'rogue' ? this.instancePublicKey : this.authPublicKey
        const valid = key
          ? verifyRelayText(loadRelayPublicKey(key), payload, text(message['signature']))
          : false
        if (!valid) {
          this.proofReceived = true
          ws.close(1008, 'invalid desktop proof')
          return
        }
        this.proofReceived = true
        const sessionId = randomBytes(16).toString('hex')
        debug('desktop authenticated', sessionId)
        this.desktopBySession.set(sessionId, ws)
        this.sessions.set(sessionId, ws)
        if (this.options.mode === 'proxy') {
          const control = this.control
          if (!control) {
            ws.close(1011, 'control is offline')
            return
          }
          const openPayload = relaySessionPayload(
            'session-open',
            this.options.instanceId,
            this.controlConnectionId,
            sessionId,
            '127.0.0.1',
            this.publicOrigin,
          )
          sendJson(control, {
            type: 'session_open',
            protocol_version: PROTOCOL,
            instance_id: this.options.instanceId,
            connection_id: this.controlConnectionId,
            session_id: sessionId,
            source_ip: '127.0.0.1',
            public_origin: this.publicOrigin,
            signature: signRelayText(this.relayKeys.privateKey, openPayload),
          })
          sendJson(ws, {
            type: 'auth_ok',
            protocol_version: PROTOCOL,
            session_id: sessionId,
            epoch,
          })
          ws.on('close', () => {
            this.desktopBySession.delete(sessionId)
            this.sessions.delete(sessionId)
            const closePayload = relaySessionPayload(
              'session-close',
              this.options.instanceId,
              this.controlConnectionId,
              sessionId,
              '127.0.0.1',
              this.publicOrigin,
            )
            sendJson(control, {
              type: 'session_close',
              protocol_version: PROTOCOL,
              instance_id: this.options.instanceId,
              connection_id: this.controlConnectionId,
              session_id: sessionId,
              source_ip: '127.0.0.1',
              public_origin: this.publicOrigin,
              signature: signRelayText(this.relayKeys.privateKey, closePayload),
            })
          })
          return
        }
        this.startRogueTls(ws, sessionId)
        sendJson(ws, {
          type: 'auth_ok',
          protocol_version: PROTOCOL,
          session_id: sessionId,
          epoch,
        })
      }
    })
  }

  private handleDesktopBinary(ws: WebSocket, data: Buffer): void {
    debug('desktop binary', data.byteLength)
    const rogue = this.rogueSockets.get(ws)
    if (rogue) {
      rogue.push(data)
      return
    }
    const sessionId = [...this.desktopBySession.entries()].find(([, socket]) => socket === ws)?.[0]
    const control = this.control
    if (!sessionId || !control) return
    const frame = Buffer.concat([Buffer.from(sessionId, 'hex'), data])
    control.send(frame)
  }

  private readonly rogueSockets = new Map<WebSocket, Duplex>()

  private startRogueTls(ws: WebSocket, _sessionId: string): void {
    const rogueToken = this.options.rogueToken ?? generateRelayCommunicationToken()
    const certificate = deriveRelayServerCertificate(rogueToken, this.options.instanceId)
    const duplex = new Duplex({
      read() {
        // Pushed from WebSocket frames.
      },
      write: (chunk: Buffer, _encoding, callback) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk)
        callback()
      },
    })
    this.rogueSockets.set(ws, duplex)
    const server = new tls.TLSSocket(duplex, {
      isServer: true,
      cert: certificate.certPem,
      key: certificate.keyPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
    })
    server.on('error', () => {
      try {
        ws.close()
      } catch {
        // already closed
      }
    })
    server.on('data', () => {
      // The rogue server never completes the Coworker proof handshake.
    })
    ws.on('close', () => {
      this.rogueSockets.delete(ws)
      server.destroy()
      duplex.destroy()
    })
  }

  get publicOrigin(): string {
    return `http://127.0.0.1:${this.port}`
  }
}

function runtimeConfigFor(options: {
  port: number
  instanceId: string
  token: string
  relayPublicKey: string
}): RuntimeConfig {
  const instanceKey = deriveRelayPrivateKey(options.token, options.instanceId, 'relay-entry-auth')
  return {
    relay: {
      enabled: true,
      url: `http://127.0.0.1:${options.port}`,
      instanceId: options.instanceId,
      instancePrivateKey: exportRelayPrivateKeyText(instanceKey),
      relayPublicKey: options.relayPublicKey,
      authEpoch: 0,
    },
    api: { communicationToken: options.token },
    admin: { configFile: '' },
  } as unknown as RuntimeConfig
}

function dispatch(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/status') {
    return Promise.resolve(
      Response.json({
        is_running: true,
        model: 'relay-test-model',
        identity: { name: 'Relay Test Coworker' },
      }),
    )
  }
  if (url.pathname === '/messages') {
    return request.json().then((body: unknown) => Response.json({ echo: body }))
  }
  if (url.pathname.startsWith('/sse/')) {
    const encoder = new TextEncoder()
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const timer = setInterval(() => {
          if (sent >= 3) {
            clearInterval(timer)
            controller.close()
            return
          }
          sent += 1
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ seq: sent })}\n\n`))
        }, 20)
        timer.unref?.()
      },
    })
    return Promise.resolve(
      new Response(stream, {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      }),
    )
  }
  return Promise.resolve(Response.json({ detail: 'not found' }, { status: 404 }))
}

function createRelayClient(relay: FakeRelay, instanceId: string, token: string): RelayClient {
  const client = new RelayClient({
    config: runtimeConfigFor({
      port: relay.port,
      instanceId,
      token,
      relayPublicKey: relay.relayPublicKey,
    }),
    dispatchRequest: dispatch,
    onPersist: () => {},
    createWebSocket: (url) => new WebSocket(url) as unknown as RelayWebSocketLike,
  })
  return client
}

export { FakeRelay, createRelayClient, waitFor, type FakeRelayOptions }
