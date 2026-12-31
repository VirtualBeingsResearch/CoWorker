import { useSyncExternalStore } from 'react'
import type { AdminSseEvent, ChannelStatusView } from '@coworker/web-contracts'
import { adminApi } from '../api/client'

/**
 * Live channel runtime status for the channel workbench: one snapshot of
 * `GET /api/admin/channels` kept fresh by the admin SSE stream
 * (`channel.status_changed` patches a single channel; graph/config events
 * trigger a throttled refetch, since enable/disable and config hot-reloads
 * both change what channels report).
 */
export type { ChannelStatusView }

interface ChannelStatusStoreState {
  readonly snapshots: readonly ChannelStatusView[]
  readonly loaded: boolean
}

let state: ChannelStatusStoreState = { snapshots: [], loaded: false }
const listeners = new Set<() => void>()
let fetchPromise: Promise<void> | null = null
let refetchQueued = false
let started = false

function setState(next: Partial<ChannelStatusStoreState>): void {
  state = { ...state, ...next }
  for (const listener of [...listeners]) listener()
}

async function refetch(): Promise<void> {
  if (fetchPromise) {
    refetchQueued = true
    return fetchPromise
  }
  fetchPromise = adminApi<{ channels: ChannelStatusView[] }>('/api/admin/channels', {
    cache: 'no-store',
  })
    .then((body) => {
      setState({ snapshots: body.channels ?? [], loaded: true })
    })
    .catch(() => {
      // A failing poll keeps the last snapshot; the next event retries.
      setState({ loaded: true })
    })
    .finally(() => {
      fetchPromise = null
      if (refetchQueued) {
        refetchQueued = false
        void refetch()
      }
    })
  return fetchPromise
}

const REFETCH_THROTTLE_MS = 1_000
let lastRefetchAt = 0

/**
 * Feeds one admin SSE event into the store. `AdminApp` forwards every event it
 * already receives, so the channel workbench never opens a second connection.
 */
export function notifyChannelStatusEvent(event: AdminSseEvent): void {
  if (!started) return
  if (event.type === 'channel.status_changed') {
    const updated = state.snapshots.map((snapshot) =>
      snapshot.id === event.channelId
        ? {
            ...snapshot,
            health: event.health.state,
            summary: event.health.summary,
            error: event.health.error,
            metrics: event.health.metrics,
            updatedAt: new Date().toISOString(),
          }
        : snapshot,
    )
    // An unknown channel means the snapshot is stale (a channel came online).
    if (state.snapshots.some((snapshot) => snapshot.id === event.channelId)) {
      setState({ snapshots: updated })
    } else {
      void refetch()
    }
    return
  }
  if (event.type === 'plugin.graph_changed' || event.type === 'config.patched') {
    const now = Date.now()
    if (now - lastRefetchAt < REFETCH_THROTTLE_MS) return
    lastRefetchAt = now
    void refetch()
  }
}

/** Starts polling + event feeding; idempotent, safe to call from one effect. */
export function startChannelStatusSync(): () => void {
  started = true
  void refetch()
  return () => {
    started = false
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ChannelStatusStoreState {
  return state
}

/** All registered channels with their real runtime state (possibly empty pre-load). */
export function useChannelStatuses(): readonly ChannelStatusView[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).snapshots
}

/** Whether the first snapshot has landed (cards can show a placeholder). */
export function useChannelStatusesLoaded(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).loaded
}

/** One channel's status snapshot by id, or `undefined` when unknown. */
export function useChannelStatus(
  channelId: string | null | undefined,
): ChannelStatusView | undefined {
  const snapshots = useChannelStatuses()
  if (!channelId) return undefined
  return snapshots.find((snapshot) => snapshot.id === channelId)
}

/**
 * Resolves the localized display name of a channel id from the live status
 * snapshot, falling back to the object form's requested locale shape.
 */
export function channelStatusDisplayName(
  snapshot: ChannelStatusView | undefined,
  language: 'zh' | 'en',
): string | null {
  if (!snapshot) return null
  const display = snapshot.displayName
  if (typeof display === 'string') return display
  return language === 'zh' ? display['zh-CN'] : display.en
}
