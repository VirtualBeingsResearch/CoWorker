import { timingSafeEqual, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { Duplex } from 'node:stream'
import { connect, type TLSSocket } from 'node:tls'
import {
  deriveRelayPrivateKey,
  deriveRelayServerCertificate,
  isRelaySafeToken,
  relayChallengePayload,
  relayClientProofPayload,
  signRelayText,
} from './crypto.js'
import { encodeRelayFrame, RelayFrameDecoder, RelayFrameType, type RelayFrame } from './protocol.js'

const ACK_LIMIT = 2048
const CHUNK_SIZE = 64 * 1024
const STREAM_ID = 1

export interface ParsedCoworkerRelayEndpoint {
  instanceId: string
  publicUrl: string
  socketUrl: string
}

export function tryParseCoworkerRelayEndpoint(input: string): ParsedCoworkerRelayEndpoint | null {
  try {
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
      return null
    }
    const instanceId = match[1]
    return {
      instanceId,
      publicUrl: `${url.origin}/i/${instanceId}`,
      socketUrl: `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/i/${instanceId}/_relay/v1/connect`,
    }
  } catch {
    return null
  }
}

function jsonRecord(payload: Buffer): Record<string, unknown> {
  const value: unknown = JSON.parse(payload.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_relay_frame')
  }
  return value as Record<string, unknown>
}

function checkPin(socket: TLSSocket, expected: string): void {
  const { raw } = socket.getPeerCertificate()
  if (!raw) throw new Error('relay_certificate_missing')
  const key = new X509Certificate(raw).publicKey
  const pin = key.export({ type: 'spki', format: 'der' }).subarray(-32)
  const expectedPin = Buffer.from(expected, 'base64url')
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    pin.length !== expectedPin.length ||
    !timingSafeEqual(pin, expectedPin)
  ) {
    throw new Error('relay_certificate_pin_mismatch')
  }
}

async function writeFrame(socket: TLSSocket, frame: RelayFrame): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    socket.write(encodeRelayFrame(frame), (error) => (error ? reject(error) : resolve()))
  })
}

async function* readFrames(socket: TLSSocket) {
  const decoder = new RelayFrameDecoder()
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    yield* decoder.feed(chunk as Buffer)
  }
}

/**
 * Send one signed IM request over Coworker's E2EE WS+TLS 1.3 Relay protocol using Node's
 * built-in WebSocket and node:tls so CoWorker-to-CoWorker relay outbound needs no extra deps.
 */
