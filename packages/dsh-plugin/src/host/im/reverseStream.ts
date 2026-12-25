import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { LOOPBACK, MAX_FRAME_BYTES, REQUEST_TIMEOUT_MS } from './transport.js'

const MAX_SSE_EVENT_BYTES = MAX_FRAME_BYTES + 8 * 1024

export interface SseMessage {
  event: string
  id?: string
  data: string
}

/** Incremental, bounded SSE parser for `/a2a/stream`. */
export class SseParser {
  private buffer = ''
  private event = 'message'
  private id: string | undefined
  private dataLines: string[] = []
  private dataBytes = 0

  constructor(private readonly onEvent: (msg: SseMessage) => void) {}

  feed(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.buffer += text
    for (;;) {
      const nl = this.buffer.indexOf('\n')
      if (nl < 0) break
      let line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.processLine(line)
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_SSE_EVENT_BYTES) {
      throw new Error('sse_event_too_large')
    }
  }

  private processLine(line: string): void {
    if (line === '') {
      if (this.dataLines.length > 0) {
        const msg: SseMessage = {
          event: this.event || 'message',
          ...(this.id !== undefined ? { id: this.id } : {}),
          data: this.dataLines.join('\n'),
        }
        this.reset()
        this.onEvent(msg)
      } else {
        this.reset()
      }
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') {
      this.event = value
    } else if (field === 'id') {
      this.id = value
    } else if (field === 'data') {
      this.dataBytes += Buffer.byteLength(value, 'utf8') + 1
      if (this.dataBytes > MAX_SSE_EVENT_BYTES) {
        throw new Error('sse_event_too_large')
      }
      this.dataLines.push(value)
    }
  }

  private reset(): void {
    this.event = 'message'
    this.id = undefined
    this.dataLines = []
    this.dataBytes = 0
  }
}

export function deriveA2aSubpath(endpoint: string, suffix: '/stream' | '/ack'): string {
  const url = new URL(endpoint)
  const base = url.pathname.replace(/\/+$/u, '')
  url.pathname = base.endsWith('/a2a') ? `${base}${suffix}` : `${base}/a2a${suffix}`
  return url.href
}

export interface ReverseStreamHandlers {
  onReady?: () => void
  onFrame: (rawJson: string) => Promise<void> | void
}

export function directImStream(
  endpoint: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  handlers: ReverseStreamHandlers,
): Promise<{ status: number }> {
  if (!endpoint) return Promise.resolve({ status: 0 })
  const url = new URL(deriveA2aSubpath(endpoint, '/stream'))
  const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve) => {
    let settled = false
    const done = (status: number) => {
      if (settled) return
      settled = true
      resolve({ status })
    }
    const req = reqFn(
      url,
      {
        method: 'GET',
        agent: false,
        signal,
        ...(url.protocol === 'http:' && url.hostname === 'localhost'
          ? { hostname: LOOPBACK, setHost: false }
          : {}),
        headers: {
          host: url.host,
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
          ...headers,
        },
      },
      (response) => {
        const status = response.statusCode ?? 500
        if (status !== 200) {
          response.resume()
          done(status)
          return
        }
        handlers.onReady?.()
        let chain = Promise.resolve()
        const parser = new SseParser((msg) => {
          if (msg.event === 'frame' && msg.data) {
            chain = chain.then(() => handlers.onFrame(msg.data)).catch(() => undefined)
          }
        })
        response.on('data', (chunk: Buffer) => {
          try {
            parser.feed(chunk)
          } catch {
            response.destroy()
            done(413)
          }
        })
        response.once('end', () => {
          void chain.finally(() => done(200))
        })
        response.once('error', () => {
          void chain.finally(() => done(0))
        })
      },
    )
    req.once('error', () => done(0))
    req.end()
  })
}

export function directImAck(
  endpoint: string,
  body: Buffer,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<boolean> {
  if (!endpoint) return Promise.resolve(false)
  const url = new URL(deriveA2aSubpath(endpoint, '/ack'))
  const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve) => {
    const req = reqFn(
      url,
      {
        method: 'POST',
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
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
        response.resume()
        const status = response.statusCode ?? 500
        resolve(status >= 200 && status < 300)
      },
    )
    req.once('error', () => resolve(false))
    req.end(body)
  })
}

export interface ReversePeerTarget {
  nodeId: string
  endpoint: string
  pendingOutbound: boolean
}

