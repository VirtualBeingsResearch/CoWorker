import {
  TransportError,
  joinPath,
  responseError,
  transportResponse,
  type CoworkerTransport,
  type SseEvent,
  type SseListener,
  type SseStatusListener,
  type SseSubscription,
  type TransportDiagnosis,
  type TransportRequest,
  type TransportResponse,
} from './types.js'
import { isLoopbackHost, validateBaseUrl } from '../config.js'
import { readSseStream } from './sse.js'

export interface DirectTransportOptions {
  readonly baseUrl: string
  readonly token: string
  readonly developmentMode?: boolean
  readonly fetchImpl?: typeof fetch
}

const INITIAL_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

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

/**
 * Bearer-authenticated HTTP/SSE transport for a reachable Coworker instance.
 *
 * Public hosts require HTTPS. Loopback, private LAN addresses (RFC 1918,
 * link-local, `*.local`), and local child processes may use plaintext HTTP;
 * any other plaintext URL requires the per-teammate `developmentMode` opt-in
 * and is still refused for an unparseable URL.
 */
export class DirectTransport implements CoworkerTransport {
  readonly baseUrl: string
  readonly mode = 'direct' as const
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly abort = new AbortController()
  private readonly streams = new Set<AbortController>()

  constructor(options: DirectTransportOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
    const invalid = validateBaseUrl(baseUrl, options.developmentMode === true)
    if (invalid !== null) {
      throw new TransportError(`invalid Coworker base URL (${invalid})`, 'invalid_base_url')
    }
    this.baseUrl = baseUrl
    this.token = options.token.trim()
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private headers(extra?: Readonly<Record<string, string>>): Headers {
    const headers = new Headers(extra)
    if (this.token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.token}`)
    }
    return headers
  }

  async fetch(pathname: string, init: TransportRequest = {}): Promise<TransportResponse> {
    if (this.abort.signal.aborted) throw new TransportError('transport is closed', 'closed')
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    init.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), init.signal ? 120_000 : 120_000)
    timer.unref?.()
    try {
      const response = await this.fetchImpl(joinPath(this.baseUrl, pathname), {
        method: init.method ?? 'GET',
        headers: this.headers(init.headers),
        body: init.body as never,
        signal: controller.signal,
        redirect: 'manual',
      })
      const bytes = new Uint8Array(await response.arrayBuffer())
      return transportResponse(response.status, response.headers, bytes)
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new TransportError('request aborted', 'aborted')
      }
      throw new TransportError(
        error instanceof Error ? error.message : String(error),
        'network_error',
      )
    } finally {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', onAbort)
    }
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
    const streamAbort = controller.signal
    const cleanup = (): void => {
      signal.removeEventListener('abort', linked)
      this.streams.delete(controller)
      onStatus?.('closed')
    }
    void this.runSse(pathname, onEvent, streamAbort, onStatus).finally(cleanup)
    return {
      close: () => {
        controller.abort()
      },
    }
  }

  private async runSse(
    pathname: string,
    onEvent: SseListener,
    signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<void> {
    let attempt = 0
    while (!signal.aborted && !this.abort.signal.aborted) {
      onStatus?.('connecting')
      try {
        const response = await this.fetchImpl(joinPath(this.baseUrl, pathname), {
          method: 'GET',
          headers: this.headers({ accept: 'text/event-stream', 'cache-control': 'no-cache' }),
          signal,
        })
        if (response.status < 200 || response.status > 299) {
          const text = await response.text().catch(() => '')
          throw new TransportError(
            `SSE rejected with HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
            'sse_rejected',
            response.status,
          )
        }
        if (!response.body) throw new TransportError('SSE response has no body', 'sse_empty')
        onStatus?.('open')
        attempt = 0
        for await (const event of readSseStream(
          response.body as unknown as AsyncIterable<Uint8Array>,
        )) {
          if (signal.aborted) break
          onEvent(event)
        }
        onStatus?.('closed')
      } catch (error) {
        if (signal.aborted || this.abort.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        onStatus?.('error', message)
      }
      if (signal.aborted || this.abort.signal.aborted) return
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
        reachable: false,
        latencyMs: Date.now() - startedAt,
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    this.abort.abort()
    for (const stream of this.streams) stream.abort()
    this.streams.clear()
  }
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname)
  } catch {
    return false
  }
}

export type { SseEvent }
export { responseError }
