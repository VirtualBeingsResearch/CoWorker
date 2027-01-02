import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { trRelay as tr } from '../i18n.js'
import { getLogger, type RuntimeConfig } from '@coworker/core'
import { deepMerge, loadAdminOverrides, writeAdminOverrides } from '@coworker/core'
import {
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  exportRelayPrivateKeyText,
  generateRelayCommunicationToken,
  generateRelayInstanceKeyPair,
  isRelaySafeToken,
  loadRelayPrivateKey,
  loadRelayPublicKey,
  relayB64Encode,
  relayChallengePayload,
  relayClientProofPayload,
  relayKeySyncPayload,
  relayPairOkPayload,
  relayPairPayload,
  relayPublicKeyText,
  relaySessionPayload,
  signRelayText,
  verifyRelayText,
} from './crypto.js'
import { resolveRelayRequestUrl } from './policy.js'
import { encodeRelayFrame, RelayFrameDecoder, RelayFrameType, type RelayFrame } from './protocol.js'

const RELAY_PROTOCOL = 1
const MAX_OUTER_FRAME = 256 * 1024
const MAX_REQUEST_BODY = 32 * 1024 * 1024
const MAX_CONCURRENT_STREAMS = 64
const MAX_HEADERS = 128
const MAX_HEADER_BYTES = 64 * 1024
const HTTP_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const INSTANCE_ID_RE = /^cw_[A-Za-z0-9_-]{8,80}$/
const PAIRING_CODE_RE = /^pair_([A-Za-z0-9_-]{8,80})\.([A-Za-z0-9_-]{40,80})$/

const log = getLogger('core.relay.client')

/** An error's text the way Python's relay logged it: `str(error)[:300]`. */
function rejectionText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300)
}

export class RelayConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayConnectionError'
  }
}

export interface RelayWebSocketLike {
  readonly readyState: number
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(
    type: 'close',
    listener: (event: { code?: number; reason?: string }) => void,
  ): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
}

export interface RelayClientOptions {
  config: RuntimeConfig
  dispatchRequest?: (request: Request) => Promise<Response>
  onCommunicationTokenUpdated?: (token: string) => void
  onPersist?: (relayConfig: RuntimeConfig['relay'], communicationToken: string) => void
  createWebSocket?: (url: string) => RelayWebSocketLike
}

function nowIso(): string {
  return new Date().toISOString()
}

