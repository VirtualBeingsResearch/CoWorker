import { ConfirmAction, Feedback, KeyValueList } from '../patterns/index.js'
import { Button, Tag, type TagTone } from '../primitives/index.js'
import { useEffect, useRef, useState } from 'react'
import css from './hostedRooms.module.css'
import type { FormatDate, HostedRoom, RoomCall, Translate } from './model.js'
import { hostedRoomState, useOwnedSignal } from './model.js'
import { KINDS } from './model.js'

const hostedRoomTones = {
  active: 'success',
  retiring: 'warning',
  migrated: 'info',
  archived: 'muted',
} satisfies Record<ReturnType<typeof hostedRoomState>, TagTone>

function isoDeadline(deadline: number | undefined): string | undefined {
  if (deadline === undefined) return
  const date = new Date(deadline)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function isHostedRoom(value: unknown): value is HostedRoom {
  if (!value || typeof value !== 'object') return false
  const room = value as Partial<HostedRoom>
  const migration = room.migration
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
      (typeof room.eviction_at === 'number' && isoDeadline(room.eviction_at) !== undefined)) &&
    (migration === undefined ||
      (migration !== null &&
        typeof migration.new_host_node_id === 'string' &&
        typeof migration.new_room_id === 'string'))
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
  const statusRef = useRef<HTMLParagraphElement>(null)
  const owner = useOwnedSignal()
  const running = useRef(false)
  const [list, setList] = useState<ListState>({ loading: true, failed: false })
  const [revision, setRevision] = useState(0)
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

  useEffect(() => {
    if (retirement && retirement.status !== 'pending') statusRef.current?.focus()
  }, [retirement])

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
    } catch {
      if (!signal.aborted) setRetirement({ roomId, status: 'failed' })
    } finally {
      running.current = false
    }
  }

  const busy = retirement?.status === 'pending'
  const needsRefresh = retirement?.status === 'failed'
  const feedback =
    retirement?.status === 'scheduled'
      ? t('hostedRooms.retirementScheduled', { date: format(retirement.deadline) })
      : retirement?.status === 'failed'
        ? t('hostedRooms.retirementFailed')
        : undefined

  return (
    <section className={css.section} aria-label={t('hostedRooms.title')}>
      <div className={css.row}>
        <Button
          disabled={list.loading || busy}
          onClick={() => {
            setRetirement(undefined)
            setRevision((current) => current + 1)
          }}
        >
          {t(list.loading ? 'refreshing' : 'rooms.refresh')}
        </Button>
      </div>
      {list.loading && !list.rooms && <Feedback text={t('refreshing')} />}
      {(list.failed || (!list.loading && list.rooms?.length === 0)) && (
        <Feedback text={t(list.failed ? 'hostedRooms.loadFailed' : 'hostedRooms.empty')} />
      )}
      <p className={css.feedback} role="status" ref={statusRef} tabIndex={-1}>
        {feedback}
      </p>
      {Boolean(list.rooms?.length) && (
        <ul className={css.list} aria-busy={list.loading}>
          {list.rooms?.map((room) => {
            const state = hostedRoomState(room)
            const deadline = isoDeadline(room.eviction_at)
            const rowPending = busy && retirement.roomId === room.room_id
            return (
              <li key={room.room_id} className={`${css.card} ${css.stack}`}>
                <div className={`${css.row} ${css.header}`}>
                  <strong>
                    <bdi>{room.name}</bdi>
                  </strong>
                  <Tag tone={hostedRoomTones[state]}>{t(`hostedRooms.${state}`)}</Tag>
                </div>
                <KeyValueList
                  entries={[
                    { id: 'kind', term: t('rooms.kind'), value: t(`rooms.kind.${room.kind}`) },
                    { id: 'room', term: t('hostedRooms.roomId'), value: <bdi>{room.room_id}</bdi> },
                    {
                      id: 'owner',
                      term: t('rooms.owner'),
                      value: <bdi>{room.owner_member_id}</bdi>,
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
                    ...(room.migration
                      ? [
                          {
                            id: 'destination',
                            term: t('hostedRooms.destination'),
                            value: (
                              <>
                                <bdi>{room.migration.new_room_id}</bdi> ·{' '}
                                <bdi>{room.migration.new_host_node_id}</bdi>
                              </>
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
                {state === 'active' && (
                  <div className={css.row}>
                    <ConfirmAction
                      label={t(rowPending ? 'rooms.working' : 'hostedRooms.retire')}
                      question={t('hostedRooms.retirementConfirm')}
                      cancelLabel={t('rooms.cancel')}
                      confirmLabel={t('rooms.confirm')}
                      action={() => void retire(room.room_id)}
                      disabled={list.loading || list.failed || busy || needsRefresh}
                    />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
