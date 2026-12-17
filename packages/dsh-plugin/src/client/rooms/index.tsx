import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormatDate, InboxRow, RoomCall, RoomInvite, RoomView } from '@coworker/ui/im'

export type { RoomsPanelProps, RoomCall, RoomTranslate } from '@coworker/ui/im'
export { roomEn, roomZh } from './locales.js'

const pollMs = 6_000
const initial = { rooms: [] as RoomView[], invites: [] as RoomInvite[], inbox: [] as InboxRow[] }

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
        const workflows = await Promise.allSettled([
          call<RoomView[]>('listRooms', {}, signal),
          call<RoomInvite[]>('listRoomInvites', {}, signal),
          call<InboxRow[]>('listRoomInbox', {}, signal),
        ] as const)
        if (signal.aborted) return
        const [rooms, invites, inbox] = workflows
        setData((current) => ({
          rooms: rooms.status === 'fulfilled' ? rooms.value : current.rooms,
          invites: invites.status === 'fulfilled' ? invites.value : current.invites,
          inbox: inbox.status === 'fulfilled' ? inbox.value : current.inbox,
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

function aliasStore(nodeId: string) {
  const key = `coworker-im:room-aliases:${nodeId}`
  return {
    read(): Record<string, string> {
      try {
        const pairs: unknown = JSON.parse(window.localStorage.getItem(key) ?? '{}')
        return pairs && typeof pairs === 'object' && !Array.isArray(pairs)
          ? Object.fromEntries(
              Object.entries(pairs).filter(([, value]) => typeof value === 'string'),
            )
          : {}
      } catch {
        return {}
      }
    },
    write(value: Record<string, string>) {
      try {
        window.localStorage.setItem(key, JSON.stringify(value))
      } catch {
        /* The alias still works for this open panel. */
      }
    },
  }
}

export function useRoomAliases(nodeId: string) {
  const catalog = useMemo(() => aliasStore(nodeId), [nodeId])
  const [aliases, setAliases] = useState(() => catalog.read())
  const setAlias = useCallback(
    (key: string, value: string) => {
      setAliases((current) => {
        const next = { ...current }
        if (value) next[key] = value
        else delete next[key]
        catalog.write(next)
        return next
      })
    },
    [catalog],
  )
  return { aliases, setAlias }
}

export function useRoomDateFormat(locale: string) {
  return useMemo<FormatDate>(() => {
    let formatter: Intl.DateTimeFormat
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
    try {
      formatter = new Intl.DateTimeFormat(locale, options)
    } catch {
      formatter = new Intl.DateTimeFormat(undefined, options)
    }
    return (value) => {
      const date = new Date(value)
      return Number.isFinite(date.getTime()) ? formatter.format(date) : ''
    }
  }, [locale])
}

export { CreateRoom, Inbox, RoomDetail } from '@coworker/ui/im'
