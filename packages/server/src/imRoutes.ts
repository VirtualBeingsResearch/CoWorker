import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ImRuntime } from '@coworker/core'
import { MAX_PAIRING_REQUEST_BYTES } from '@virtualbeings/im-proto/wire'
import { tr } from '@coworker/i18n'

export const MAX_IM_FRAME_BYTES = 20 * 1024 * 1024

function isLoopbackSource(c: Context): boolean {
  if (
    c.req.header('x-forwarded-for') ||
    c.req.header('x-real-ip') ||
    c.req.header('x-coworker-relay-session-id')
  ) {
    return false
  }
  const bindings = c.env as
    | {
        incoming?: { socket?: { remoteAddress?: string } }
        server?: { incoming?: { socket?: { remoteAddress?: string } } }
      }
    | undefined
  const addr = (
    bindings?.incoming?.socket?.remoteAddress ??
    bindings?.server?.incoming?.socket?.remoteAddress ??
    ''
  ).toLowerCase()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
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

export async function receiveImFrame(c: Context, im?: ImRuntime) {
  if (!im) {
    return c.json({ error: { code: 'im_unavailable', message: tr('api.im.unavailable') } }, 503)
  }
  const isPairAttempt = c.req.raw.headers.has('x-im-pair-token-id')
  if (isPairAttempt && !(await im.canAcceptPairingRequestHeader(c.req.raw.headers))) {
    return c.json({ error: { code: 'IM_AUTH_FAILED', message: tr('api.im.invalid_request') } }, 401)
  }
  const limit = isPairAttempt ? MAX_PAIRING_REQUEST_BYTES : MAX_IM_FRAME_BYTES
  const body = await readBoundedBody(c.req.raw, limit)
  if (!body) {
    return c.json(
      { error: { code: 'payload_too_large', message: tr('api.im.payload_too_large') } },
      413,
    )
  }
  try {
    const result = await im.receive(body, c.req.raw.headers, {
      fromLoopback: isLoopbackSource(c),
    })
    return c.json(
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
    return c.json({ error: { code, message } }, responseStatus as ContentfulStatusCode)
  }
}
