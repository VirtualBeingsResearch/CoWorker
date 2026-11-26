import { randomBytes } from 'node:crypto'
import type { IncomingEvent } from './incomingContent.js'

export type InboundInterceptor = (event: IncomingEvent) => boolean

/**
 * Event-driven inbound queue matching Python's `InboxWatcher`:
 * - Supports interceptors (e.g. participant-bound bubbles)
 * - Supports event cancellation by `event_id`
 * - Supports event-driven wakeups for resting/sleeping `AgentLoop`
 */
export class InboxWatcher {
  private readonly queue: IncomingEvent[] = []
  private interceptors: InboundInterceptor[] = []
  private messageSignaled = false
  private readonly waiters = new Set<() => void>()

  setInterceptor(interceptor: InboundInterceptor | null): void {
    this.interceptors = interceptor ? [interceptor] : []
  }

  addInterceptor(interceptor: InboundInterceptor): void {
    this.interceptors.push(interceptor)
  }

  push(event: IncomingEvent, options: { wake?: boolean } = {}): string {
    const eventId = event.event_id ?? randomBytes(8).toString('hex')
    const normalized: IncomingEvent = {
      ...event,
      event_id: eventId,
      timestamp: event.timestamp ?? new Date().toISOString(),
    }
    for (const interceptor of this.interceptors) {
      if (interceptor(normalized)) {
        return eventId
      }
    }
    this.queue.push(normalized)
    if (options.wake !== false) {
      this.wake()
    }
    return eventId
  }

  cancel(eventId: string): boolean {
    const idx = this.queue.findIndex((e) => e.event_id === eventId)
    if (idx < 0) return false
    this.queue.splice(idx, 1)
    if (this.queue.length === 0) {
      this.messageSignaled = false
    }
    return true
  }

  getPending(): IncomingEvent[] {
    if (this.queue.length === 0) {
      this.messageSignaled = false
      return []
    }
    const items = this.queue.splice(0, this.queue.length)
    this.messageSignaled = false
    return items
  }

  requeueFront(events: IncomingEvent[]): void {
    if (events.length === 0) return
    this.queue.unshift(...events)
    this.messageSignaled = true
  }

  get size(): number {
    return this.queue.length
  }

  wake(): void {
    this.messageSignaled = true
    for (const resolve of [...this.waiters]) {
      this.waiters.delete(resolve)
      resolve()
    }
  }

  clearSignal(): void {
    if (this.queue.length === 0) {
      this.messageSignaled = false
    }
  }

  /**
   * Waits until a message arrives or `wake()` is called, or until `timeoutMs`
   * elapses / `signal` aborts. Returns `true` if woken by an event, `false` on
   * timeout or abort.
   */
  waitForMessage(timeoutMs?: number, signal?: AbortSignal): Promise<boolean> {
    if (this.messageSignaled || this.queue.length > 0) {
      this.messageSignaled = false
      return Promise.resolve(true)
    }
    if (signal?.aborted) {
      return Promise.resolve(false)
    }

    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | null = null
      let settled = false

      const finish = (woken: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.waiters.delete(onWake)
        signal?.removeEventListener('abort', onAbort)
        if (woken && this.queue.length === 0) {
          this.messageSignaled = false
        }
        resolve(woken)
      }

      const onWake = () => finish(true)
      const onAbort = () => finish(false)

      this.waiters.add(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined && timeoutMs >= 0) {
        timer = setTimeout(() => finish(false), timeoutMs)
      }
    })
  }
}
