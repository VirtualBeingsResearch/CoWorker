import { timingSafeEqual, X509Certificate } from 'node:crypto'
import { on, once } from 'node:events'
import { connect, type TLSSocket } from 'node:tls'
import { createWebSocketStream, WebSocket } from 'ws'
import {
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  isRelaySafeToken,
  relayChallengePayload,
  relayClientProofPayload,
  signRelayText,
} from '@coworker/im-runtime/relay/crypto'
import {
  encodeRelayFrame,
  RelayFrameDecoder,
  RelayFrameType,
  type RelayFrame,
} from '@coworker/im-runtime/relay/protocol'
import { SseParser, type ReverseStreamHandlers } from './im/reverseStream.js'

const ACK_LIMIT = 2048
const CHUNK_SIZE = 64 * 1024
const STREAM_ID = 1

export function parseRelayEndpoint(input: string) {
  const url = new URL(input)
  const match = /^\/i\/(cw_[A-Za-z0-9_-]{8,80})\/?$/.exec(url.pathname)
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    !match?.[1] ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('invalid_relay_url')
  }
  const instanceId = match[1]
  return {
    instanceId,
    publicUrl: `${url.origin}/i/${instanceId}`,
    socketUrl: `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/i/${instanceId}/_relay/v1/connect`,
  }
}

function json(payload: Buffer): Record<string, unknown> {
  const value: unknown = JSON.parse(payload.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid_relay_frame')
  return value as Record<string, unknown>
}

async function openOuter(ws: WebSocket, instanceId: string, token: string, signal: AbortSignal) {
  const messages = on(ws, 'message', {
    signal,
    close: ['close'],
    highWaterMark: 2,
    lowWaterMark: 1,
  })
  async function nextText() {
    const message = await messages.next()
    if (message.done || !Buffer.isBuffer(message.value[0]) || message.value[1] !== false) {
      throw new Error('invalid_relay_auth_frame')
    }
    return json(message.value[0])
  }
  try {
    const challenge = await nextText()
    const { connection_id: connectionId, nonce, epoch, expires_at: expiresAt } = challenge
    const now = Math.floor(Date.now() / 1000)
    if (
      challenge.type !== 'auth_challenge' ||
      challenge.protocol_version !== 1 ||
      challenge.instance_id !== instanceId ||
      typeof connectionId !== 'string' ||
      !connectionId ||
      connectionId.length > 128 ||
      typeof nonce !== 'string' ||
      !nonce ||
      nonce.length > 128 ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < 1 ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 60
    )
      throw new Error('invalid_relay_challenge')
    const proof = relayChallengePayload(
      'desktop',
      instanceId,
      connectionId,
      nonce,
      epoch,
      expiresAt,
    )
    const key = deriveRelayPrivateKey(token, instanceId, 'relay-entry-auth')
    ws.send(
      JSON.stringify({
        type: 'auth_proof',
        connection_id: connectionId,
        signature: signRelayText(key, proof),
      }),
    )
    const authenticated = await nextText()
    if (
      authenticated.type !== 'auth_ok' ||
      typeof authenticated.session_id !== 'string' ||
      !/^[0-9a-f]{32}$/i.test(authenticated.session_id)
    )
      throw new Error('relay_auth_rejected')
    return authenticated.session_id
  } finally {
    await messages.return?.()
    ws.resume()
  }
}

function checkPin(socket: TLSSocket, expected: string) {
  const { raw } = socket.getPeerCertificate()
  if (!raw) throw new Error('relay_certificate_missing')
  const key = new X509Certificate(raw).publicKey
  const pin = key.export({ type: 'spki', format: 'der' }).subarray(-32)
  const expectedPin = Buffer.from(expected, 'base64url')
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    pin.length !== expectedPin.length ||
    !timingSafeEqual(pin, expectedPin)
  )
    throw new Error('relay_certificate_pin_mismatch')
}

async function* readFrames(socket: TLSSocket) {
  const decoder = new RelayFrameDecoder()
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    yield* decoder.feed(chunk as Buffer)
  }
}

async function writeFrame(socket: TLSSocket, frame: RelayFrame) {
  await new Promise<void>((resolve, reject) => {
    socket.write(encodeRelayFrame(frame), (error) => (error ? reject(error) : resolve()))
  })
}

