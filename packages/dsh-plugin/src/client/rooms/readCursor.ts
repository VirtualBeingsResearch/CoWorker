import { useEffect, useRef } from 'react'
import { succeeded, type RoomCall, type RoomOutcome, type RoomView } from './types.js'

/** Report only messages that were exposed in the foreground for at least 350 ms. */
export function useReadCursor(room: RoomView, ownId: string, call: RoomCall, renderKey: string) {
  const surface = useRef<HTMLDivElement>(null)
  const sent = useRef(0)
  const lastRead = room.members.find((member) => member.member_id === ownId)?.last_read_seq ?? 0
  const { room_id: roomId, host_node_id: hostNodeId, read_receipts_enabled: enabled } = room

  useEffect(() => {
    const root = surface.current
    if (!root || !enabled || typeof IntersectionObserver === 'undefined') return
    const controller = new AbortController()
    const { signal } = controller
    const exposed = new Map<Element, ReturnType<typeof setTimeout>>()
    let highWater = Math.max(lastRead, sent.current)
    let report: ReturnType<typeof setTimeout> | undefined

    const foreground = () => document.visibilityState === 'visible' && document.hasFocus()
    function clear() {
      for (const timer of exposed.values()) clearTimeout(timer)
      exposed.clear()
      clearTimeout(report)
      highWater = Math.max(lastRead, sent.current)
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          clearTimeout(exposed.get(target))
          exposed.delete(target)
          if (!isIntersecting || !foreground()) continue
          const seq = Number((target as HTMLElement).dataset.cwrSeq)
          if (seq <= highWater || !Number.isSafeInteger(seq)) continue
          exposed.set(
            target,
            setTimeout(() => {
              exposed.delete(target)
              if (!foreground() || signal.aborted) return
              highWater = Math.max(seq, highWater)
              clearTimeout(report)
              report = setTimeout(() => {
                if (!foreground() || signal.aborted || highWater <= sent.current) return
                const reported = highWater
                void call<RoomOutcome>(
                  'roomAction',
                  {
                    roomId,
                    hostNodeId,
                    action: 'read_cursor',
                    params: { seq: reported },
                  },
                  signal,
                )
                  .then((result) => {
                    if (!signal.aborted && succeeded(result))
                      sent.current = Math.max(sent.current, reported)
                  })
                  .catch(() => {})
              }, 300)
            }, 350),
          )
        }
      },
      { threshold: 0.2 },
    )
    function begin() {
      observer.disconnect()
      clear()
      if (foreground())
        root?.querySelectorAll('[data-cwr-seq]').forEach((message) => observer.observe(message))
    }
    document.addEventListener('visibilitychange', begin, { signal })
    window.addEventListener('focus', begin, { signal })
    window.addEventListener('blur', begin, { signal })
    begin()
    return () => {
      controller.abort()
      observer.disconnect()
      clear()
    }
  }, [enabled, roomId, hostNodeId, lastRead, renderKey, call])

  return surface
}
