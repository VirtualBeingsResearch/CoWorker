import { fetchEventSource } from '@microsoft/fetch-event-source'
import type { AdminSseEvent } from '@coworker/web-contracts'
import { readAdminToken } from '../lib/adminToken'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

export interface AdminEventStreamCallbacks {
  readonly onEvent: (event: AdminSseEvent) => void
}

/**
 * Subscribes to `/api/admin/events` using `@microsoft/fetch-event-source` so
 * the existing Bearer admin token authenticates the stream without introducing
 * cookies or CSRF surface.
 */
export function startAdminEventStream(callbacks: AdminEventStreamCallbacks): () => void {
  const controller = new AbortController()
  let closed = false

  void fetchEventSource(`${API_BASE}/api/admin/events`, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${readAdminToken()}`,
    },
    signal: controller.signal,
    openWhenHidden: true,
    onopen: async (response) => {
      if (response.ok) return
      // Auth/config errors must stop retrying instead of flooding the console.
      if (response.status >= 400 && response.status < 500) {
        closed = true
        controller.abort()
      }
      throw new Error(`Admin event stream failed with HTTP ${response.status}`)
    },
    onmessage: (message) => {
      if (closed || !message.data) return
      try {
        const parsed = JSON.parse(message.data) as AdminSseEvent
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          callbacks.onEvent(parsed)
        }
      } catch {
        // Ignore malformed frames or heartbeat noise.
      }
    },
    onerror: () => {
      if (closed) {
        throw new Error('stopped')
      }
      // Return undefined so fetch-event-source performs its default retry backoff.
    },
  }).catch(() => {
    // Expected on abort during unmount or logout.
  })

  return () => {
    closed = true
    controller.abort()
  }
}
