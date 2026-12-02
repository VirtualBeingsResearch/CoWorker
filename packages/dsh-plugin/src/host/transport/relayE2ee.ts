import { timingSafeEqual, X509Certificate } from 'node:crypto'
import { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { WebSocket, type RawData } from 'ws'
import {
  RelayFrameDecoder,
  RelayFrameType,
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  encodeRelayFrame,
  isRelaySafeToken,
  relayB64Encode,
  relayChallengePayload,
  relayClientProofPayload,
  signRelayText,
  type RelayFrame,
} from '@coworker/core'
import {
  TransportError,
  mediaTypeOf,
  transportResponse,
  type CoworkerTransport,
  type SseListener,
  type SseStatusListener,
  type SseSubscription,
  type TransportDiagnosis,
  type TransportRequest,
  type TransportResponse,
} from './types.js'
import { createSseParser } from './sse.js'

const RELAY_PROTOCOL_VERSION = 1
const AUTH_TIMEOUT_MS = 15_000
const TLS_TIMEOUT_MS = 15_000
const REQUEST_TIMEOUT_MS = 120_000
const BODY_CHUNK = 64 * 1024
const INITIAL_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
const RESERVED_HEADERS = new Set(['connection', 'transfer-encoding', 'content-length'])
const INSTANCE_ID_RE = /^cw_[A-Za-z0-9_-]{8,80}$/

export interface RelayEndpoint {
  readonly baseUrl: string
  readonly publicOrigin: string
  readonly instanceId: string
  readonly websocketUrl: string
}

export interface RelayTransportOptions {
  readonly baseUrl: string
  readonly token: string
  readonly developmentMode?: boolean
}

interface ResponseHandlers {
  readonly onStart?: (status: number, headers: Headers) => void
  readonly onBody?: (chunk: Buffer) => void
}

interface PendingStream {
  status?: number
  headers?: Headers
  readonly chunks: Buffer[]
  readonly handlers: ResponseHandlers
  resolve: (response: TransportResponse) => void
  reject: (error: Error) => void
  aborted: boolean
  cancel?: () => void
}

/** Parse the exact `http(s)://<relay>/i/{instance_id}` Relay base URL. */
export function relayEndpoint(baseUrl: string): RelayEndpoint | null {
  const raw = baseUrl.trim().replace(/\/+$/, '')
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length !== 2 || segments[0] !== 'i') return null
  const instanceId = segments[1] ?? ''
  if (!INSTANCE_ID_RE.test(instanceId)) return null
  const origin = parsed.origin
  const wsUrl = new URL(parsed.toString())
  wsUrl.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  wsUrl.pathname = `/i/${instanceId}/_relay/v1/connect`
  return {
    baseUrl: raw,
    publicOrigin: origin.replace(/\/+$/, ''),
    instanceId,
    websocketUrl: wsUrl.toString(),
  }
}

function pinFromRawCertificate(raw: Buffer): string | null {
  try {
    const certificate = new X509Certificate(raw)
    const der = certificate.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    if (der.byteLength < 32) return null
    return relayB64Encode(der.subarray(der.byteLength - 32))
  } catch {
    return null
  }
}

function pinsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

function headersFromPairs(pairs: unknown): Headers {
  const headers = new Headers()
  if (!Array.isArray(pairs)) return headers
  for (const item of pairs) {
    if (!Array.isArray(item) || item.length < 2) continue
    const name = String(item[0] ?? '')
    const value = String(item[1] ?? '')
    if (!name || RESERVED_HEADERS.has(name.toLowerCase())) continue
    try {
      headers.append(name, value)
    } catch {
      // A malformed header from the peer is dropped, never replayed.
    }
  }
  return headers
}

interface TextQueue {
  next(timeoutMs: number, signal: AbortSignal): Promise<string>
  discard(): void
}

