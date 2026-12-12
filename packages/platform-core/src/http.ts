/**
 * What every `/platform/v1/*` route shares: a request id on each response and
 * one error envelope for every failure.
 */
import type { Context, ErrorHandler, MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import {
  PlatformError,
  X_REQUEST_ID,
  errorEnvelope,
  errorStatus,
  isPlatformError,
  newRequestId,
} from './errors.js'

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
/** Where a request's id is kept while the request is answered. */
export const REQUEST_ID_KEY = 'requestId'

/**
 * Gives every response an `X-Request-Id`: the request's own when it sent a
 * usable one. A request keeps the one it was first given, however many
 * routers it passes through.
 */
export function requestIdMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const kept: unknown = c.get(REQUEST_ID_KEY)
    let id = typeof kept === 'string' ? kept : undefined
    if (!id) {
      const incoming = c.req.header(X_REQUEST_ID)
      id = incoming && REQUEST_ID.test(incoming) ? incoming : newRequestId()
      c.set(REQUEST_ID_KEY, id)
    }
    await next()
    c.header(X_REQUEST_ID, id)
  }
}

/**
 * Answers every unhandled failure in the platform's error envelope. A failure
 * the platform did not raise itself reaches the caller as `internal_error`
 * without its text; report it through `onUnexpected` so it is not lost.
 */
export function platformOnError(onUnexpected?: (error: unknown) => void): ErrorHandler {
  return (error, c) => {
    if (!isPlatformError(error)) onUnexpected?.(error)
    return c.json(errorEnvelope(error), errorStatus(error) as ContentfulStatusCode)
  }
}

/** Reads a JSON request body, rejecting anything that is not one object. */
export async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    body = undefined
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw PlatformError.invalid('body', 'expected_a_json_object')
  return body as Record<string, unknown>
}