/** One signed IM upload per mutually authenticated TLS 1.3 session through Infra Relay. */
export async function relayImPost(
  endpoint: ReturnType<typeof parseRelayEndpoint>,
  token: string,
  body: Buffer,
  headers: Record<string, string>,
  signal: AbortSignal,
  targetPath = '/a2a',
): Promise<{ status: number; bytes: Buffer }> {
  if (!isRelaySafeToken(token)) throw new Error('invalid_relay_token')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
  deadline.throwIfAborted()
  const { instanceId, socketUrl } = endpoint
  const ws = new WebSocket(socketUrl, {
    handshakeTimeout: 8_000,
    maxPayload: 256 * 1024,
    perMessageDeflate: false,
    followRedirects: false,
  })
  ws.on('error', () => undefined)
  let socket: TLSSocket | undefined
  let stream: ReturnType<typeof createWebSocketStream> | undefined
  const abort = () => {
    socket?.destroy()
    stream?.destroy()
    ws.terminate()
  }
  deadline.addEventListener('abort', abort, { once: true })
  try {
    const sessionId = await openOuter(ws, instanceId, token, deadline)
    stream = createWebSocketStream(ws, { highWaterMark: 256 * 1024 })
    stream.on('error', () => socket?.destroy())
    socket = connect({
      socket: stream,
      servername: 'coworker-relay-inner.invalid',
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      rejectUnauthorized: false,
    })
    socket.on('error', () => undefined)
    await once(socket, 'secureConnect', { signal: deadline })
    checkPin(socket, deriveRelayServerCertificate(token, instanceId).publicKeyPin)
    const frames = readFrames(socket)
    try {
      const challenge = await frames.next()
      if (
        challenge.done ||
        challenge.value.streamId !== 0 ||
        challenge.value.kind !== RelayFrameType.CLIENT_PROOF_CHALLENGE
      )
        throw new Error('invalid_relay_client_challenge')
      const proof = json(challenge.value.payload)
      if (
        proof.instance_id !== instanceId ||
        proof.session_id !== sessionId ||
        typeof proof.nonce !== 'string' ||
        !proof.nonce ||
        proof.nonce.length > 128
      ) {
        throw new Error('invalid_relay_client_challenge')
      }
      const signature = signRelayText(
        deriveRelayPrivateKey(token, instanceId, 'inner-client-proof'),
        relayClientProofPayload(instanceId, sessionId, proof.nonce),
      )
      await writeFrame(socket, {
        kind: RelayFrameType.CLIENT_PROOF,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ signature })),
      })
      const ready = await frames.next()
      if (
        ready.done ||
        ready.value.streamId !== 0 ||
        ready.value.kind !== RelayFrameType.CLIENT_READY
      )
        throw new Error('relay_client_proof_rejected')
      const request = {
        method: 'POST',
        path: targetPath,
        target: targetPath,
        headers: Object.entries({
          'content-type': 'application/json',
          'content-length': String(body.length),
          ...headers,
        }),
      }
      await writeFrame(socket, {
        kind: RelayFrameType.REQUEST_START,
        streamId: STREAM_ID,
        payload: Buffer.from(JSON.stringify(request)),
      })
      for (let offset = 0; offset < body.length; offset += CHUNK_SIZE) {
        await writeFrame(socket, {
          kind: RelayFrameType.REQUEST_BODY,
          streamId: STREAM_ID,
          payload: body.subarray(offset, offset + CHUNK_SIZE),
        })
      }
      await writeFrame(socket, {
        kind: RelayFrameType.REQUEST_END,
        streamId: STREAM_ID,
        payload: Buffer.alloc(0),
      })
      let status: number | undefined
      const parts: Buffer[] = []
      let size = 0
      for await (const frame of frames) {
        if (frame.kind === RelayFrameType.PING && frame.streamId === 0) {
          await writeFrame(socket, {
            kind: RelayFrameType.PONG,
            streamId: 0,
            payload: frame.payload,
          })
          continue
        }
        if (frame.streamId !== STREAM_ID) throw new Error('invalid_relay_response_id')
        if (frame.kind === RelayFrameType.RESPONSE_START && status === undefined) {
          const value = json(frame.payload).status
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 200 || value > 599)
            throw new Error('invalid_relay_status')
          status = value
        } else if (status !== undefined && frame.kind === RelayFrameType.RESPONSE_BODY) {
          size += frame.payload.length
          if (size > ACK_LIMIT) throw new Error('relay_response_too_large')
          parts.push(frame.payload)
        } else if (status !== undefined && frame.kind === RelayFrameType.RESPONSE_END) {
          return { status, bytes: Buffer.concat(parts, size) }
        } else {
          throw new Error('invalid_relay_response')
        }
      }
      throw new Error('missing_relay_response')
    } finally {
      await frames.return(undefined)
    }
  } finally {
    deadline.removeEventListener('abort', abort)
    abort()
  }
}

