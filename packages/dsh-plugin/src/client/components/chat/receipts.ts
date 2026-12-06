/// <reference lib="dom" />

import type { HumanRoomView, ImCall } from '../../imViews.js'

export const scope = (room: Pick<HumanRoomView, 'room_id' | 'host_node_id' | 'actor'>) => ({
  room_id: room.room_id,
  host_node_id: room.host_node_id,
  actor: room.actor,
})
export const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
export const failureText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A read requires uninterrupted dwell both in this scrollport and in a visible tab. */
export function observeReceipts(
  root: HTMLElement,
  seen: { current: number },
  mark: (seq: number) => Promise<void>,
): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {}
  const visible = new Set<Element>()
  const timers = new Map<Element, ReturnType<typeof setTimeout>>()
  let highest = seen.current,
    sending = false,
    disposed = false
  const flush = async () => {
    if (sending || disposed || seen.current >= highest) return
    sending = true
    try {
      while (!disposed && seen.current < highest) {
        const seq = highest
        await mark(seq)
        seen.current = Math.max(seen.current, seq)
      }
    } catch {
      /* Re-entry or a later visible message retries a failed cursor. */
    } finally {
      sending = false
    }
  }
  const cancel = (node: Element) => {
    clearTimeout(timers.get(node))
    timers.delete(node)
  }
  const start = (node: Element) => {
    const seq = Number(node.getAttribute('data-seq'))
    if (
      document.visibilityState !== 'visible' ||
      !Number.isSafeInteger(seq) ||
      seq <= seen.current ||
      timers.has(node)
    )
      return
    timers.set(
      node,
      setTimeout(() => {
        timers.delete(node)
        if (!disposed && document.visibilityState === 'visible' && visible.has(node)) {
          highest = Math.max(highest, seq)
          void flush()
        }
      }, 300),
    )
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRect.height > 0) {
          visible.add(entry.target)
          start(entry.target)
        } else {
          visible.delete(entry.target)
          cancel(entry.target)
        }
      }
    },
    { root, threshold: 0 },
  )
  const visibility = () => {
    for (const node of visible) {
      cancel(node)
      start(node)
    }
  }
  root.querySelectorAll('[data-seq]').forEach((node) => observer.observe(node))
  document.addEventListener('visibilitychange', visibility)
  return () => {
    disposed = true
    observer.disconnect()
    document.removeEventListener('visibilitychange', visibility)
    for (const node of timers.keys()) cancel(node)
  }
}

export function canPost(room: HumanRoomView, thread: boolean): boolean {
  return (
    room.kind !== 'space' &&
    !room['migration'] &&
    !room['migrated_to'] &&
    !(typeof room['eviction_at'] === 'number' && room['eviction_at'] <= Date.now()) &&
    (thread ? room.allow_comments : room.post_policy === 'all' || room.role !== 'member')
  )
}

export async function uploadFile(room: HumanRoomView, call: ImCall, file: File): Promise<unknown> {
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  const manifest = await call('im.prepareAttachment', {
    ...scope(room),
    filename: file.name,
    media_type: file.type || 'application/octet-stream',
    data_base64: data,
    max_bytes: Math.min(10 * 1024 * 1024, room.max_attachment_bytes),
  })
  await call('im.uploadAttachment', { ...scope(room), manifest })
  return manifest
}