export async function relayImRequest(
  endpoint: ParsedCoworkerRelayEndpoint,
  token: string,
  method: 'POST' | 'GET',
  targetPath: string,
  body: Buffer,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ status: number; bytes: Buffer }> {
  if (!isRelaySafeToken(token)) throw new Error('invalid_relay_token')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
  deadline.throwIfAborted()
  const { instanceId, socketUrl } = endpoint
  const ws = new WebSocket(socketUrl)
  ws.binaryType = 'arraybuffer'

  const textQueue: string[] = []
  const textWaiters: Array<{ resolve: (value: string) => void; reject: (err: Error) => void }> = []
  let binaryMode = false
  let closedError: Error | null = null
  let duplex: Duplex | undefined
  let socket: TLSSocket | undefined

  const failPending = (err: Error) => {
    closedError = err
    while (textWaiters.length) textWaiters.shift()!.reject(err)
  }

  const cleanup = () => {
    socket?.destroy()
    duplex?.destroy()
    try {
      ws.close()
    } catch {
      // ignore
    }
  }
  deadline.addEventListener('abort', cleanup, { once: true })

  ws.addEventListener('message', (event) => {
    const raw = event.data
    if (!binaryMode) {
      if (typeof raw !== 'string') {
        failPending(new Error('invalid_relay_auth_frame'))
        return
      }
      const waiter = textWaiters.shift()
      if (waiter) waiter.resolve(raw)
      else textQueue.push(raw)
      return
    }
    if (raw instanceof ArrayBuffer) {
      duplex?.push(Buffer.from(raw))
    } else if (ArrayBuffer.isView(raw)) {
      duplex?.push(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength))
    }
  })
  ws.addEventListener('close', () => {
    const err = new Error('relay_socket_closed')
    failPending(err)
    duplex?.push(null)
  })
  ws.addEventListener('error', () => {
    const err = new Error('relay_socket_error')
    failPending(err)
    duplex?.destroy(err)
  })

  const nextText = (): Promise<string> => {
    if (textQueue.length > 0) return Promise.resolve(textQueue.shift()!)
    if (closedError) return Promise.reject(closedError)
    return new Promise<string>((resolve, reject) => {
      textWaiters.push({ resolve, reject })
    })
  }

  try {
    await new Promise<void>((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) {
        resolve()
        return
      }
      const onOpen = () => {
        ws.removeEventListener('error', onErr)
        ws.removeEventListener('close', onClose)
        resolve()
      }
      const onErr = () => reject(new Error('relay_socket_error'))
      const onClose = () => reject(new Error('relay_socket_closed'))
      ws.addEventListener('open', onOpen, { once: true })
      ws.addEventListener('error', onErr, { once: true })
      ws.addEventListener('close', onClose, { once: true })
    })

    const challenge = jsonRecord(Buffer.from(await nextText(), 'utf8'))
    const { connection_id: connectionId, nonce, epoch, expires_at: expiresAt } = challenge
    const now = Math.floor(Date.now() / 1000)
    if (
      challenge.type !== 'auth_challenge' ||
      challenge.protocol_version !== 1 ||
      challenge.instance_id !== instanceId ||
      typeof connectionId !== 'string' ||
      !connectionId ||
      typeof nonce !== 'string' ||
      !nonce ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < 1 ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 60
    ) {
      throw new Error('invalid_relay_challenge')
    }
    const proof = relayChallengePayload(
      'desktop',
      instanceId,
      connectionId,
      nonce,
      epoch,
      expiresAt,
    )
    const entryKey = deriveRelayPrivateKey(token, instanceId, 'relay-entry-auth')
    ws.send(
      JSON.stringify({
        type: 'auth_proof',
        connection_id: connectionId,
        signature: signRelayText(entryKey, proof),
      }),
    )
    const authenticated = jsonRecord(Buffer.from(await nextText(), 'utf8'))
    if (
      authenticated.type !== 'auth_ok' ||
      typeof authenticated.session_id !== 'string' ||
      !/^[0-9a-f]{32}$/i.test(authenticated.session_id)
    ) {
      throw new Error('relay_auth_rejected')
    }
    const sessionId = authenticated.session_id

    duplex = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        try {
          if (ws.readyState !== WebSocket.OPEN) {
            cb(new Error('relay_socket_closed'))
            return
          }
          ws.send(Uint8Array.from(chunk))
          cb()
        } catch (err) {
          cb(err instanceof Error ? err : new Error(String(err)))
        }
      },
    })
    binaryMode = true

    socket = connect({
      socket: duplex,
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
      const innerChallenge = await frames.next()
      if (
        innerChallenge.done ||
        innerChallenge.value.streamId !== 0 ||
        innerChallenge.value.kind !== RelayFrameType.CLIENT_PROOF_CHALLENGE
      ) {
        throw new Error('invalid_relay_client_challenge')
      }
      const proofMsg = jsonRecord(innerChallenge.value.payload)
      if (
        proofMsg.instance_id !== instanceId ||
        proofMsg.session_id !== sessionId ||
        typeof proofMsg.nonce !== 'string' ||
        !proofMsg.nonce
      ) {
        throw new Error('invalid_relay_client_challenge')
      }
      const signature = signRelayText(
        deriveRelayPrivateKey(token, instanceId, 'inner-client-proof'),
        relayClientProofPayload(instanceId, sessionId, proofMsg.nonce),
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
      const reqHeaders: Record<string, string> =
        method === 'POST'
          ? {
              'content-type': 'application/json',
              'content-length': String(body.length),
              ...headers,
            }
          : { ...headers }
      await writeFrame(socket, {
        kind: RelayFrameType.REQUEST_START,
        streamId: STREAM_ID,
        payload: Buffer.from(
          JSON.stringify({
            method,
            path: targetPath,
            target: targetPath,
            headers: Object.entries(reqHeaders),
          }),
        ),
      })
      if (method === 'POST') {
        for (let offset = 0; offset < body.length; offset += CHUNK_SIZE) {
          await writeFrame(socket, {
            kind: RelayFrameType.REQUEST_BODY,
            streamId: STREAM_ID,
            payload: body.subarray(offset, offset + CHUNK_SIZE),
          })
        }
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
          const value = jsonRecord(frame.payload).status
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 200 || value > 599) {
            throw new Error('invalid_relay_status')
          }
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
    deadline.removeEventListener('abort', cleanup)
    cleanup()
  }
}
