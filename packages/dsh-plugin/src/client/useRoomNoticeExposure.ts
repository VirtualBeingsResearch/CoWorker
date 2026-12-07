import { useEffect, type RefObject } from 'react'
import { isForeground } from './messageExposure.js'
import type { RoomOutcome } from './rooms/types.js'

export type AcknowledgeInbox = (ids: readonly string[], signal: AbortSignal) => Promise<RoomOutcome>

/** Only acknowledge room notices while the selected room panel is visible in a focused window. */
export function useRoomNoticeExposure(
  surface: RefObject<HTMLDivElement | null>,
  roomKey: string,
  ids: readonly string[] | undefined,
  acknowledge: AcknowledgeInbox,
) {
  useEffect(() => {
    const room = surface.current
    if (!room || !ids?.length || typeof IntersectionObserver === 'undefined') return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(timer)
      if (!entry?.isIntersecting || !isForeground() || lifetime.signal.aborted) return
      timer = setTimeout(() => {
        if (lifetime.signal.aborted || !isForeground() || !room.getClientRects().length) return
        // Process at most one batch for this projection. Refresh or focus can retry failures.
        observer.disconnect()
        void acknowledge(ids, lifetime.signal)
      }, 350)
    })
    function pause() {
      observer.disconnect()
      observer.takeRecords()
      clearTimeout(timer)
    }
    function resume() {
      pause()
      if (isForeground() && room) observer.observe(room)
    }
    const options = { signal: lifetime.signal }
    document.addEventListener('visibilitychange', resume, options)
    window.addEventListener('focus', resume, options)
    window.addEventListener('blur', pause, options)
    resume()
    return () => {
      lifetime.abort()
      pause()
    }
  }, [surface, roomKey, ids, acknowledge])
}