function createTextQueue(): TextQueue & { push(value: string): void; fail(error: Error): void } {
  const values: string[] = []
  const waiters: Array<{
    resolve: (value: string) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
    signal: AbortSignal
    onAbort: () => void
  }> = []
  let failure: Error | null = null

  const settleWaiters = (error: Error | null): void => {
    while (waiters.length > 0) {
      const waiter = waiters.shift()!
      clearTimeout(waiter.timer)
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      if (error) waiter.reject(error)
      else waiter.reject(new TransportError('relay text queue discarded', 'closed'))
    }
  }

  return {
    push(value: string) {
      if (failure) return
      const waiter = waiters.shift()
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.signal.removeEventListener('abort', waiter.onAbort)
        waiter.resolve(value)
      } else {
        values.push(value)
      }
    },
    fail(error: Error) {
      failure = error
      settleWaiters(error)
    },
    next(timeoutMs: number, signal: AbortSignal): Promise<string> {
      if (failure) return Promise.reject(failure)
      const queued = values.shift()
      if (queued !== undefined) return Promise.resolve(queued)
      if (signal.aborted) return Promise.reject(new TransportError('aborted', 'aborted'))
      return new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timer)
          const index = waiters.findIndex((item) => item.onAbort === onAbort)
          if (index >= 0) waiters.splice(index, 1)
          reject(new TransportError('aborted', 'aborted'))
        }
        const timer = setTimeout(() => {
          const index = waiters.findIndex((item) => item.onAbort === onAbort)
          if (index >= 0) waiters.splice(index, 1)
          reject(new TransportError('relay authentication timed out', 'timeout'))
        }, timeoutMs)
        timer.unref?.()
        signal.addEventListener('abort', onAbort, { once: true })
        waiters.push({ resolve, reject, timer, signal, onAbort })
      })
    },
    discard(): void {
      values.length = 0
      settleWaiters(new TransportError('relay text queue discarded', 'closed'))
    },
  }
}

/**
 * Inner multiplexed request session carried by one TLS 1.3 channel.
 *
 * Frames arrive interleaved; each stream owns a small response handler so a
 * long-lived SSE response never blocks ordinary requests on the same channel.
 */
class RelaySession {
  private readonly decoder = new RelayFrameDecoder()
  private readonly control: RelayFrame[] = []
  private controlWaiter: ((frame: RelayFrame) => void) | null = null
  private controlFailure: Error | null = null
  private dispatching = false
  private closed = false
  private readonly streams = new Map<number, PendingStream>()

  constructor(
    readonly tlsSocket: tls.TLSSocket,
    private readonly sendFrame: (kind: RelayFrameType, streamId: number, payload: Buffer) => void,
  ) {}

  feed(chunk: Buffer): void {
    if (this.closed) return
    let frames: RelayFrame[]
    try {
      frames = this.decoder.feed(chunk)
    } catch (error) {
      this.fail(
        new TransportError(
          error instanceof Error ? error.message : String(error),
          'protocol_error',
        ),
      )
      return
    }
    for (const frame of frames) {
      if (!this.dispatching) {
        const waiter = this.controlWaiter
        this.controlWaiter = null
        if (waiter) waiter(frame)
        else this.control.push(frame)
      } else {
        this.route(frame)
      }
    }
  }