function websocketUrl(baseUrl: string, wsPath: string): string {
  const parsed = new URL(baseUrl)
  const scheme = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${parsed.host}${wsPath}`
}

function validatedHeaders(rawHeaders: unknown): Array<[string, string]> {
  if (!Array.isArray(rawHeaders) || rawHeaders.length > MAX_HEADERS) {
    throw new RelayConnectionError('invalid Relay request headers')
  }
  const out: Array<[string, string]> = []
  let total = 0
  for (const item of rawHeaders) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== 'string' ||
      typeof item[1] !== 'string'
    ) {
      throw new RelayConnectionError('invalid Relay request header')
    }
    const name = item[0]
    const value = item[1]
    if (!HTTP_TOKEN_RE.test(name) || /[\r\n]/.test(value)) {
      throw new RelayConnectionError('invalid Relay request header')
    }
    total += Buffer.byteLength(name, 'ascii') + Buffer.byteLength(value, 'latin1')
    if (total > MAX_HEADER_BYTES) {
      throw new RelayConnectionError('Relay request headers are too large')
    }
    out.push([name.toLowerCase(), value])
  }
  return out
}

interface ActiveStreamState {
  controller: AbortController
  bodyChunks: Buffer[]
  bodyBytes: number
  metadata: Record<string, unknown>
}

class RelayTlsSession {
  readonly sessionId: string
  readonly connectionId: string
  readonly sourceIp: string
  readonly publicOrigin: string

  private readonly owner: RelayClient
  private readonly token: string
  private readonly duplex: Duplex
  private readonly tlsSocket: tls.TLSSocket
  private readonly decoder = new RelayFrameDecoder()
  private readonly streams = new Map<number, ActiveStreamState>()
  private handshakeComplete = false
  private authenticated = false
  private challenge = ''
  private closed = false

  constructor(
    owner: RelayClient,
    sessionId: string,
    connectionId: string,
    sourceIp: string,
    publicOrigin: string,
    certPem: string,
    keyPem: string,
    token: string,
  ) {
    this.owner = owner
    this.sessionId = sessionId
    this.connectionId = connectionId
    this.sourceIp = sourceIp
    this.publicOrigin = publicOrigin
    this.token = token

    this.duplex = new Duplex({
      read() {
        // Data pushed via feed()
      },
      write: (chunk: Buffer, _encoding, callback) => {
        void owner
          .sendSessionData(sessionId, Buffer.from(chunk))
          .then(() => callback())
          .catch((err) => callback(err instanceof Error ? err : new Error(String(err))))
      },
    })

    this.tlsSocket = new tls.TLSSocket(this.duplex, {
      isServer: true,
      cert: certPem,
      key: keyPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
    })

    this.tlsSocket.on('secure', () => {
      if (this.closed) return
      this.handshakeComplete = true
      this.challenge = relayB64Encode(randomBytes(32))
      this.sendFrame({
        kind: RelayFrameType.CLIENT_PROOF_CHALLENGE,
        streamId: 0,
        payload: Buffer.from(
          JSON.stringify({
            instance_id: this.owner.instanceId,
            session_id: this.sessionId,
            nonce: this.challenge,
          }),
          'utf8',
        ),
      })
    })

    this.tlsSocket.on('data', (chunk: Buffer) => {
      void this.onPlaintext(chunk).catch((err: unknown) => {
        log.warn('Relay E2EE session rejected:', rejectionText(err))
        void this.close()
      })
    })

    this.tlsSocket.on('error', (err) => {
      if (!this.closed) log.warn('Relay E2EE session rejected:', rejectionText(err))
      void this.close()
    })

    this.tlsSocket.on('end', () => {
      void this.close()
    })
  }

  feed(encrypted: Uint8Array): void {
    if (this.closed) return
    this.duplex.push(Buffer.from(encrypted))
  }

  private async onPlaintext(chunk: Buffer): Promise<void> {
    if (this.closed || !this.handshakeComplete) return
    const frames = this.decoder.feed(chunk)
    for (const frame of frames) {
      await this.handleFrame(frame)
    }
  }

  private async handleFrame(frame: RelayFrame): Promise<void> {
    if (!this.authenticated) {
      if (frame.kind !== RelayFrameType.CLIENT_PROOF || frame.streamId !== 0) {
        throw new RelayConnectionError('inner client proof is required')
      }
      const payload = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>
      const signature = String(payload['signature'] ?? '')
      const proofPriv = deriveRelayPrivateKey(
        this.token,
        this.owner.instanceId,
        'inner-client-proof',
      )
      const ok = verifyRelayText(
        proofPriv,
        relayClientProofPayload(this.owner.instanceId, this.sessionId, this.challenge),
        signature,
      )
      if (!ok) {
        throw new RelayConnectionError('invalid inner client proof')
      }
      this.authenticated = true
      this.sendFrame({
        kind: RelayFrameType.CLIENT_READY,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ protocol_version: RELAY_PROTOCOL }), 'utf8'),
      })
      return
    }

    if (frame.kind === RelayFrameType.REQUEST_START) {
      if (frame.streamId === 0 || this.streams.has(frame.streamId)) {
        throw new RelayConnectionError('invalid or duplicate Relay stream')
      }
      if (this.streams.size >= MAX_CONCURRENT_STREAMS) {
        throw new RelayConnectionError('too many concurrent Relay streams')
      }
      const metadata = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>
      this.streams.set(frame.streamId, {
        controller: new AbortController(),
        bodyChunks: [],
        bodyBytes: 0,
        metadata,
      })
    } else if (frame.kind === RelayFrameType.REQUEST_BODY) {
      const st = this.streams.get(frame.streamId)
      if (st) {
        st.bodyBytes += frame.payload.byteLength
        if (st.bodyBytes > MAX_REQUEST_BODY) {
          throw new RelayConnectionError('Relay request body exceeds the limit')
        }
        st.bodyChunks.push(frame.payload)
      }
    } else if (frame.kind === RelayFrameType.REQUEST_END) {
      const st = this.streams.get(frame.streamId)
      if (st) {
        void this.dispatch(frame.streamId, st)
      }
    } else if (frame.kind === RelayFrameType.REQUEST_CANCEL) {
      const st = this.streams.get(frame.streamId)
      if (st) {
        st.controller.abort()
        this.streams.delete(frame.streamId)
      }
    } else if (frame.kind === RelayFrameType.PING) {
      this.sendFrame({
        kind: RelayFrameType.PONG,
        streamId: 0,
        payload: frame.payload,
      })
    } else {
      throw new RelayConnectionError('unexpected inner Relay frame')
    }
  }

  private async dispatch(streamId: number, st: ActiveStreamState): Promise<void> {
    const requestId = randomUUID()
    try {
      const rawMethod = st.metadata['method']
      const method = typeof rawMethod === 'string' ? rawMethod.toUpperCase() : ''
      const url = resolveRelayRequestUrl(method, st.metadata['path'], st.metadata['target'])
      if (!url) {
        this.sendSimpleError(streamId, 404, 'relay_route_not_exposed')
        return
      }
      const headersList = validatedHeaders(st.metadata['headers'] ?? [])
      const headers = new Headers()
      for (const [k, v] of headersList) {
        headers.append(k, v)
      }
      const cleanOrigin = this.publicOrigin.replace(/\/+$/, '')
      const publicTarget = `/i/${this.owner.instanceId}${url.href.slice(url.origin.length)}`
      const originalUrl = `${cleanOrigin}${publicTarget}`
      const originUrl = new URL(this.publicOrigin)
      headers.set('x-coworker-relay', 'v1')
      headers.set('x-coworker-relay-instance', this.owner.instanceId)
      headers.set('x-coworker-relay-request-id', requestId)
      headers.set('x-coworker-relay-original-url', originalUrl)
      headers.set('x-coworker-relay-original-target', publicTarget)
      headers.set(
        'forwarded',
        `for="${this.sourceIp}";proto=${originUrl.protocol.replace(/:$/, '')};host=${originUrl.host}`,
      )

      const body =
        method === 'GET' || method === 'HEAD' || st.bodyChunks.length === 0
          ? undefined
          : new Uint8Array(Buffer.concat(st.bodyChunks))
      const request = new Request(url, {
        method,
        headers,
        body,
        signal: st.controller.signal,
      })

      const response = await this.owner.dispatchLocalRequest(request)
      const respHeaders: Array<[string, string]> = []
      response.headers.forEach((value, name) => {
        const lower = name.toLowerCase()
        if (lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length') {
          return
        }
        respHeaders.push([name, value])
      })
      respHeaders.push(['x-coworker-relay-request-id', requestId])

      this.sendFrame({
        kind: RelayFrameType.RESPONSE_START,
        streamId,
        payload: Buffer.from(
          JSON.stringify({ status: response.status, headers: respHeaders }),
          'utf8',
        ),
      })

      if (response.body) {
        const reader = response.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          const buf = Buffer.from(value)
          for (let offset = 0; offset < buf.byteLength; offset += 64 * 1024) {
            this.sendFrame({
              kind: RelayFrameType.RESPONSE_BODY,
              streamId,
              payload: buf.subarray(offset, offset + 64 * 1024),
            })
          }
        }
      }
      this.sendFrame({
        kind: RelayFrameType.RESPONSE_END,
        streamId,
        payload: Buffer.alloc(0),
      })
    } catch (err) {
      if (!st.controller.signal.aborted) {
        log.error('Relay E2EE request failed', err)
        const name = err instanceof Error ? err.name : 'Error'
        this.sendFrame({
          kind: RelayFrameType.RESPONSE_ERROR,
          streamId,
          payload: Buffer.from(JSON.stringify({ error: name }), 'utf8'),
        })
      }
    } finally {
      this.streams.delete(streamId)
    }
  }

  private sendSimpleError(streamId: number, status: number, code: string): void {
    const body = Buffer.from(JSON.stringify({ error: code }), 'utf8')
    this.sendFrame({
      kind: RelayFrameType.RESPONSE_START,
      streamId,
      payload: Buffer.from(
        JSON.stringify({
          status,
          headers: [
            ['content-type', 'application/json'],
            ['content-length', String(body.byteLength)],
          ],
        }),
        'utf8',
      ),
    })
    this.sendFrame({ kind: RelayFrameType.RESPONSE_BODY, streamId, payload: body })
    this.sendFrame({ kind: RelayFrameType.RESPONSE_END, streamId, payload: Buffer.alloc(0) })
  }

  private sendFrame(frame: RelayFrame): void {
    if (this.closed) return
    const plain = encodeRelayFrame(frame)
    this.tlsSocket.write(plain)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const st of this.streams.values()) {
      st.controller.abort()
    }
    this.streams.clear()
    try {
      this.tlsSocket.destroy()
    } catch {
      // ignore
    }
    try {
      this.duplex.destroy()
    } catch {
      // ignore
    }
  }
}

function defaultCreateWebSocket(url: string): RelayWebSocketLike {
  const WsCtor = (
    globalThis as unknown as {
      WebSocket?: new (u: string) => RelayWebSocketLike & { binaryType: 'arraybuffer' | 'blob' }
    }
  ).WebSocket
  if (!WsCtor) {
    throw new RelayConnectionError('WebSocket constructor is not available')
  }
  const socket = new WsCtor(url)
  socket.binaryType = 'arraybuffer'
  return socket
}

async function wsConnect(
  createWs: (url: string) => RelayWebSocketLike,
  url: string,
  timeoutMs = 15_000,
): Promise<{
  ws: RelayWebSocketLike
  nextMessage: () => Promise<string | Buffer>
  sendText: (text: string) => void
  sendBytes: (buf: Buffer) => void
  close: (code?: number, reason?: string) => void
}> {
  const ws = createWs(url)
  const queue: Array<string | Buffer> = []
  const waiters: Array<{ resolve: (v: string | Buffer) => void; reject: (err: Error) => void }> = []
  let closedError: Error | null = null

  ws.addEventListener('message', (evt) => {
    const raw = evt.data
    const item =
      typeof raw === 'string'
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw)
          : Buffer.isBuffer(raw)
            ? raw
            : raw instanceof Uint8Array
              ? Buffer.from(raw)
              : String(raw ?? '')
    const waiter = waiters.shift()
    if (waiter) {
      waiter.resolve(item)
    } else {
      queue.push(item)
    }
  })

  ws.addEventListener('close', (evt) => {
    const err = new RelayConnectionError(
      evt.reason || `WebSocket closed (${evt.code ?? 'unknown'})`,
    )
    closedError = err
    while (waiters.length > 0) {
      waiters.shift()!.reject(err)
    }
  })

  ws.addEventListener('error', (evt) => {
    const err =
      evt instanceof Error ? evt : new RelayConnectionError('Relay WebSocket connection failed')
    closedError = err
    while (waiters.length > 0) {
      waiters.shift()!.reject(err)
    }
  })

  await new Promise<void>((resolve, reject) => {
    if (ws.readyState === 1) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      reject(new RelayConnectionError('Relay WebSocket open timed out'))
    }, timeoutMs)
    timer.unref?.()
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener('error', (evt) => {
      clearTimeout(timer)
      reject(
        evt instanceof Error ? evt : new RelayConnectionError('Relay WebSocket connection failed'),
      )
    })
    ws.addEventListener('close', (evt) => {
      clearTimeout(timer)
      reject(new RelayConnectionError(evt.reason || `WebSocket closed (${evt.code ?? 'unknown'})`))
    })
  })

  return {
    ws,
    nextMessage() {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift()!)
      }
      if (closedError) {
        return Promise.reject(closedError)
      }
      return new Promise<string | Buffer>((resolve, reject) => {
        waiters.push({ resolve, reject })
      })
    },
    sendText(text: string) {
      ws.send(text)
    },
    sendBytes(buf: Buffer) {
      ws.send(buf)
    },
    close(code = 1000, reason = '') {
      try {
        ws.close(code, reason)
      } catch {
        // ignore
      }
    },
  }
}

export class RelayClient {
  private readonly config: RuntimeConfig
  private dispatchRequest: (request: Request) => Promise<Response>
  private readonly onCommunicationTokenUpdated?: (token: string) => void
  private readonly onPersist?: (
    relayConfig: RuntimeConfig['relay'],
    communicationToken: string,
  ) => void
  private readonly createWebSocket: (url: string) => RelayWebSocketLike

  private supervisorPromise: Promise<void> | null = null
  private currentSocket: Awaited<ReturnType<typeof wsConnect>> | null = null
  private stopping = false
  private wakeResolver: (() => void) | null = null

  private _status = 'disabled'
  private _lastError = ''
  private _connectedAt = ''
  private _lastHeartbeat = ''
  private _latencyMs: number | null = null
  private _connectionId = ''
  private _authKeySynced = false
  private _seenSessionIds = new Set<string>()
  private _pendingToken: string | null = null
  private _rotationDoneResolver: (() => void) | null = null
  private _sessions = new Map<string, RelayTlsSession>()
  private _certPem = ''
  private _keyPem = ''

  constructor(options: RelayClientOptions) {
    this.config = options.config
    this.dispatchRequest =
      options.dispatchRequest ??
      (async () =>
        new Response(JSON.stringify({ error: 'dispatcher_unavailable' }), { status: 503 }))
    this.onCommunicationTokenUpdated = options.onCommunicationTokenUpdated
    this.onPersist = options.onPersist
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket
  }

  get instanceId(): string {
    return this.config.relay.instanceId
  }

  setDispatchRequest(fn: (request: Request) => Promise<Response>): void {
    this.dispatchRequest = fn
  }

  async dispatchLocalRequest(request: Request): Promise<Response> {
    return this.dispatchRequest(request)
  }

  snapshot(includeToken = false): Record<string, unknown> {
    const relay = this.config.relay
    const commToken = this.config.api.communicationToken.trim()
    const out: Record<string, unknown> = {
      enabled: relay.enabled,
      status: this._status,
      relay_url: relay.url,
      instance_id: relay.instanceId,
      public_base_url: relay.url && relay.instanceId ? `${relay.url}/i/${relay.instanceId}` : '',
      connected_at: this._connectedAt,
      last_heartbeat: this._lastHeartbeat,
      latency_ms: this._latencyMs,
      last_error: this._lastError,
      protocol_version: RELAY_PROTOCOL,
      e2ee: true,
      auth_epoch: relay.authEpoch,
      auth_key_synced: this._authKeySynced,
      active_sessions: this._sessions.size,
      communication_token_compatible: !commToken || isRelaySafeToken(commToken),
    }
    if (includeToken) {
      out['communication_token'] = this.config.api.communicationToken
    }
    return out
  }

  async start(): Promise<void> {
    if (this.supervisorPromise) return
    this.stopping = false
    this.supervisorPromise = this.runLoop().finally(() => {
      this.supervisorPromise = null
    })
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.wake()
    if (this.currentSocket) {
      this.currentSocket.close(1001, 'coworker stopping')
      this.currentSocket = null
    }
    if (this.supervisorPromise) {
      await this.supervisorPromise.catch(() => {})
    }
    await this.closeSessions()
    this._certPem = ''
    this._keyPem = ''
    this._status = this.config.relay.enabled ? 'disconnected' : 'disabled'
  }

  async reconnect(): Promise<void> {
    this.wake()
    if (this.currentSocket) {
      this.currentSocket.close(1012, 'reconnect requested')
    }
    await this.start()
  }

  async rotateToken(): Promise<Record<string, unknown>> {
    if (!this.config.relay.instanceId) {
      const token = generateRelayCommunicationToken()
      this.config.api.communicationToken = token
      this.onCommunicationTokenUpdated?.(token)
      this.persist()
      const res = this.snapshot(true)
      res['desktop_reconfiguration_required'] = true
      return res
    }
    if (this._pendingToken !== null) {
      throw new RelayConnectionError('a Relay token rotation is already in progress')
    }
    const token = generateRelayCommunicationToken()
    this._pendingToken = token
    this._authKeySynced = false
    const rotationPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._rotationDoneResolver) {
          this._rotationDoneResolver = null
          reject(new RelayConnectionError('Relay did not acknowledge the new authentication key'))
        }
      }, 30_000)
      timer.unref?.()
      this._rotationDoneResolver = () => {
        clearTimeout(timer)
        this._rotationDoneResolver = null
        resolve()
      }
    })
    await this.reconnect()
    try {
      await rotationPromise
    } catch (err) {
      if (this._pendingToken === token) {
        this._pendingToken = null
        await this.reconnect()
      }
      throw err
    }
    if (this.config.api.communicationToken !== token) {
      throw new RelayConnectionError('Relay token rotation was not committed')
    }
    const res = this.snapshot(true)
    res['desktop_reconfiguration_required'] = true
    return res
  }

  private commitTokenRotation(token: string): void {
    if (this._pendingToken !== token) return
    this.config.api.communicationToken = token
    this.onCommunicationTokenUpdated?.(token)
    this._pendingToken = null
    this.persist()
    this._rotationDoneResolver?.()
  }

  private ensureRelayToken(): string {
    let token = this.config.api.communicationToken.trim()
    if (!token) {
      token = generateRelayCommunicationToken()
      this.config.api.communicationToken = token
      this.onCommunicationTokenUpdated?.(token)
      this.persist()
    }
    if (!isRelaySafeToken(token)) {
      throw new RelayConnectionError(tr('api.relay.communication_token_unsafe'))
    }
    return token
  }

  async enroll(relayUrl: string, pairingCode: string): Promise<Record<string, unknown>> {
    const normalizedUrl = relayUrl.trim().replace(/\/+$/, '')
    let parsed: URL
    try {
      parsed = new URL(normalizedUrl)
    } catch {
      throw new RelayConnectionError(tr('api.relay.url_invalid'))
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      throw new RelayConnectionError(tr('api.relay.url_invalid'))
    }
    if (
      parsed.username ||
      parsed.password ||
      (parsed.pathname && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      throw new RelayConnectionError(tr('api.relay.url_components_invalid'))
    }
    const match = PAIRING_CODE_RE.exec(pairingCode.trim())
    if (!match) {
      throw new RelayConnectionError(tr('api.relay.pairing_rejected'))
    }
    this.ensureRelayToken()
    const pairingId = match[1]!
    const pairingSecret = match[2]!
    const { privateKey: instanceKey, publicKeyText: instancePublic } =
      generateRelayInstanceKeyPair()

    let pairResult: Record<string, unknown>
    let challengeNonce: string
    let relayPublic: string
    let conn: Awaited<ReturnType<typeof wsConnect>> | null = null
    try {
      conn = await wsConnect(this.createWebSocket, websocketUrl(normalizedUrl, '/_relay/v1/pair'))
      const rawChallenge = await conn.nextMessage()
      const challenge = JSON.parse(String(rawChallenge)) as Record<string, unknown>
      if (
        challenge['type'] !== 'pair_challenge' ||
        challenge['protocol_version'] !== RELAY_PROTOCOL
      ) {
        throw new RelayConnectionError(tr('api.relay.enrollment_invalid'))
      }
      challengeNonce = String(challenge['nonce'] ?? '')
      relayPublic = String(challenge['relay_public_key'] ?? '')
      loadRelayPublicKey(relayPublic)
      const proof = createHmac('sha256', Buffer.from(pairingSecret, 'utf8'))
        .update(relayPairPayload(pairingId, challengeNonce, instancePublic), 'utf8')
        .digest()
      conn.sendText(
        JSON.stringify({
          type: 'pair_proof',
          pairing_id: pairingId,
          instance_public_key: instancePublic,
          proof: relayB64Encode(proof),
        }),
      )
      const rawResult = await conn.nextMessage()
      pairResult = JSON.parse(String(rawResult)) as Record<string, unknown>
    } catch (err) {
      if (err instanceof RelayConnectionError) throw err
      throw new RelayConnectionError(
        tr('api.relay.unreachable', { error: err instanceof Error ? err.message : String(err) }),
      )
    } finally {
      conn?.close(1000, 'pair complete')
    }

    if (pairResult['type'] !== 'pair_ok') {
      throw new RelayConnectionError(tr('api.relay.pairing_rejected'))
    }
    const instanceId = String(pairResult['instance_id'] ?? '')
    const respRelayKey = String(pairResult['relay_public_key'] ?? '')
    if (!INSTANCE_ID_RE.test(instanceId) || respRelayKey !== relayPublic) {
      throw new RelayConnectionError(tr('api.relay.enrollment_incomplete'))
    }
    const validSig = verifyRelayText(
      loadRelayPublicKey(relayPublic),
      relayPairOkPayload(instanceId, challengeNonce, instancePublic, relayPublic),
      String(pairResult['signature'] ?? ''),
    )
    if (!validSig) {
      throw new RelayConnectionError(tr('api.relay.enrollment_invalid'))
    }

    this.config.relay.url = normalizedUrl
    this.config.relay.instanceId = instanceId
    this.config.relay.instancePrivateKey = exportRelayPrivateKeyText(instanceKey)
    this.config.relay.relayPublicKey = relayPublic
    this.config.relay.authEpoch = 0
    this.config.relay.enabled = true
    this.persist()
    this.wake()
    await this.start()
    return this.snapshot()
  }

  async disconnect(): Promise<void> {
    await this.stop()
    this.config.relay.enabled = false
    this.config.relay.url = ''
    this.config.relay.instanceId = ''
    this.config.relay.instancePrivateKey = ''
    this.config.relay.relayPublicKey = ''
    this.config.relay.authEpoch = 0
    this._lastError = ''
    this._authKeySynced = false
    this.persist()
    this._status = 'disabled'
  }

  async test(): Promise<Record<string, unknown>> {
    const relay = this.config.relay
    if (!(relay.enabled && this._status === 'connected' && this._authKeySynced)) {
      throw new RelayConnectionError(tr('api.relay.tunnel_not_connected'))
    }
    return {
      ok: true,
      e2ee: true,
      latency_ms: this._latencyMs,
      public_base_url: `${relay.url}/i/${relay.instanceId}`,
      active_sessions: this._sessions.size,
    }
  }

  private persist(): void {
    if (this.onPersist) {
      this.onPersist(this.config.relay, this.config.api.communicationToken)
      return
    }
    const overrides = loadAdminOverrides(this.config.admin.configFile)
    const relaySection = {
      enabled: this.config.relay.enabled,
      url: this.config.relay.url,
      instance_id: this.config.relay.instanceId,
      instance_private_key: this.config.relay.instancePrivateKey,
      relay_public_key: this.config.relay.relayPublicKey,
      auth_epoch: this.config.relay.authEpoch,
    }
    const patch: Record<string, unknown> = {
      relay: relaySection,
      api: {
        communication_token: this.config.api.communicationToken,
      },
    }
    const existingPlugins =
      overrides['plugins'] &&
      typeof overrides['plugins'] === 'object' &&
      !Array.isArray(overrides['plugins'])
        ? (overrides['plugins'] as Record<string, unknown>)
        : null
    const existingPluginConfigs =
      existingPlugins?.['config'] &&
      typeof existingPlugins['config'] === 'object' &&
      !Array.isArray(existingPlugins['config'])
        ? (existingPlugins['config'] as Record<string, unknown>)
        : null
    if (
      existingPluginConfigs?.['builtin:net-relay'] &&
      typeof existingPluginConfigs['builtin:net-relay'] === 'object' &&
      !Array.isArray(existingPluginConfigs['builtin:net-relay'])
    ) {
      patch['plugins'] = {
        config: {
          'builtin:net-relay': { ...relaySection },
        },
      }
    }
    const merged = deepMerge(overrides, patch)
    writeAdminOverrides(this.config.admin.configFile, merged)
  }

  private wake(): void {
    const resolver = this.wakeResolver
    this.wakeResolver = null
    resolver?.()
  }

  private waitWakeOrDelay(ms?: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null
      const done = () => {
        if (timer) clearTimeout(timer)
        this.wakeResolver = null
        resolve()
      }
      this.wakeResolver = done
      if (ms !== undefined) {
        timer = setTimeout(done, ms)
        timer.unref?.()
      }
    })
  }

  private async runLoop(): Promise<void> {
    let delayMs = 1000
    while (!this.stopping) {
      const relay = this.config.relay
      if (
        !relay.enabled ||
        !relay.url ||
        !relay.instanceId ||
        !relay.instancePrivateKey ||
        !relay.relayPublicKey
      ) {
        this._status = 'disabled'
        await this.waitWakeOrDelay()
        continue
      }
      try {
        const token = this._pendingToken ?? this.ensureRelayToken()
        const derived = deriveRelayServerCertificate(token, relay.instanceId)
        this._certPem = derived.certPem
        this._keyPem = derived.keyPem
        this._status = 'connecting'
        const url = websocketUrl(
          relay.url,
          `/_relay/v1/coworker?instance_id=${encodeURIComponent(relay.instanceId)}`,
        )
        const conn = await wsConnect(this.createWebSocket, url)
        this.currentSocket = conn
        await this.authenticateControl(conn, token)
        this._seenSessionIds.clear()
        this._status = 'connected'
        this._connectedAt = nowIso()
        this._lastHeartbeat = this._connectedAt
        this._lastError = ''
        delayMs = 1000
        await this.listen(conn, token)
      } catch (err) {
        if (!this.stopping) {
          this._lastError = (err instanceof Error ? err.message : String(err)).slice(0, 500)
          this._status = 'disconnected'
          this._authKeySynced = false
          log.warn('Relay E2EE connection lost:', this._lastError)
        }
      } finally {
        this.currentSocket?.close(1000, 'cycle end')
        this.currentSocket = null
        this._connectionId = ''
        this._seenSessionIds.clear()
        await this.closeSessions()
      }
      if (this.stopping) break
      await this.waitWakeOrDelay(delayMs + Math.floor(Math.random() * 500))
      delayMs = Math.min(delayMs * 2, 60_000)
    }
  }

  private async authenticateControl(
    conn: Awaited<ReturnType<typeof wsConnect>>,
    token: string,
  ): Promise<void> {
    const relay = this.config.relay
    const rawChallenge = await conn.nextMessage()
    const challenge = JSON.parse(String(rawChallenge)) as Record<string, unknown>
    if (
      challenge['type'] !== 'control_challenge' ||
      challenge['instance_id'] !== relay.instanceId ||
      challenge['protocol_version'] !== RELAY_PROTOCOL
    ) {
      throw new RelayConnectionError('invalid Relay control challenge')
    }
    const connectionId = String(challenge['connection_id'] ?? '')
    const nonce = String(challenge['nonce'] ?? '')
    const epoch = Number(challenge['epoch'] ?? 0)
    const expiresAt = Number(challenge['expires_at'] ?? 0)
    const payload = relayChallengePayload(
      'control',
      relay.instanceId,
      connectionId,
      nonce,
      epoch,
      expiresAt,
    )
    const verified = verifyRelayText(
      loadRelayPublicKey(relay.relayPublicKey),
      payload,
      String(challenge['signature'] ?? ''),
    )
    if (!verified) {
      throw new RelayConnectionError('invalid Relay control signature')
    }
    if (expiresAt < Math.floor(Date.now() / 1000)) {
      throw new RelayConnectionError('expired Relay control challenge')
    }
    const instanceKey = loadRelayPrivateKey(relay.instancePrivateKey)
    conn.sendText(
      JSON.stringify({
        type: 'control_proof',
        connection_id: connectionId,
        signature: signRelayText(instanceKey, payload),
      }),
    )
    const ready = JSON.parse(String(await conn.nextMessage())) as Record<string, unknown>
    if (ready['type'] !== 'control_ready') {
      throw new RelayConnectionError('Relay control authentication failed')
    }
    this._connectionId = connectionId
    relay.authEpoch = Math.max(relay.authEpoch, epoch) + 1
    const authPublic = relayPublicKeyText(
      deriveRelayPrivateKey(token, relay.instanceId, 'relay-entry-auth'),
    )
    const keyPayload = relayKeySyncPayload(
      relay.instanceId,
      this._connectionId,
      authPublic,
      relay.authEpoch,
    )
    conn.sendText(
      JSON.stringify({
        type: 'auth_key',
        connection_id: this._connectionId,
        epoch: relay.authEpoch,
        public_key: authPublic,
        signature: signRelayText(instanceKey, keyPayload),
      }),
    )
    const ack = JSON.parse(String(await conn.nextMessage())) as Record<string, unknown>
    if (ack['type'] !== 'auth_key_ack' || Number(ack['epoch']) !== relay.authEpoch) {
      throw new RelayConnectionError('Relay authentication key was not acknowledged')
    }
    if (token !== this.config.api.communicationToken) {
      if (this._pendingToken !== token) {
        throw new RelayConnectionError('Relay token rotation was cancelled')
      }
      this.commitTokenRotation(token)
    }
    this._authKeySynced = true
    this.persist()
  }

  private async listen(conn: Awaited<ReturnType<typeof wsConnect>>, token: string): Promise<void> {
    while (!this.stopping && this.currentSocket === conn) {
      const raw = await conn.nextMessage()
      this._lastHeartbeat = nowIso()
      if (Buffer.isBuffer(raw)) {
        if (raw.byteLength < 17) {
          throw new RelayConnectionError('invalid Relay data frame')
        }
        const sessionId = raw.subarray(0, 16).toString('hex')
        const session = this._sessions.get(sessionId)
        if (session) {
          session.feed(raw.subarray(16))
        }
        continue
      }
      const message = JSON.parse(String(raw)) as Record<string, unknown>
      const kind = message['type']
      if (kind === 'session_open') {
        await this.openSession(message, token)
      } else if (kind === 'session_close') {
        await this.closeSignedSession(message)
      } else if (kind === 'ping') {
        const sentAtNs = Number(message['sent_at'] ?? 0)
        const nowNs = Date.now() * 1_000_000
        this._latencyMs = Math.max(0, (nowNs - sentAtNs) / 1_000_000)
        conn.sendText(JSON.stringify({ type: 'pong', sent_at: sentAtNs }))
      } else {
        throw new RelayConnectionError('unknown Relay control frame')
      }
    }
  }

  private async openSession(message: Record<string, unknown>, token: string): Promise<void> {
    const relay = this.config.relay
    const sessionId = String(message['session_id'] ?? '')
    const connectionId = String(message['connection_id'] ?? '')
    const sourceIp = String(message['source_ip'] ?? '')
    const origin = String(message['public_origin'] ?? '')
    if (
      !/^[0-9a-f]{32}$/i.test(sessionId) ||
      isIP(sourceIp) === 0 ||
      message['instance_id'] !== relay.instanceId ||
      connectionId !== this._connectionId ||
      this._seenSessionIds.has(sessionId)
    ) {
      throw new RelayConnectionError('invalid Relay session binding')
    }
    const payload = relaySessionPayload(
      'session-open',
      relay.instanceId,
      connectionId,
      sessionId,
      sourceIp,
      origin,
    )
    const verified = verifyRelayText(
      loadRelayPublicKey(relay.relayPublicKey),
      payload,
      String(message['signature'] ?? ''),
    )
    if (!verified) {
      throw new RelayConnectionError('invalid Relay session signature')
    }
    if (!this._certPem || !this._keyPem) {
      throw new RelayConnectionError('Relay TLS context is unavailable')
    }
    await this.closeSession(sessionId)
    this._seenSessionIds.add(sessionId)
    this._sessions.set(
      sessionId,
      new RelayTlsSession(
        this,
        sessionId,
        connectionId,
        sourceIp,
        origin,
        this._certPem,
        this._keyPem,
        token,
      ),
    )
  }

  private async closeSignedSession(message: Record<string, unknown>): Promise<void> {
    const relay = this.config.relay
    const sessionId = String(message['session_id'] ?? '')
    const session = this._sessions.get(sessionId)
    if (!session) return
    if (
      message['instance_id'] !== relay.instanceId ||
      message['connection_id'] !== session.connectionId ||
      message['source_ip'] !== session.sourceIp ||
      message['public_origin'] !== session.publicOrigin
    ) {
      throw new RelayConnectionError('invalid Relay session close binding')
    }
    const payload = relaySessionPayload(
      'session-close',
      relay.instanceId,
      session.connectionId,
      sessionId,
      session.sourceIp,
      session.publicOrigin,
    )
    const verified = verifyRelayText(
      loadRelayPublicKey(relay.relayPublicKey),
      payload,
      String(message['signature'] ?? ''),
    )
    if (!verified) {
      throw new RelayConnectionError('invalid Relay session close signature')
    }
    await this.closeSession(sessionId)
  }

  private async closeSession(sessionId: string): Promise<void> {
    const session = this._sessions.get(sessionId)
    if (session) {
      this._sessions.delete(sessionId)
      await session.close()
    }
  }

  private async closeSessions(): Promise<void> {
    const sessions = [...this._sessions.values()]
    this._sessions.clear()
    await Promise.all(sessions.map((s) => s.close().catch(() => {})))
  }

  async sendSessionData(sessionId: string, payload: Buffer): Promise<void> {
    const conn = this.currentSocket
    if (!conn) {
      throw new RelayConnectionError('Relay control tunnel is not connected')
    }
    if (payload.byteLength > MAX_OUTER_FRAME) {
      for (let offset = 0; offset < payload.byteLength; offset += MAX_OUTER_FRAME) {
        await this.sendSessionData(sessionId, payload.subarray(offset, offset + MAX_OUTER_FRAME))
      }
      return
    }
    const frame = Buffer.concat([Buffer.from(sessionId, 'hex'), payload])
    conn.sendBytes(frame)
  }
}