/** Long-lived SSE reverse stream over mutually authenticated TLS 1.3 through Infra Relay. */
export async function relayImStream(
  endpoint: ReturnType<typeof parseRelayEndpoint>,
  token: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  handlers: ReverseStreamHandlers,
): Promise<{ status: number }> {
  if (!isRelaySafeToken(token)) throw new Error('invalid_relay_token')
  if (signal.aborted) return { status: 0 }
  const { instanceId, socketUrl } = endpoint
  const handshakeDeadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
  const ws = new WebSocket(socketUrl, {
    handshakeTimeout: 8_000,
    maxPayload: 256 * 1024,
    perMessageDeflate: false,
    followRedirects: false,
  })
  ws.on('error', () => undefined)
  let socket: TLSSocket | undefined
  let stream: ReturnType<typeof createWebSocketStream> | undefined
  const abort = () => {
    socket?.destroy()
    stream?.destroy()
    ws.terminate()
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const sessionId = await openOuter(ws, instanceId, token, handshakeDeadline)
    stream = createWebSocketStream(ws, { highWaterMark: 256 * 1024 })
    stream.on('error', () => socket?.destroy())
    socket = connect({
      socket: stream,
      servername: 'coworker-relay-inner.invalid',
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      rejectUnauthorized: false,
    })
    socket.on('error', () => undefined)
    await once(socket, 'secureConnect', { signal: handshakeDeadline })
    checkPin(socket, deriveRelayServerCertificate(token, instanceId).publicKeyPin)
    const frames = readFrames(socket)
    try {
      const challenge = await frames.next()
      if (
        challenge.done ||
        challenge.value.streamId !== 0 ||
        challenge.value.kind !== RelayFrameType.CLIENT_PROOF_CHALLENGE
      ) {
        throw new Error('invalid_relay_client_challenge')
      }
      const proof = json(challenge.value.payload)
      if (
        proof.instance_id !== instanceId ||
        proof.session_id !== sessionId ||
        typeof proof.nonce !== 'string' ||
        !proof.nonce ||
        proof.nonce.length > 128
      ) {
        throw new Error('invalid_relay_client_challenge')
      }
      const signature = signRelayText(
        deriveRelayPrivateKey(token, instanceId, 'inner-client-proof'),
        relayClientProofPayload(instanceId, sessionId, proof.nonce),
      )
      await writeFrame(socket, {
        kind: RelayFrameType.CLIENT_PROOF,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ signature })),
      })
      const ready = await frames.next()
      if (
        ready.done ||
        ready.value.streamId !== 0 ||
        ready.value.kind !== RelayFrameType.CLIENT_READY
      ) {
        throw new Error('relay_client_proof_rejected')
      }
      await writeFrame(socket, {
        kind: RelayFrameType.REQUEST_START,
        streamId: STREAM_ID,
        payload: Buffer.from(
          JSON.stringify({
            method: 'GET',
            path: '/a2a/stream',
            target: '/a2a/stream',
            headers: Object.entries({
              accept: 'text/event-stream',
              'cache-control': 'no-cache',
              ...headers,
            }),
          }),
        ),
      })
      await writeFrame(socket, {
        kind: RelayFrameType.REQUEST_END,
        streamId: STREAM_ID,
        payload: Buffer.alloc(0),
      })

      let status: number | undefined
      let chain = Promise.resolve()
      const parser = new SseParser((msg) => {
        if (msg.event === 'frame' && msg.data) {
          chain = chain.then(() => handlers.onFrame(msg.data)).catch(() => undefined)
        }
      })

      for await (const frame of frames) {
        if (frame.kind === RelayFrameType.PING && frame.streamId === 0) {
          await writeFrame(socket, {
            kind: RelayFrameType.PONG,
            streamId: 0,
            payload: frame.payload,
          })
          continue
        }
        if (frame.streamId !== STREAM_ID) throw new Error('invalid_relay_response_id')
        if (frame.kind === RelayFrameType.RESPONSE_START && status === undefined) {
          const value = json(frame.payload).status
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 200 || value > 599) {
            throw new Error('invalid_relay_status')
          }
          status = value
          if (status === 200) handlers.onReady?.()
        } else if (status === 200 && frame.kind === RelayFrameType.RESPONSE_BODY) {
          parser.feed(frame.payload)
        } else if (status !== undefined && frame.kind === RelayFrameType.RESPONSE_END) {
          await chain
          return { status }
        } else if (frame.kind === RelayFrameType.RESPONSE_ERROR) {
          await chain
          return { status: status ?? 502 }
        }
      }
      await chain
      return { status: status ?? 0 }
    } finally {
      await frames.return(undefined)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
  }
}