  nextControl(timeoutMs = AUTH_TIMEOUT_MS): Promise<RelayFrame> {
    if (this.controlFailure) return Promise.reject(this.controlFailure)
    const queued = this.control.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise<RelayFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.controlWaiter = null
        reject(new TransportError('relay inner handshake timed out', 'timeout'))
      }, timeoutMs)
      timer.unref?.()
      this.controlWaiter = (frame) => {
        clearTimeout(timer)
        resolve(frame)
      }
    })
  }

  beginDispatch(): void {
    this.dispatching = true
    while (this.control.length > 0) this.route(this.control.shift()!)
  }

  openStream(
    streamId: number,
    handlers: ResponseHandlers,
    signal: AbortSignal | undefined,
    streaming: boolean,
  ): Promise<TransportResponse> {
    return new Promise<TransportResponse>((resolve, reject) => {
      if (this.closed) {
        reject(new TransportError('relay session is closed', 'closed'))
        return
      }
      const chunks: Buffer[] = []
      const pending: PendingStream = {
        chunks,
        handlers,
        resolve,
        reject,
        aborted: false,
      }
      pending.cancel = () => {
        if (pending.aborted) return
        pending.aborted = true
        this.streams.delete(streamId)
        if (!this.closed) {
          this.sendFrame(RelayFrameType.REQUEST_CANCEL, streamId, Buffer.alloc(0))
        }
        reject(new TransportError('request aborted', 'aborted'))
      }
      if (signal) {
        if (signal.aborted) {
          pending.cancel()
          return
        }
        signal.addEventListener('abort', () => pending.cancel?.(), { once: true })
      }
      const timer = streaming
        ? null
        : setTimeout(() => {
            pending.cancel?.()
          }, REQUEST_TIMEOUT_MS)
      timer?.unref?.()
      pending.resolve = (response) => {
        if (timer) clearTimeout(timer)
        this.streams.delete(streamId)
        resolve(response)
      }
      pending.reject = (error) => {
        if (timer) clearTimeout(timer)
        this.streams.delete(streamId)
        reject(error)
      }
      this.streams.set(streamId, pending)
    })
  }

  private route(frame: RelayFrame): void {
    if (frame.kind === RelayFrameType.PING) {
      this.sendFrame(RelayFrameType.PONG, 0, frame.payload)
      return
    }
    if (frame.streamId === 0) {
      this.fail(new TransportError('unexpected control frame after handshake', 'protocol_error'))
      return
    }
    const pending = this.streams.get(frame.streamId)
    if (!pending) return
    switch (frame.kind) {
      case RelayFrameType.RESPONSE_START: {
        try {
          const metadata = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>
          const status = Number(metadata['status'])
          if (!Number.isInteger(status) || status < 100 || status > 599) {
            throw new Error('invalid response status')
          }
          pending.handlers.onStart?.(status, headersFromPairs(metadata['headers']))
          pending.status = status
          pending.headers = headersFromPairs(metadata['headers'])
        } catch (error) {
          pending.reject(
            new TransportError(
              error instanceof Error ? error.message : String(error),
              'protocol_error',
            ),
          )
        }
        break
      }
      case RelayFrameType.RESPONSE_BODY: {
        const chunk = Buffer.from(frame.payload)
        pending.chunks.push(chunk)
        try {
          pending.handlers.onBody?.(chunk)
        } catch (error) {
          pending.cancel?.()
          pending.reject(error instanceof Error ? error : new Error(String(error)))
        }
        break
      }
      case RelayFrameType.RESPONSE_END:
        pending.resolve(
          transportResponse(
            pending.status ?? 0,
            pending.headers ?? new Headers(),
            Buffer.concat(pending.chunks),
          ),
        )
        break
      case RelayFrameType.RESPONSE_ERROR: {
        let message = 'coworker relay request failed'
        try {
          const payload = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>
          if (typeof payload['error'] === 'string' && payload['error']) message = payload['error']
        } catch {
          // Keep the generic message for a malformed error frame.
        }
        pending.reject(new TransportError(message, 'remote_error'))
        break
      }
      default:
        pending.reject(new TransportError('unexpected relay response frame', 'protocol_error'))
        break
    }
  }

  fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.controlFailure = error
    const waiter = this.controlWaiter
    this.controlWaiter = null
    waiter?.({
      kind: RelayFrameType.RESPONSE_ERROR,
      streamId: 0,
      payload: Buffer.from(JSON.stringify({ error: error.message })),
    })
    for (const pending of this.streams.values()) pending.reject(error)
    this.streams.clear()
  }

  close(): void {
    this.fail(new TransportError('relay session closed', 'closed'))
    try {
      this.tlsSocket.destroy()
    } catch {
      // already destroyed
    }
  }
}