export interface ReverseStreamManagerOptions {
  signal: AbortSignal
  signStreamHeaders: (
    method: 'GET' | 'POST',
    path: '/a2a/stream' | '/a2a/ack',
    body: Uint8Array,
  ) => Promise<Record<string, string>>
  openStream: (
    peer: ReversePeerTarget,
    headers: Record<string, string>,
    signal: AbortSignal,
    handlers: ReverseStreamHandlers,
  ) => Promise<{ status: number }>
  sendAck: (
    peer: ReversePeerTarget,
    body: Buffer,
    headers: Record<string, string>,
    signal: AbortSignal,
  ) => Promise<boolean>
  onFrame: (peerNodeId: string, rawJson: string) => Promise<string | null>
  onStateChange?: (peerNodeId: string, connected: boolean) => void
  baseBackoffMs?: number
}

interface WorkerState {
  target: ReversePeerTarget
  controller: AbortController
  connected: boolean
  task: Promise<void>
}

export class ReverseStreamManager {
  private readonly workers = new Map<string, WorkerState>()
  private readonly baseBackoffMs: number

  constructor(private readonly options: ReverseStreamManagerOptions) {
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000
  }

  isConnected(nodeId: string): boolean {
    return this.workers.get(nodeId)?.connected === true
  }

  connectedNodeIds(): string[] {
    const out: string[] = []
    for (const [nodeId, worker] of this.workers) {
      if (worker.connected) out.push(nodeId)
    }
    return out
  }

  sync(targets: readonly ReversePeerTarget[]): void {
    if (this.options.signal.aborted) return
    const desired = new Map(targets.map((target) => [target.nodeId, target]))
    for (const [nodeId, worker] of [...this.workers.entries()]) {
      const next = desired.get(nodeId)
      if (!next || next.endpoint !== worker.target.endpoint) {
        worker.controller.abort()
        this.workers.delete(nodeId)
        if (worker.connected) {
          worker.connected = false
          this.options.onStateChange?.(nodeId, false)
        }
      } else {
        worker.target = next
      }
    }
    for (const target of desired.values()) {
      if (this.workers.has(target.nodeId)) continue
      this.startWorker(target)
    }
  }

  private startWorker(target: ReversePeerTarget): void {
    const controller = new AbortController()
    const worker: WorkerState = {
      target,
      controller,
      connected: false,
      task: Promise.resolve(),
    }
    this.workers.set(target.nodeId, worker)
    worker.task = this.runWorker(worker).finally(() => {
      if (this.workers.get(target.nodeId) === worker) {
        this.workers.delete(target.nodeId)
      }
      if (worker.connected) {
        worker.connected = false
        this.options.onStateChange?.(target.nodeId, false)
      }
    })
  }

  private async runWorker(worker: WorkerState): Promise<void> {
    const combined = AbortSignal.any([this.options.signal, worker.controller.signal])
    let attempt = 0
    while (!combined.aborted) {
      let becameReady = false
      let status: number
      try {
        const headers = await this.options.signStreamHeaders(
          'GET',
          '/a2a/stream',
          new Uint8Array(0),
        )
        const result = await this.options.openStream(worker.target, headers, combined, {
          onReady: () => {
            becameReady = true
            attempt = 0
            if (!worker.connected && !combined.aborted) {
              worker.connected = true
              this.options.onStateChange?.(worker.target.nodeId, true)
            }
          },
          onFrame: async (rawJson) => {
            if (combined.aborted) return
            const eventId = await this.options.onFrame(worker.target.nodeId, rawJson)
            if (!eventId || combined.aborted) return
            const ackBody = Buffer.from(JSON.stringify({ event_ids: [eventId] }), 'utf8')
            const ackHeaders = await this.options.signStreamHeaders('POST', '/a2a/ack', ackBody)
            await this.options.sendAck(worker.target, ackBody, ackHeaders, combined)
          },
        })
        status = result.status
      } catch {
        status = 0
      } finally {
        if (worker.connected) {
          worker.connected = false
          this.options.onStateChange?.(worker.target.nodeId, false)
        }
      }
      if (combined.aborted) break
      if (becameReady) {
        attempt = 0
      } else {
        attempt += 1
      }
      // 404 means the remote node does not support /a2a/stream yet; back off quietly.
      const delayMs =
        status === 404 || status === 405
          ? 5 * 60_000
          : status === 401 && worker.target.pendingOutbound
            ? Math.min(15_000, this.baseBackoffMs * 2 ** Math.min(attempt, 4))
            : Math.min(30_000, this.baseBackoffMs * 2 ** Math.min(attempt, 5))
      await sleepWithAbort(delayMs, combined)
    }
  }

  async close(): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const worker of this.workers.values()) {
      worker.controller.abort()
      tasks.push(worker.task)
    }
    this.workers.clear()
    await Promise.allSettled(tasks)
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
