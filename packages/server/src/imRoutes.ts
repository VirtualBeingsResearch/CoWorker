import type { Context } from 'hono'
import type { ImRuntime } from '@coworker/core'
import { MAX_PAIRING_REQUEST_BYTES } from '@virtualbeings/im-proto/wire'
import { tr } from '@coworker/i18n'

export const MAX_IM_FRAME_BYTES = 20 * 1024 * 1024

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function isLoopbackRequest(headers: Headers, remoteAddress?: string): boolean {
  if (
    headers.get('x-forwarded-for') ||
    headers.get('x-real-ip') ||
    headers.get('x-coworker-relay-session-id')
  ) {
    return false
  }
  const addr = (remoteAddress ?? '').toLowerCase()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function remoteAddressFromContext(c: Context): string | undefined {
  const bindings = c.env as
    | {
        incoming?: { socket?: { remoteAddress?: string } }
        server?: { incoming?: { socket?: { remoteAddress?: string } } }
      }
    | undefined
  return (
    bindings?.incoming?.socket?.remoteAddress ?? bindings?.server?.incoming?.socket?.remoteAddress
  )
}

async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length')
  if (declared && /^\d+$/.test(declared) && Number(declared) > limit) return null
  const body = request.body
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export async function receiveImFrameRequest(
  request: Request,
  im?: ImRuntime,
  options: { remoteAddress?: string } = {},
): Promise<Response> {
  if (!im) {
    return jsonResponse(
      { error: { code: 'im_unavailable', message: tr('api.im.unavailable') } },
      503,
    )
  }
  const isPairAttempt = request.headers.has('x-im-pair-token-id')
  if (isPairAttempt && !(await im.canAcceptPairingRequestHeader(request.headers))) {
    return jsonResponse(
      { error: { code: 'IM_AUTH_FAILED', message: tr('api.im.invalid_request') } },
      401,
    )
  }
  const limit = isPairAttempt ? MAX_PAIRING_REQUEST_BYTES : MAX_IM_FRAME_BYTES
  const body = await readBoundedBody(request, limit)
  if (!body) {
    return jsonResponse(
      { error: { code: 'payload_too_large', message: tr('api.im.payload_too_large') } },
      413,
    )
  }
  try {
    const result = await im.receive(body, request.headers, {
      fromLoopback: isLoopbackRequest(request.headers, options.remoteAddress),
    })
    return jsonResponse(
      {
        accepted: true,
        status: result.status,
        ...(result.pair_status ? { pair_status: result.pair_status } : {}),
      },
      202,
    )
  } catch (error) {
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status: unknown }).status)
        : 500
    const code =
      isPairAttempt && status === 401
        ? 'IM_AUTH_FAILED'
        : typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'internal_error'
    const message =
      status === 403
        ? tr('api.im.forbidden')
        : status === 413
          ? tr('api.im.payload_too_large')
          : status === 400 || status === 422
            ? tr('api.im.invalid_request')
            : status >= 500
              ? tr('api.im.internal_error')
              : tr('api.im.invalid_request')
    const responseStatus = status >= 400 && status <= 599 ? status : 500
    return jsonResponse({ error: { code, message } }, responseStatus)
  }
}

export async function receiveImFrame(c: Context, im?: ImRuntime): Promise<Response> {
  return receiveImFrameRequest(c.req.raw, im, {
    remoteAddress: remoteAddressFromContext(c),
  })
}

const MAX_IM_ACK_BYTES = 64 * 1024
const STREAM_HEARTBEAT_MS = 20_000
const STREAM_ENCODER = new TextEncoder()

/**
 * Authenticated reverse-delivery SSE stream for outbound-only (NAT) IM peers.
 * Frames remain E2EE PeerRelayFrames; delivery is only acknowledged via POST /a2a/ack.
 */
export async function streamImFramesRequest(request: Request, im?: ImRuntime): Promise<Response> {
  if (!im) {
    return jsonResponse(
      { error: { code: 'im_unavailable', message: tr('api.im.unavailable') } },
      503,
    )
  }
  let nodeId: string
  try {
    const auth = await im.authenticateStreamRequest(
      'GET',
      '/a2a/stream',
      new Uint8Array(0),
      request.headers,
    )
    nodeId = auth.nodeId
  } catch {
    return jsonResponse(
      { error: { code: 'IM_AUTH_FAILED', message: tr('api.im.invalid_request') } },
      401,
    )
  }

  let closed = false
  let disposeStream: (() => void) | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const cleanup = () => {
        if (closed) return
        closed = true
        if (heartbeat) {
          clearInterval(heartbeat)
          heartbeat = undefined
        }
        disposeStream?.()
        disposeStream = undefined
        try {
          controller.close()
        } catch {
          // already closed
        }
      }
      const enqueue = (text: string) => {
        if (closed) return
        try {
          controller.enqueue(STREAM_ENCODER.encode(text))
        } catch {
          cleanup()
        }
      }

      request.signal.addEventListener('abort', cleanup, { once: true })
      try {
        enqueue(`event: ready\ndata: ${JSON.stringify({ node_id: im.identity.node_id })}\n\n`)
        disposeStream = await im.openReverseStream(
          nodeId,
          (frame) => {
            enqueue(`event: frame\nid: ${frame.event_id}\ndata: ${JSON.stringify(frame)}\n\n`)
          },
          cleanup,
        )
        heartbeat = setInterval(() => {
          enqueue('event: ping\ndata: {}\n\n')
        }, STREAM_HEARTBEAT_MS)
        heartbeat.unref?.()
      } catch {
        cleanup()
      }
    },
    cancel() {
      if (closed) return
      closed = true
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = undefined
      }
      disposeStream?.()
      disposeStream = undefined
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}

export async function streamImFrames(c: Context, im?: ImRuntime): Promise<Response> {
  return streamImFramesRequest(c.req.raw, im)
}

/** Explicit Ed25519-signed acknowledgement for frames delivered over GET /a2a/stream. */
export async function ackImFramesRequest(request: Request, im?: ImRuntime): Promise<Response> {
  if (!im) {
    return jsonResponse(
      { error: { code: 'im_unavailable', message: tr('api.im.unavailable') } },
      503,
    )
  }
  const body = await readBoundedBody(request, MAX_IM_ACK_BYTES)
  if (!body) {
    return jsonResponse(
      { error: { code: 'payload_too_large', message: tr('api.im.payload_too_large') } },
      413,
    )
  }
  let nodeId: string
  try {
    const auth = await im.authenticateStreamRequest('POST', '/a2a/ack', body, request.headers)
    nodeId = auth.nodeId
  } catch {
    return jsonResponse(
      { error: { code: 'IM_AUTH_FAILED', message: tr('api.im.invalid_request') } },
      401,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    return jsonResponse(
      { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
      400,
    )
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as { event_ids?: unknown }).event_ids) ||
    (parsed as { event_ids: unknown[] }).event_ids.length > 100 ||
    !(parsed as { event_ids: unknown[] }).event_ids.every(
      (id) => typeof id === 'string' && id.length > 0 && id.length <= 128,
    )
  ) {
    return jsonResponse(
      { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
      400,
    )
  }
  const result = await im.acknowledgeReverseFrames(
    nodeId,
    (parsed as { event_ids: string[] }).event_ids,
  )
  return jsonResponse({ ok: true, acked: result.acked }, 200)
}

export async function ackImFrames(c: Context, im?: ImRuntime): Promise<Response> {
  return ackImFramesRequest(c.req.raw, im)
}
