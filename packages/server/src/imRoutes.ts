import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ImRuntime } from '@coworker/core'
import { tr } from '@coworker/i18n'

export const MAX_IM_FRAME_BYTES = 20 * 1024 * 1024

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length')
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_IM_FRAME_BYTES) return null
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
      if (total > MAX_IM_FRAME_BYTES) {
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
  const body = await readBoundedBody(c.req.raw)
  if (!body) {
    return c.json(
      { error: { code: 'payload_too_large', message: tr('api.im.payload_too_large') } },
      413,
    )
  }
  try {
    const result = await im.receive(body, c.req.raw.headers)
    return c.json({ accepted: true, status: result.status }, 202)
  } catch (error) {
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status: unknown }).status)
        : 500
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code: unknown }).code)
        : 'internal_error'
    const message =
      status === 403
        ? tr('api.im.forbidden')
        : status === 400 || status === 422
          ? tr('api.im.invalid_request')
          : status >= 500
            ? tr('api.im.internal_error')
            : tr('api.im.invalid_request')
    const responseStatus = status >= 400 && status <= 599 ? status : 500
    return c.json({ error: { code, message } }, responseStatus as ContentfulStatusCode)
  }
}
