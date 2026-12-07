import { useEffect, useRef } from 'react'
import { isForeground, useMessageExposure } from '../messageExposure.js'
import { succeeded, type RoomCall, type RoomOutcome, type RoomView } from './types.js'

export function useReadCursor(
  room: RoomView,
  ownId: string,
  call: RoomCall,
  renderKey: string,
  visible: boolean,
  onRead: (id: string) => void,
) {
  const surface = useRef<HTMLDivElement>(null)
  const sent = useRef(0)
  const enqueue = useRef<(seq: number) => void>(() => {})
  const lastRead = room.members.find((member) => member.member_id === ownId)?.last_read_seq ?? 0
  const { room_id: roomId, host_node_id: hostNodeId } = room
  const enabled = room.read_receipts_enabled && !room.archived

  useEffect(() => {
    if (!enabled || !visible) return
    const controller = new AbortController()
    const { signal } = controller
    let highWater = Math.max(lastRead, sent.current)
    let timer: ReturnType<typeof setTimeout> | undefined
    const reset = () => {
      clearTimeout(timer)
      highWater = Math.max(lastRead, sent.current)
    }
    enqueue.current = (seq) => {
      if (!Number.isSafeInteger(seq) || seq <= highWater) return
      highWater = seq
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (!isForeground() || signal.aborted || highWater <= sent.current) return
        const reported = highWater
        void call<RoomOutcome>(
          'roomAction',
          { roomId, hostNodeId, action: 'read_cursor', params: { seq: reported } },
          signal,
        )
          .then((result) => {
            if (!signal.aborted && succeeded(result))
              sent.current = Math.max(sent.current, reported)
          })
          .catch(() => {})
      }, 300)
    }
    document.addEventListener('visibilitychange', reset, { signal })
    window.addEventListener('blur', reset, { signal })
    return () => {
      controller.abort()
      reset()
      enqueue.current = () => {}
    }
  }, [call, enabled, visible, hostNodeId, roomId, lastRead])

  useMessageExposure(surface, '[data-cwr-seq]', renderKey, visible, (target) => {
    const id = target.dataset.cwiReceived
    if (id) onRead(id)
    enqueue.current(Number(target.dataset.cwrSeq))
  })
  return surface
}
