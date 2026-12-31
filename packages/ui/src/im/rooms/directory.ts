import { useCallback, useEffect, useState } from 'react'
import type { InboxRow, PairRequestItem, RoomCall, RoomInvite, RoomView } from './types.js'

const pollMs = 6_000
const initial = {
  rooms: [] as RoomView[],
  invites: [] as RoomInvite[],
  inbox: [] as InboxRow[],
  pairRequests: [] as PairRequestItem[],
}

export function useRoomDirectory(call: RoomCall) {
  const [data, setData] = useState(initial)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((current) => current + 1), [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let loading = false
    const isVisible = () => document.visibilityState !== 'hidden'
    async function read() {
      if (loading || signal.aborted || !isVisible()) return
      loading = true
      try {
        const pairRequestsPromise = call<PairRequestItem[]>('pairRequests.list', {}, signal).catch(
          () => undefined,
        )
        const workflows = await Promise.allSettled([
          call<RoomView[]>('listRooms', {}, signal),
          call<RoomInvite[]>('listRoomInvites', {}, signal),
          call<InboxRow[]>('listRoomInbox', {}, signal),
        ] as const)
        const pairRequests = await pairRequestsPromise
        if (signal.aborted) return
        const [rooms, invites, inbox] = workflows
        setData((current) => ({
          rooms: rooms.status === 'fulfilled' ? rooms.value : current.rooms,
          invites: invites.status === 'fulfilled' ? invites.value : current.invites,
          inbox: inbox.status === 'fulfilled' ? inbox.value : current.inbox,
          pairRequests: Array.isArray(pairRequests) ? pairRequests : current.pairRequests,
        }))
        setFailed(workflows.some((result) => result.status === 'rejected'))
      } finally {
        loading = false
        if (!signal.aborted) {
          setLoading(false)
          if (document.visibilityState !== 'hidden') timer = setTimeout(() => void read(), pollMs)
        }
      }
    }
    document.addEventListener(
      'visibilitychange',
      () => {
        clearTimeout(timer)
        if (document.visibilityState !== 'hidden') void read()
      },
      { signal },
    )
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [call, revision])
  return { data, loading, failed, refresh }
}