/**
 * Pure TypeScript Relay E2EE client, byte-compatible with the Desktop bridge.
 *
 * Outer WebSocket frames carry TLS 1.3 ciphertext. The inner server
 * certificate is pinned to the Ed25519 public key derived from the
 * communication token and instance id; a failed pin aborts before the client
 * proof is sent and never falls back to plaintext.
 */
export class RelayE2eeTransport implements CoworkerTransport {
  readonly baseUrl: string
  readonly mode = 'relay-e2ee' as const
  readonly endpoint: RelayEndpoint
  private readonly token: string
  private readonly abort = new AbortController()
  private readonly streams = new Set<AbortController>()
  private socket: WebSocket | null = null
  private session: RelaySession | null = null
  private connectPromise: Promise<RelaySession> | null = null
  private nextStreamId = 1
  private closed = false

  constructor(options: RelayTransportOptions) {
    const endpoint = relayEndpoint(options.baseUrl)
    if (!endpoint) {
      throw new TransportError(
        'invalid Relay base URL (expected http(s)://host/i/<instance_id>)',
        'invalid_relay_url',
      )
    }
    if (!isRelaySafeToken(options.token.trim())) {
      throw new TransportError(
        'Relay requires a Coworker-generated high-entropy communication token',
        'invalid_relay_token',
      )
    }
    this.endpoint = endpoint
    this.baseUrl = endpoint.baseUrl
    this.token = options.token.trim()
  }

