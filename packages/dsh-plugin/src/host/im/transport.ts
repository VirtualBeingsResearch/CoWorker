import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { PeerDeliveryErrorCode } from './store.js'

export const LOOPBACK = '127.0.0.1'
// CoWorker's /a2a carrier also accepts 20 MiB, including the sealed envelope
// around one 10 MiB encrypted attachment chunk.
export const MAX_FRAME_BYTES = 20 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 5000
const MAX_ACK_BYTES = 2048
const UNAVAILABLE_STATUS = new Set([408, 502, 503, 504])
const UNAVAILABLE_ERROR = new Set([
  'ABORT_ERR',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
])

export function isLoopbackDirectEndpoint(input: string): boolean {
  try {
    const url = new URL(input)
    return [LOOPBACK, '[::1]', '::1', 'localhost'].includes(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Direct pairing endpoints may be bare origins or include a reverse-proxy path prefix. */
export function directEndpoint(input: string): string {
  if (input.length > 2048 || /[?#\s\\]/u.test(input) || !/^https?:\/\/[^/]+/i.test(input)) {
    throw new TypeError('invalid_endpoint')
  }
  const authority = /^https?:\/\/([^/]+)/i.exec(input)?.[1]
  if (!authority || authority.includes('@')) throw new TypeError('invalid_endpoint')
  const url = new URL(input)
  const loopback = [LOOPBACK, '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new TypeError('invalid_endpoint')
  }
  const base = url.pathname.replace(/\/+$/u, '')
  url.pathname = base.endsWith('/a2a') ? base : `${base}/a2a`
  return url.href
}

/** Leave the stream open on overflow so the caller can respond with 413. */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const declared = req.headers['content-length']
  if (declared !== undefined && Number(declared) > limit) return undefined
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = chunk as Buffer
    bytes += data.length
    if (bytes > limit) return undefined
    chunks.push(data)
  }
  return Buffer.concat(chunks, bytes)
}

export type SendOutcome = 'sent' | 'retry' | 'failed'

/**
 * Map one HTTP carrier response onto the fixed, non-sensitive health categories.
 * Never derive a code from URLs, headers, tokens, or a response body.
 */
export function frameErrorCode(status: number, bytes?: Buffer): PeerDeliveryErrorCode | undefined {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 408 || status === 425 || status === 429 || status >= 500) return 'unreachable'
  if (status < 200 || status >= 300) return 'rejected'
  if (!bytes || bytes.length > MAX_ACK_BYTES) return 'rejected'
  try {
    const ack: unknown = JSON.parse(bytes.toString('utf8'))
    return ack !== null &&
      typeof ack === 'object' &&
      'accepted' in ack &&
      ack.accepted === true &&
      'status' in ack &&
      (ack.status === 'delivered' || ack.status === 'duplicate' || ack.status === 'forwarded')
      ? undefined
      : 'rejected'
  } catch {
    return 'rejected'
  }
}

export function frameOutcome(status: number, bytes?: Buffer): SendOutcome {
  if (status < 200 || status >= 300) {
    return [401, 403, 408, 425, 429].includes(status) || status >= 500 ? 'retry' : 'failed'
  }
  if (!bytes || bytes.length > MAX_ACK_BYTES) return 'failed'
  try {
    const ack: unknown = JSON.parse(bytes.toString('utf8'))
    return ack !== null &&
      typeof ack === 'object' &&
      'accepted' in ack &&
      ack.accepted === true &&
      'status' in ack &&
      (ack.status === 'delivered' || ack.status === 'duplicate' || ack.status === 'forwarded')
      ? 'sent'
      : 'failed'
  } catch {
    return 'failed'
  }
}

export function framePairStatus(bytes?: Buffer): 'paired' | 'pending' | undefined {
  if (!bytes || bytes.length > MAX_ACK_BYTES) return undefined
  try {
    const ack: unknown = JSON.parse(bytes.toString('utf8'))
    if (ack !== null && typeof ack === 'object' && 'pair_status' in ack) {
      if (ack.pair_status === 'paired' || ack.pair_status === 'pending') return ack.pair_status
    }
    return undefined
  } catch {
    return undefined
  }
}

export function postFrame(
  endpoint: string,
  body: Buffer,
  headers: Record<string, string>,
  signal: AbortSignal,
  onUnavailable?: () => void,
  onError?: (code: PeerDeliveryErrorCode) => void,
  onPairStatus?: (status: 'paired' | 'pending' | undefined) => void,
): Promise<SendOutcome> {
  if (!endpoint) {
    if (!signal.aborted) {
      onUnavailable?.()
      onError?.('unreachable')
    }
    return Promise.resolve('retry')
  }
  const url = new URL(endpoint)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve) => {
    const req = request(
      url,
      {
        method: 'POST',
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        // Avoid using DNS to determine where an otherwise permitted cleartext request goes.
        ...(url.protocol === 'http:' && url.hostname === 'localhost'
          ? { hostname: LOOPBACK, setHost: false }
          : {}),
        headers: {
          host: url.host,
          'content-type': 'application/json',
          'content-length': String(body.length),
          ...headers,
        },
      },
      (response) => {
        void (async () => {
          try {
            const status = response.statusCode ?? 500
            if (status < 200 || status >= 300) {
              if (UNAVAILABLE_STATUS.has(status)) onUnavailable?.()
              const code = frameErrorCode(status)
              if (code) onError?.(code)
              response.destroy()
              resolve(frameOutcome(status))
              return
            }
            const bytes = await readBody(response, MAX_ACK_BYTES)
            if (!bytes) response.destroy()
            const code = frameErrorCode(status, bytes)
            if (code && !signal.aborted) onError?.(code)
            const outcome = frameOutcome(status, bytes)
            if (outcome === 'sent') onPairStatus?.(framePairStatus(bytes))
            resolve(outcome)
          } catch {
            if (!signal.aborted) onError?.('rejected')
            resolve('retry')
          }
        })()
      },
    )
    req.once('error', (error: NodeJS.ErrnoException) => {
      if (!signal.aborted) {
        if (error.code && UNAVAILABLE_ERROR.has(error.code)) onUnavailable?.()
        onError?.('unreachable')
      }
      resolve('retry')
    })
    req.end(body)
  })
}
