/**
 * `/a2a`: where other `im-proto` nodes post their frames — invites, messages,
 * the relays of a multi-hop path. The entry the CoWorker server has, answered
 * the same way here, so that a peer needs to know nothing about which kind of
 * host it is talking to.
 *
 * Nothing is read of a frame here beyond its size. Who sent it is said by its
 * signature, and `im-proto` is what checks that.
 */
import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ImRuntime } from '@coworker/core'
import { tr } from '@coworker/i18n'

/** A frame is at most this large, as the CoWorker server keeps it. */
export const MAX_IM_FRAME_BYTES = 20 * 1024 * 1024

/** The frame's bytes, or `null` when it is past the limit. Nothing is left open either way. */
async function frameOf(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length')
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_IM_FRAME_BYTES) return null
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_IM_FRAME_BYTES) return null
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

export function mountFederation(app: Hono, im: ImRuntime): void {
  app.post('/a2a', async (c: Context) => {
    const frame = await frameOf(c.req.raw)
    if (!frame)
      return c.json(
        { error: { code: 'payload_too_large', message: tr('api.im.payload_too_large') } },
        413,
      )
    try {
      const result = await im.receive(frame, c.req.raw.headers)
      return c.json({ accepted: true, status: result.status }, 202)
    } catch (error) {
      // What went wrong is `im-proto`'s to say to its own log; a peer is told what it can act on.
      const failed = error as { status?: unknown; code?: unknown }
      const status =
        typeof failed.status === 'number' && failed.status >= 400 && failed.status <= 599
          ? failed.status
          : 500
      const message = tr(
        status === 403
          ? 'api.im.forbidden'
          : status === 500
            ? 'api.im.internal_error'
            : 'api.im.invalid_request',
      )
      return c.json(
        {
          error: {
            code: typeof failed.code === 'string' ? failed.code : 'internal_error',
            message,
          },
        },
        status as ContentfulStatusCode,
      )
    }
  })
}