  private async connect(): Promise<RelaySession> {
    if (this.closed) throw new TransportError('transport is closed', 'closed')
    const existing = this.session
    if (existing) return existing
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  private async doConnect(): Promise<RelaySession> {
    const ws = new WebSocket(this.endpoint.websocketUrl)
    this.socket = ws
    const text = createTextQueue()
    const onMessage = (data: RawData, isBinary: boolean): void => {
      if (isBinary) {
        const session = this.session
        if (session) session.feed(rawDataToBuffer(data))
        return
      }
      text.push(rawDataToBuffer(data).toString('utf8'))
    }
    ws.on('message', onMessage)
    const failure = new TransportError('relay WebSocket closed', 'connection_closed')
    ws.on('close', () => {
      text.fail(failure)
      this.session?.fail(failure)
      this.session = null
    })
    ws.on('error', (error) => {
      const wrapped = new TransportError(error.message, 'connection_error')
      text.fail(wrapped)
      this.session?.fail(wrapped)
      this.session = null
    })

    await new Promise<void>((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        reject(new TransportError('relay WebSocket open timed out', 'timeout'))
      }, AUTH_TIMEOUT_MS)
      timer.unref?.()
      ws.once('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.once('error', (error) => {
        clearTimeout(timer)
        reject(new TransportError(error.message, 'connection_error'))
      })
      ws.once('close', () => {
        clearTimeout(timer)
        reject(new TransportError('relay WebSocket closed during open', 'connection_closed'))
      })
    })

    try {
      const challengeText = await text.next(AUTH_TIMEOUT_MS, this.abort.signal)
      const challenge = JSON.parse(challengeText) as Record<string, unknown>
      if (
        challenge['type'] !== 'auth_challenge' ||
        challenge['protocol_version'] !== RELAY_PROTOCOL_VERSION ||
        challenge['instance_id'] !== this.endpoint.instanceId
      ) {
        throw new TransportError('invalid Relay authentication challenge', 'auth_rejected')
      }
      const connectionId = String(challenge['connection_id'] ?? '')
      const nonce = String(challenge['nonce'] ?? '')
      const epoch = Number(challenge['epoch'] ?? 0)
      const expiresAt = Number(challenge['expires_at'] ?? 0)
      if (!connectionId || !nonce || !Number.isFinite(epoch) || !Number.isFinite(expiresAt)) {
        throw new TransportError('Relay authentication challenge is incomplete', 'auth_rejected')
      }
      if (expiresAt < Math.floor(Date.now() / 1000)) {
        throw new TransportError('Relay authentication challenge expired', 'auth_expired')
      }
      const entryKey = deriveRelayPrivateKey(
        this.token,
        this.endpoint.instanceId,
        'relay-entry-auth',
      )
      const payload = relayChallengePayload(
        'desktop',
        this.endpoint.instanceId,
        connectionId,
        nonce,
        epoch,
        expiresAt,
      )
      ws.send(
        JSON.stringify({
          type: 'auth_proof',
          connection_id: connectionId,
          signature: signRelayText(entryKey, payload),
        }),
      )
      const authText = await text.next(AUTH_TIMEOUT_MS, this.abort.signal)
      const authenticated = JSON.parse(authText) as Record<string, unknown>
      if (authenticated['type'] !== 'auth_ok') {
        throw new TransportError(
          `Relay authentication rejected: ${String(authenticated['error'] ?? 'unknown error')}`,
          'auth_rejected',
        )
      }
      const sessionId = String(authenticated['session_id'] ?? '')
      if (!/^[0-9a-f]{32}$/i.test(sessionId)) {
        throw new TransportError('Relay response lacks a valid session id', 'protocol_error')
      }
      text.discard()

      const duplex = new Duplex({
        read() {
          // Data is pushed from WebSocket frames.
        },
        write: (chunk: Buffer, _encoding, callback) => {
          try {
            if (ws.readyState !== WebSocket.OPEN) throw new Error('relay WebSocket is closed')
            ws.send(chunk)
            callback()
          } catch (error) {
            callback(error instanceof Error ? error : new Error(String(error)))
          }
        },
      })
      ws.off('message', onMessage)
      ws.on('message', (data: RawData, isBinary: boolean) => {
        if (!isBinary) return
        duplex.push(rawDataToBuffer(data))
      })

      const expected = deriveRelayServerCertificate(this.token, this.endpoint.instanceId)
      const tlsSocket = tls.connect({
        socket: duplex,
        servername: 'coworker-relay-inner.invalid',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: false,
        checkServerIdentity: (_hostname, certificate) => {
          const pin = certificate.raw ? pinFromRawCertificate(certificate.raw) : null
          if (pin === null) return new Error('Coworker TLS certificate is unreadable')
          if (!pinsEqual(pin, expected.publicKeyPin)) {
            return new Error('Coworker E2EE certificate pin mismatch')
          }
          return undefined
        },
      })
      const session = new RelaySession(tlsSocket, (kind, streamId, payload) => {
        if (this.closed) return
        try {
          tlsSocket.write(encodeRelayFrame({ kind, streamId, payload }))
        } catch {
          // A destroyed socket is reported by its own error handler.
        }
      })
      this.session = session
      tlsSocket.on('data', (chunk: Buffer) => {
        session.feed(chunk)
      })
      tlsSocket.on('error', (error) => {
        session.fail(new TransportError(error.message, 'tls_error'))
        this.session = null
      })
      tlsSocket.on('close', () => {
        session.fail(new TransportError('relay inner TLS closed', 'connection_closed'))
        this.session = null
      })
      duplex.on('error', (error) => {
        session.fail(new TransportError(error.message, 'connection_error'))
      })
      ws.on('close', () => {
        session.fail(new TransportError('relay WebSocket closed', 'connection_closed'))
        duplex.destroy()
      })

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new TransportError('relay inner TLS handshake timed out', 'timeout'))
        }, TLS_TIMEOUT_MS)
        timer.unref?.()
        tlsSocket.once('secureConnect', () => {
          clearTimeout(timer)
          const certificate = tlsSocket.getPeerCertificate()
          const pin = certificate.raw ? pinFromRawCertificate(certificate.raw) : null
          if (pin === null || !pinsEqual(pin, expected.publicKeyPin)) {
            reject(new TransportError('Coworker E2EE certificate pin mismatch', 'pin_mismatch'))
            return
          }
          resolve()
        })
        tlsSocket.once('error', (error) => {
          clearTimeout(timer)
          reject(new TransportError(error.message, 'tls_error'))
        })
      }).catch((error: unknown) => {
        tlsSocket.destroy()
        duplex.destroy()
        ws.close(1000, 'tls failure')
        this.session = null
        throw error instanceof Error ? error : new Error(String(error))
      })

      const challengeFrame = await session.nextControl(AUTH_TIMEOUT_MS)
      if (challengeFrame.kind !== RelayFrameType.CLIENT_PROOF_CHALLENGE) {
        throw new TransportError('Coworker did not request a client proof', 'protocol_error')
      }
      const proofChallenge = JSON.parse(challengeFrame.payload.toString('utf8')) as Record<
        string,
        unknown
      >
      if (
        proofChallenge['instance_id'] !== this.endpoint.instanceId ||
        proofChallenge['session_id'] !== sessionId
      ) {
        throw new TransportError('Coworker client proof binding mismatch', 'auth_rejected')
      }
      const proofNonce = String(proofChallenge['nonce'] ?? '')
      if (!proofNonce) {
        throw new TransportError('Coworker client proof lacks a nonce', 'protocol_error')
      }
      const proofKey = deriveRelayPrivateKey(
        this.token,
        this.endpoint.instanceId,
        'inner-client-proof',
      )
      const proofPayload = relayClientProofPayload(this.endpoint.instanceId, sessionId, proofNonce)
      session.tlsSocket.write(
        encodeRelayFrame({
          kind: RelayFrameType.CLIENT_PROOF,
          streamId: 0,
          payload: Buffer.from(
            JSON.stringify({ signature: signRelayText(proofKey, proofPayload) }),
            'utf8',
          ),
        }),
      )
      const readyFrame = await session.nextControl(AUTH_TIMEOUT_MS)
      if (readyFrame.kind !== RelayFrameType.CLIENT_READY) {
        throw new TransportError('Coworker rejected the inner client proof', 'auth_rejected')
      }
      session.beginDispatch()
      return session
    } catch (error) {
      try {
        ws.close(1000, 'handshake failure')
      } catch {
        // already closed
      }
      this.socket = null
      this.session = null
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private allocateStream(): number {
    const id = this.nextStreamId
    this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1
    return id
  }

  private async request(
    pathname: string,
    init: TransportRequest,
    handlers: ResponseHandlers = {},
    streaming = false,
  ): Promise<TransportResponse> {
    if (this.closed) throw new TransportError('transport is closed', 'closed')
    const session = await this.connect()
    const method = (init.method ?? 'GET').toUpperCase()
    const target = pathname.startsWith('/') ? pathname : `/${pathname}`
    const pathOnly = target.split('?', 1)[0] ?? target
    const headers = new Headers(init.headers)
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${this.token}`)
    const headerPairs: Array<[string, string]> = []
    headers.forEach((value, name) => headerPairs.push([name, value]))
    const streamId = this.allocateStream()
    const pending = session.openStream(streamId, handlers, init.signal, streaming)
    session.tlsSocket.write(
      encodeRelayFrame({
        kind: RelayFrameType.REQUEST_START,
        streamId,
        payload: Buffer.from(
          JSON.stringify({
            method,
            path: pathOnly,
            target,
            headers: headerPairs,
          }),
          'utf8',
        ),
      }),
    )
    if (init.body !== undefined) {
      const body =
        typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body)
      for (let offset = 0; offset < body.byteLength; offset += BODY_CHUNK) {
        session.tlsSocket.write(
          encodeRelayFrame({
            kind: RelayFrameType.REQUEST_BODY,
            streamId,
            payload: body.subarray(offset, offset + BODY_CHUNK),
          }),
        )
      }
    }
    session.tlsSocket.write(
      encodeRelayFrame({
        kind: RelayFrameType.REQUEST_END,
        streamId,
        payload: Buffer.alloc(0),
      }),
    )
    return pending
  }

  async fetch(pathname: string, init: TransportRequest = {}): Promise<TransportResponse> {
    return this.request(pathname, init)
  }

  async openSse(
    pathname: string,
    onEvent: SseListener,
    signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<SseSubscription> {
    const controller = new AbortController()
    const linked = (): void => controller.abort()
    signal.addEventListener('abort', linked, { once: true })
    this.streams.add(controller)
    void this.runSse(pathname, onEvent, controller.signal, onStatus).finally(() => {
      signal.removeEventListener('abort', linked)
      this.streams.delete(controller)
      onStatus?.('closed')
    })
    return { close: () => controller.abort() }
  }

  private async runSse(
    pathname: string,
    onEvent: SseListener,
    signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<void> {
    let attempt = 0
    while (!signal.aborted && !this.closed) {
      onStatus?.('connecting')
      const parser = createSseParser()
      try {
        const response = await this.request(
          pathname,
          { headers: { accept: 'text/event-stream', 'cache-control': 'no-cache' }, signal },
          {
            onStart: (status) => {
              if (status < 200 || status > 299) {
                throw new TransportError(`SSE rejected with HTTP ${status}`, 'sse_rejected', status)
              }
              onStatus?.('open')
            },
            onBody: (chunk) => {
              for (const event of parser.push(chunk)) onEvent(event)
            },
          },
          true,
        )
        if (response.status < 200 || response.status > 299) {
          const text = response.text().slice(0, 300)
          throw new TransportError(
            `SSE rejected with HTTP ${response.status}${text ? `: ${text}` : ''}`,
            'sse_rejected',
            response.status,
          )
        }
        for (const event of parser.flush()) onEvent(event)
        onStatus?.('closed')
      } catch (error) {
        if (signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        onStatus?.('error', message)
      }
      if (signal.aborted) return
      const wait = Math.min(INITIAL_RETRY_MS * 2 ** attempt, MAX_RETRY_MS)
      attempt += 1
      await delay(wait + Math.floor(Math.random() * 250), signal)
    }
  }

  async diagnose(): Promise<TransportDiagnosis> {
    const startedAt = Date.now()
    try {
      const response = await this.fetch('/status')
      const latencyMs = Date.now() - startedAt
      if (response.status !== 200) {
        return {
          mode: this.mode,
          baseUrl: this.baseUrl,
          instanceId: this.endpoint.instanceId,
          reachable: false,
          latencyMs,
          status: `http_${response.status}`,
          detail: response.text().slice(0, 300),
        }
      }
      const status = response.json<Record<string, unknown>>()
      const identity = status['identity']
      const identityName =
        identity && typeof identity === 'object' && !Array.isArray(identity)
          ? String((identity as Record<string, unknown>)['name'] ?? '') || undefined
          : undefined
      return {
        mode: this.mode,
        baseUrl: this.baseUrl,
        instanceId: this.endpoint.instanceId,
        reachable: true,
        latencyMs,
        status: status['is_running'] === true ? 'running' : 'idle',
        ...(identityName ? { identityName } : {}),
        ...(typeof status['model'] === 'string' ? { model: status['model'] } : {}),
      }
    } catch (error) {
      return {
        mode: this.mode,
        baseUrl: this.baseUrl,
        instanceId: this.endpoint.instanceId,
        reachable: false,
        latencyMs: Date.now() - startedAt,
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const stream of this.streams) stream.abort()
    this.streams.clear()
    this.session?.close()
    this.session = null
    try {
      this.socket?.close(1000, 'transport closed')
    } catch {
      // already closed
    }
    this.socket = null
  }
}

export { mediaTypeOf }
