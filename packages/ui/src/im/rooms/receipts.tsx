import { roomClass } from './classes.js'
import { Button } from '../../primitives/index.js'
import { useId, useState, type ReactNode } from 'react'
import { Tags } from './space.js'
import {
  targetOf,
  succeeded,
  type RoomCall,
  type RoomMessage,
  type RoomOutcome,
  type RoomTranslate,
  type RoomView,
} from './types.js'
import { Feedback, useOperation } from './ui.js'

type ReceiptGroup = { count: number; ids?: string[] }

function group(ids: unknown, count: unknown): ReceiptGroup | undefined {
  if (Array.isArray(ids) && ids.every((id): id is string => typeof id === 'string'))
    return { ids, count: ids.length }
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return { count }
  return undefined
}

export function ReadReceipts({
  room,
  message,
  t,
  call,
  icon,
}: {
  room: RoomView
  message: RoomMessage
  t: RoomTranslate
  call: RoomCall
  icon?: ReactNode
}) {
  const details = useId()
  const [open, setOpen] = useState(false)
  const [receipts, setReceipts] = useState<{ read: ReceiptGroup; unread: ReceiptGroup }>()
  const op = useOperation(t)
  const eligible = room.members_visible
    ? room.members.filter(
        (member) =>
          (member.actor !== message.speaker_actor || member.node_id !== message.speaker_node_id) &&
          member.history_visible_from_seq <= message.seq,
      )
    : undefined
  const summary = eligible
    ? {
        read: eligible.filter((member) => member.last_read_seq >= message.seq).length,
        total: eligible.length,
      }
    : receipts && { read: receipts.read.count, total: receipts.read.count + receipts.unread.count }
  function toggle() {
    if (open) {
      setOpen(false)
      return
    }
    setReceipts(undefined)
    setOpen(true)
    void op.run(async (signal) => {
      const result = await call<RoomOutcome>(
        'roomAction',
        {
          ...targetOf(room),
          action: 'read_receipts',
          params: { message_id: message.message_id },
        },
        signal,
      )
      if (signal.aborted || !succeeded(result)) return result
      const payload = result.result ?? result
      const read = group(payload.read, payload.read_count)
      const unread = group(payload.unread, payload.unread_count)
      if (!read || !unread) return { status: 'rejected' }
      setReceipts({ read, unread })
      return result
    })
  }
  return (
    <div className={roomClass('cwr-receipts')}>
      <Button
        type="button"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? details : undefined}
        aria-label={t('rooms.chat.receipts')}
        onClick={toggle}
        disabled={op.pending}
      >
        {icon}
        {summary ? t('rooms.chat.readSummary', summary) : t('rooms.chat.receipts')}
      </Button>
      {open && (
        <div id={details} className={roomClass('cwr-card cwr-grid')}>
          {op.pending && <span role="status">{t('rooms.working')}</span>}
          {receipts ? (
            (['read', 'unread'] as const).map((state) => (
              <div key={state} className={roomClass('cwr-stack')}>
                <strong>{t(`rooms.chat.${state}`, { count: receipts[state].count })}</strong>
                {room.members_visible && !!receipts[state].ids?.length && (
                  <ul className={roomClass('cwr-list')}>
                    {receipts[state].ids?.map((id) => {
                      const member = room.members.find((entry) => entry.member_id === id)
                      if (!member) return null
                      const displayName = room.messages.findLast(
                        (entry) =>
                          entry.speaker_actor === member.actor &&
                          entry.speaker_node_id === member.node_id &&
                          !entry.recalled_at,
                      )?.speaker_name
                      return (
                        <li key={id} className={roomClass('cwr-stack')}>
                          {displayName && (
                            <strong>
                              <bdi>{displayName}</bdi>
                            </strong>
                          )}
                          <bdi>{id}</bdi>
                          {!!member.tag_ids.length && (
                            <Tags tags={room.tags} ids={member.tag_ids} t={t} />
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            ))
          ) : (
            <Feedback text={op.feedback} />
          )}
        </div>
      )}
    </div>
  )
}
