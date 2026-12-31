import {
  CopyButton,
  KeyValueList,
  NoticeBanner,
  SectionCard,
  useConfirm,
} from '../patterns/index.js'
import {
  Button,
  EmptyState,
  LoadingState,
  Pill,
  Tag,
  useToast,
  type TagTone,
} from '../primitives/index.js'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminClass } from './classes.js'
import css from './hostedRooms.module.css'
import type { FormatDate, HostedRoom, RoomCall, Translate } from './model.js'
import { hostedRoomState, useOwnedSignal, KINDS } from './model.js'

const hostedRoomTones = {
  active: 'success',
  retiring: 'warning',
  archived: 'muted',
} satisfies Record<ReturnType<typeof hostedRoomState>, TagTone>

const FILTERS = ['all', 'active', 'retiring', 'archived'] as const
type HostedRoomFilter = (typeof FILTERS)[number]

function isoDeadline(deadline: number | undefined): string | undefined {
  if (deadline === undefined) return
  const date = new Date(deadline)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function isHostedRoom(value: unknown): value is HostedRoom {
  if (!value || typeof value !== 'object') return false
  const room = value as Partial<HostedRoom>
  return (
    typeof room.room_id === 'string' &&
    room.room_id.length > 0 &&
    typeof room.host_node_id === 'string' &&
    room.host_node_id.length > 0 &&
    typeof room.name === 'string' &&
    typeof room.owner_member_id === 'string' &&
    typeof room.member_count === 'number' &&
    Number.isSafeInteger(room.member_count) &&
    room.member_count >= 0 &&
    room.kind !== undefined &&
    KINDS.includes(room.kind) &&
    typeof room.archived === 'boolean' &&
    (room.eviction_at === undefined ||
      (typeof room.eviction_at === 'number' && isoDeadline(room.eviction_at) !== undefined))
  )
}

type ListState = {
  rooms?: HostedRoom[]
  loading: boolean
  failed: boolean
}
type Retirement =
  | { roomId: string; status: 'pending' | 'failed' }
  | { roomId: string; status: 'scheduled'; deadline: number }

export function HostedRoomsPanel({
  call,
  format,
  t,
}: {
  call: RoomCall
  format: FormatDate
  t: Translate
}) {
  const owner = useOwnedSignal()
  const running = useRef(false)
  const confirm = useConfirm()
  const notify = useToast()
  const [list, setList] = useState<ListState>({ loading: true, failed: false })
  const [revision, setRevision] = useState(0)
  const [filter, setFilter] = useState<HostedRoomFilter>('all')
  const [retirement, setRetirement] = useState<Retirement>()

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      setList((current) => ({ ...current, loading: true, failed: false }))
      try {
        const rooms = await call<unknown>('listHostedRooms', {}, signal)
        if (!Array.isArray(rooms) || !rooms.every(isHostedRoom)) {
          throw new TypeError('Invalid hosted rooms response')
        }
        if (!signal.aborted) setList({ rooms, loading: false, failed: false })
      } catch {
        if (!signal.aborted) {
          setList((current) => ({ ...current, loading: false, failed: true }))
        }
      }
    }
    void read()
    return () => controller.abort()
  }, [call, revision])

  async function retire(roomId: string) {
    const signal = owner.current?.signal
    if (!signal || running.current || list.loading || list.failed) return
    running.current = true
    setRetirement({ roomId, status: 'pending' })
    try {
      const result = await call<{ eviction_at: number }>('retireHostedRoom', { roomId }, signal)
      if (signal.aborted) return
      const deadline = result?.eviction_at
      if (typeof deadline !== 'number' || !isoDeadline(deadline)) {
        throw new TypeError('Invalid retirement deadline')
      }
      setList((current) => ({
        ...current,
        rooms: current.rooms?.map((room) =>
          room.room_id === roomId ? { ...room, eviction_at: deadline } : room,
        ),
      }))
      setRetirement({ roomId, status: 'scheduled', deadline })
      notify({ message: t('hostedRooms.retirementScheduled', { date: format(deadline) }) })
    } catch {
      if (!signal.aborted) setRetirement({ roomId, status: 'failed' })
      throw new Error(t('hostedRooms.retirementFailed'))
    } finally {
      running.current = false
    }
  }

  function requestRetire(room: HostedRoom) {
    if (list.loading || list.failed || busy || needsRefresh) return
    void confirm({
      title: t('hostedRooms.retireTitle', { name: room.name }),
      description: t('hostedRooms.retirementConfirm'),
      tone: 'danger',
      confirmLabel: t('rooms.confirm'),
      cancelLabel: t('rooms.cancel'),
      onConfirm: () => retire(room.room_id),
      formatError: (caught) =>
        caught instanceof Error ? caught.message : t('hostedRooms.retirementFailed'),
    })
  }

  const rooms = list.rooms ?? []
  const counts = useMemo(
    () => ({
      all: rooms.length,
      active: rooms.filter((room) => hostedRoomState(room) === 'active').length,
      retiring: rooms.filter((room) => hostedRoomState(room) === 'retiring').length,
      archived: rooms.filter((room) => hostedRoomState(room) === 'archived').length,
    }),
    [rooms],
  )
  const visible = useMemo(
    () => (filter === 'all' ? rooms : rooms.filter((room) => hostedRoomState(room) === filter)),
    [rooms, filter],
  )

  const busy = retirement?.status === 'pending'
  const needsRefresh = retirement?.status === 'failed'
  const refreshList = () => {
    setRetirement(undefined)
    setRevision((current) => current + 1)
  }

  return (
    <SectionCard
      className={`${adminClass('admin-surface cwg-card')} ${css.section}`}
      title={t('hostedRooms.title')}
      description={t('hostedRooms.description')}
      badge={
        list.rooms
          ? { label: t('hostedRooms.count', { count: list.rooms.length }), tone: 'accent' }
          : undefined
      }
      badgeShape="pill"
      action={
        <Button variant="outline" size="sm" disabled={list.loading || busy} onClick={refreshList}>
          {t(list.loading ? 'refreshing' : 'rooms.refresh')}
        </Button>
      }
    >
      {list.loading && !list.rooms && <LoadingState message={t('refreshing')} />}

      {list.failed && (
        <NoticeBanner
          tone="danger"
          role="alert"
          actions={
            <Button size="sm" variant="outline" onClick={refreshList}>
              {t('rooms.refresh')}
            </Button>
          }
        >
          {t('hostedRooms.loadFailed')}
        </NoticeBanner>
      )}

      {retirement?.status === 'scheduled' && (
        <NoticeBanner tone="success" role="status">
          {t('hostedRooms.retirementScheduled', { date: format(retirement.deadline) })}
        </NoticeBanner>
      )}

      {retirement?.status === 'failed' && (
        <NoticeBanner
          tone="danger"
          role="alert"
          actions={
            <Button size="sm" variant="outline" onClick={refreshList}>
              {t('rooms.refresh')}
            </Button>
          }
        >
          {t('hostedRooms.retirementFailed')}
        </NoticeBanner>
      )}

      {!list.failed && !list.loading && list.rooms?.length === 0 && (
        <EmptyState message={t('hostedRooms.empty')} />
      )}

      {rooms.length > 0 && (
        <>
          <div className={css.filters} role="group" aria-label={t('hostedRooms.filter.label')}>
            {FILTERS.map((key) => (
              <Pill key={key} pressed={filter === key} onClick={() => setFilter(key)}>
                {t(key === 'all' ? 'hostedRooms.filter.all' : `hostedRooms.${key}`)} {counts[key]}
              </Pill>
            ))}
          </div>
          {visible.length === 0 ? (
            <EmptyState
              announce
              message={t('hostedRooms.filterEmpty')}
              action={
                <Button size="sm" variant="outline" onClick={() => setFilter('all')}>
                  {t('hostedRooms.clearFilter')}
                </Button>
              }
            />
          ) : (
            <ul className={css.list} aria-busy={list.loading}>
              {visible.map((room) => {
                const state = hostedRoomState(room)
                const deadline = isoDeadline(room.eviction_at)
                const rowPending = busy && retirement.roomId === room.room_id
                return (
                  <li key={room.room_id} className={`${css.card} ${css.stack}`}>
                    <div className={`${css.row} ${css.header}`}>
                      <span className={css.roomName}>
                        <bdi>{room.name}</bdi>
                      </span>
                      <Tag shape="pill" dot tone={hostedRoomTones[state]}>
                        {t(`hostedRooms.${state}`)}
                      </Tag>
                    </div>
                    <KeyValueList
                      entries={[
                        { id: 'kind', term: t('rooms.kind'), value: t(`rooms.kind.${room.kind}`) },
                        {
                          id: 'room',
                          term: t('hostedRooms.roomId'),
                          value: (
                            <span className={adminClass('cwim-kv-copy')}>
                              <bdi>{room.room_id}</bdi>
                              <CopyButton
                                iconOnly
                                size="sm"
                                variant="ghost"
                                value={room.room_id}
                                label={t('hostedRooms.copyId')}
                                copiedLabel={t('copy.copied')}
                                failedLabel={t('copy.failed')}
                                onCopied={() => notify({ message: t('copy.copied') })}
                              />
                            </span>
                          ),
                        },
                        {
                          id: 'owner',
                          term: t('rooms.owner'),
                          value: (
                            <span className={adminClass('cwim-kv-copy')}>
                              <bdi>{room.owner_member_id}</bdi>
                              <CopyButton
                                iconOnly
                                size="sm"
                                variant="ghost"
                                value={room.owner_member_id}
                                label={t('hostedRooms.copyOwner')}
                                copiedLabel={t('copy.copied')}
                                failedLabel={t('copy.failed')}
                                onCopied={() => notify({ message: t('copy.copied') })}
                              />
                            </span>
                          ),
                        },
                        { id: 'members', term: t('hostedRooms.members'), value: room.member_count },
                        ...(deadline && room.eviction_at !== undefined
                          ? [
                              {
                                id: 'deadline',
                                term: t('hostedRooms.deadline'),
                                value: <time dateTime={deadline}>{format(room.eviction_at)}</time>,
                              },
                            ]
                          : []),
                      ]}
                    />
                    {state === 'active' && (
                      <div className={css.row}>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={list.loading || list.failed || busy || needsRefresh}
                          onClick={() => requestRetire(room)}
                        >
                          {t(rowPending ? 'rooms.working' : 'hostedRooms.retire')}
                        </Button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </SectionCard>
  )
}
