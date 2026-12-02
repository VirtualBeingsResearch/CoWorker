/** Transport-neutral contracts shared by direct HTTPS and Relay E2EE. */

export type TransportMode = 'direct' | 'relay-e2ee'

export interface TransportRequest {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Uint8Array | string
  readonly signal?: AbortSignal
}

export interface TransportResponse {
  readonly status: number
  readonly headers: Headers
  readonly body: Buffer
  text(): string
  json<T = unknown>(): T
}

export interface SseEvent {
  readonly event: string
  readonly data: string
  readonly id?: string
  readonly retry?: number
}

export type SseStatus = 'connecting' | 'open' | 'closed' | 'error'

export interface SseSubscription {
  close(): void
}

export type SseListener = (event: SseEvent) => void
export type SseStatusListener = (status: SseStatus, detail?: string) => void

export interface TransportDiagnosis {
  readonly mode: TransportMode
  readonly baseUrl: string
  readonly instanceId?: string
  readonly reachable: boolean
  readonly latencyMs: number | null
  readonly status?: string
  readonly identityName?: string
  readonly model?: string
  readonly detail?: string
}

export interface CoworkerTransport {
  /** JSON or binary request with the transport's bearer credential attached. */
  fetch(path: string, init?: TransportRequest): Promise<TransportResponse>
  /** Long-lived SSE stream with automatic reconnect and exponential backoff. */
  openSse(
    path: string,
    onEvent: SseListener,
    signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<SseSubscription>
  diagnose(): Promise<TransportDiagnosis>
  close(): Promise<void>
}

export class TransportError extends Error {
  readonly code: string
  readonly status: number | null

  constructor(message: string, code = 'transport_error', status: number | null = null) {
    super(message)
    this.name = 'TransportError'
    this.code = code
    this.status = status
  }
}

export class TransportHttpError extends TransportError {
  readonly bodyText: string

  constructor(status: number, bodyText: string, message = `HTTP ${status}`) {
    super(message, 'http_error', status)
    this.name = 'TransportHttpError'
    this.bodyText = bodyText
  }
}

export function transportResponse(
  status: number,
  headers: Headers,
  body: Uint8Array,
): TransportResponse {
  const bytes = Buffer.from(body)
  return {
    status,
    headers,
    body: bytes,
    text: () => bytes.toString('utf8'),
    json<T = unknown>(): T {
      return JSON.parse(bytes.toString('utf8')) as T
    },
  }
}

export function joinPath(baseUrl: string, pathname: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (!pathname) return base
  return `${base}${pathname.startsWith('/') ? '' : '/'}${pathname}`
}

export async function responseError(
  response: TransportResponse,
  context: string,
): Promise<TransportHttpError> {
  const detail = response.text().slice(0, 500)
  return new TransportHttpError(
    response.status,
    detail,
    `${context} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
  )
}

export function mediaTypeOf(headers: Headers): string {
  return headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}
