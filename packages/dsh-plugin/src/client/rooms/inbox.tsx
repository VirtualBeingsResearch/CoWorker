import { useState } from 'react'
import { Feedback, Label, RoomSection, useOperation } from './ui.js'
import {
  keyOf,
  succeeded,
  type FormatDate,
  type RoomCall,
  type RoomInvite,
  type RoomOutcome,
  type RoomPeer,
  type RoomTranslate,
  type RoomView,
} from './types.js'

export interface InboxRow {
  id: string
  type: string
  room_id?: string
  host_node_id?: string
  timestamp: number | string
  details?: Record<string, unknown>
}

export function Invitation({
  room,
  peers,
  t,
  call,
  reload,
}: {
  room: RoomView
  peers: readonly RoomPeer[]
  t: RoomTranslate
  call: RoomCall
  reload: () => void
}) {
  const [recipients, setRecipients] = useState<string[]>([])
  const [mode, setMode] = useState<'opt_in' | 'direct'>('opt_in')
  const [history, setHistory] = useState<'all' | 'recent_20' | 'since_joined'>('all')
  const [note, setNote] = useState('')
  const op = useOperation(t)
  const candidates = peers.flatMap((peer) =>
    peer.actors
      .filter(
        (actor) =>
          !room.members.some((member) => member.node_id === peer.nodeId && member.actor === actor),
      )
      .map((actor) => ({
        id: `${actor}@${peer.nodeId}`,
        node: peer.nodeId,
        actor,
        label: peer.name,
      })),
  )
  return (
    <form
      className="cwr-stack"
      onSubmit={(event) => {
        event.preventDefault()
        if (!recipients.length) return
        void op.run(async (signal) => {
          const selected = candidates.filter((item) => recipients.includes(item.id))
          const results = await Promise.all(
            selected.map(async ({ node, actor }) => {
              try {
                return await call<RoomOutcome>(
                  'issueRoomInvite',
                  {
                    input: {
                      room_id: room.room_id,
                      host_node_id: room.host_node_id,
                      target_node_id: node,
                      target_actor: actor,
                      mode: room.invite_policy === 'opt_in' ? 'opt_in' : mode,
                      history_mode: history,
                      inviter_note: note.trim(),
                    },
                  },
                  signal,
                )
              } catch {
                return { status: 'rejected' }
              }
            }),
          )
          if (!signal.aborted) {
            setRecipients(
              selected.filter((_, index) => !succeeded(results[index])).map((item) => item.id),
            )
            reload()
          }
          return (
            results.find((result) => !succeeded(result)) ??
            results.find((result) => result.status === 'pending') ?? { status: 'accepted' }
          )
        })
      }}
    >
      {candidates.length ? (
        <Label title={t('rooms.invite.recipients')}>
          <select
            multiple
            size={Math.min(6, candidates.length)}
            value={recipients}
            disabled={op.pending}
            onChange={(event) =>
              setRecipients(
                Array.from(event.currentTarget.selectedOptions, (option) => option.value),
              )
            }
          >
            {candidates.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label ? `${item.label} · ${item.id}` : item.id}
              </option>
            ))}
          </select>
        </Label>
      ) : (
        <p className="cwim-muted">{t('rooms.invite.noPeers')}</p>
      )}
      <Label title={t('rooms.invite.mode')}>
        <select
          value={room.invite_policy === 'opt_in' ? 'opt_in' : mode}
          onChange={(event) =>
            setMode(event.currentTarget.value === 'direct' ? 'direct' : 'opt_in')
          }
          disabled={op.pending || room.invite_policy === 'opt_in'}
        >
          <option value="opt_in">{t('rooms.invite.optIn')}</option>
          <option value="direct">{t('rooms.invite.direct')}</option>
        </select>
      </Label>
      <Label title={t('rooms.invite.history')}>
        <select
          value={history}
          onChange={(event) => setHistory(event.currentTarget.value as typeof history)}
          disabled={op.pending}
        >
          <option value="all">{t('rooms.invite.historyAll')}</option>
          <option value="recent_20">{t('rooms.invite.history20')}</option>
          <option value="since_joined">{t('rooms.invite.historyNew')}</option>
        </select>
      </Label>
      <Label title={t('rooms.invite.note')}>
        <textarea
          rows={3}
          maxLength={1000}
          value={note}
          readOnly={op.pending}
          onChange={(event) => setNote(event.currentTarget.value)}
        />
      </Label>
      <button
        type="submit"
        className="cwim-button cwim-primary"
        disabled={op.pending || !recipients.length}
      >
        {t(op.pending ? 'rooms.working' : 'rooms.invite.send')}
      </button>
      <Feedback text={op.feedback} />
    </form>
  )
}

function eventTicket(event: InboxRow): Partial<RoomInvite['ticket']> | undefined {
  const details = event.details
  const result = details?.result as Record<string, unknown> | undefined
  const ticket = details?.ticket ?? result?.ticket
  return ticket && typeof ticket === 'object'
    ? (ticket as Partial<RoomInvite['ticket']>)
    : undefined
}

export function groupInbox(invites: RoomInvite[], events: InboxRow[]) {
  const activeTickets = new Set(invites.map((invite) => invite.ticket.invite_id))
  const entries = new Map<string, { event: InboxRow; ids: string[] }>()
  for (const event of events) {
    const details = event.details
    const ticket = eventTicket(event)
    const ticketId =
      ticket?.invite_id ?? (typeof details?.invite_id === 'string' ? details.invite_id : undefined)
    if (ticketId && activeTickets.has(ticketId)) continue
    const key = ticketId ? `invite:${ticketId}` : `event:${event.id}`
    const entry = entries.get(key)
    if (!entry) {
      entries.set(key, { event, ids: [event.id] })
      continue
    }
    entry.ids.push(event.id)
    if (event.type === 'room.invite.result' && entry.event.type !== event.type) entry.event = event
  }
  return [...entries.values()]
}

export function Inbox({
  events,
  invites,
  rooms,
  t,
  call,
  format,
  reload,
  open,
  setAlias,
}: {
  events: InboxRow[]
  invites: RoomInvite[]
  rooms: RoomView[]
  t: RoomTranslate
  call: RoomCall
  format: FormatDate
  reload: () => void
  open: (key: string) => void
  setAlias: (key: string, alias: string) => void
}) {
  const visible = groupInbox(invites, events)
  return (
    <RoomSection title={t('rooms.inbox')}>
      {invites.length === 0 && visible.length === 0 && (
        <p className="cwim-muted">{t('rooms.inbox.empty')}</p>
      )}
      <ul className="cwr-list">
        {invites.map((invite) => (
          <InviteCard
            key={invite.ticket.invite_id}
            invite={invite}
            t={t}
            call={call}
            format={format}
            reload={reload}
            setAlias={setAlias}
            open={
              rooms.some(
                (room) => keyOf(room) === `${invite.ticket.host.node_id}/${invite.ticket.room_id}`,
              )
                ? () => open(`${invite.ticket.host.node_id}/${invite.ticket.room_id}`)
                : undefined
            }
          />
        ))}
        {visible.map(({ event, ids }) => (
          <InboxEntry
            key={event.id}
            event={event}
            ids={ids}
            rooms={rooms}
            t={t}
            call={call}
            format={format}
            reload={reload}
            open={open}
          />
        ))}
      </ul>
    </RoomSection>
  )
}

function InviteCard({
  invite,
  t,
  call,
  format,
  reload,
  setAlias,
  open,
}: {
  invite: RoomInvite
  t: RoomTranslate
  call: RoomCall
  format: FormatDate
  reload: () => void
  setAlias: (key: string, alias: string) => void
  open?: () => void
}) {
  const op = useOperation(t)
  const [alias, setNickname] = useState('')
  const { ticket } = invite
  function respond(decision: 'accept' | 'decline') {
    void op.run(async (signal) => {
      const result = await call<RoomOutcome>(
        'respondRoomInvite',
        { inviteId: ticket.invite_id, decision },
        signal,
      )
      if (!signal.aborted) {
        if (decision === 'accept' && alias.trim() && succeeded(result))
          setAlias(`${ticket.host.node_id}/${ticket.room_id}`, alias.trim())
        reload()
      }
      return result
    })
  }
  return (
    <li className="cwr-card cwr-stack">
      <div className="cwr-row">
        <strong>
          <bdi>{ticket.room_name}</bdi>
        </strong>
        <span>
          {t(`rooms.kind.${ticket.room_kind}`)} · {t(`rooms.invite.${invite.status}`)}
        </span>
      </div>
      <p>
        {t('rooms.invite.from', {
          member: ticket.inviter_actor
            ? `${ticket.inviter_actor}@${ticket.inviter_node_id}`
            : ticket.inviter_node_id,
        })}
      </p>
      {invite.inviter_note && (
        <p className="cwr-text" dir="auto">
          {invite.inviter_note}
        </p>
      )}
      <dl className="cwr-details">
        <dt>{t('rooms.host')}</dt>
        <dd>
          <bdi>{ticket.host.node_id}</bdi>
        </dd>
      </dl>
      <p className="cwim-muted">{t('rooms.invite.expires', { date: format(ticket.expires_at) })}</p>
      {open ? (
        <button type="button" className="cwim-button cwim-primary" onClick={open}>
          {t('rooms.inbox.open')}
        </button>
      ) : (
        invite.status === 'pending' && (
          <>
            <Label title={t('rooms.alias')}>
              <input
                value={alias}
                maxLength={160}
                readOnly={op.pending}
                onChange={(event) => setNickname(event.currentTarget.value)}
              />
            </Label>
            <div className="cwr-row">
              <button
                type="button"
                className="cwim-button cwim-primary"
                disabled={op.pending}
                onClick={() => respond('accept')}
              >
                {t('rooms.invite.accept')}
              </button>
              <button
                type="button"
                className="cwim-button"
                disabled={op.pending}
                onClick={() => respond('decline')}
              >
                {t('rooms.invite.decline')}
              </button>
            </div>
          </>
        )
      )}
      <Feedback text={op.feedback} />
    </li>
  )
}

function InboxEntry({
  event,
  ids,
  rooms,
  t,
  call,
  format,
  reload,
  open,
}: {
  event: InboxRow
  ids: string[]
  rooms: RoomView[]
  t: RoomTranslate
  call: RoomCall
  format: FormatDate
  reload: () => void
  open: (key: string) => void
}) {
  const op = useOperation(t)
  const details = event.details ?? {}
  const ticket = eventTicket(event)
  const host = event.host_node_id ?? ticket?.host?.node_id ?? details.host_node_id
  const matches = rooms.filter(
    (candidate) =>
      candidate.room_id === event.room_id &&
      (host === undefined || host === candidate.host_node_id),
  )
  const room = matches.length === 1 ? matches[0] : undefined
  const status = details.status as RoomInvite['status'] | undefined
  const inviteEvent =
    event.type === 'room.invite.result' || Boolean(ticket) || typeof details.invite_id === 'string'
  function markRead(destination?: RoomView) {
    void op.run(async (signal) => {
      const results = await Promise.allSettled(
        ids.map((id) => call('readRoomInbox', { id }, signal)),
      )
      if (signal.aborted) return { status: 'rejected' }
      reload()
      if (destination) open(keyOf(destination))
      return {
        status: results.every((result) => result.status === 'fulfilled') ? 'accepted' : 'rejected',
      }
    })
  }
  return (
    <li className="cwr-card cwr-stack">
      <div className="cwr-row">
        <strong>
          <bdi>
            {room?.name ??
              ticket?.room_name ??
              (typeof details.room_name === 'string' ? details.room_name : t('rooms.inbox.event'))}
          </bdi>
        </strong>
        <time>{format(event.timestamp)}</time>
      </div>
      {inviteEvent &&
      status &&
      ['pending', 'pending_join', 'joined', 'declined', 'expired', 'revoked', 'rejected'].includes(
        status,
      ) ? (
        <p>{t(`rooms.invite.${status}`)}</p>
      ) : details.status === 'pending' ? (
        <p>{t('rooms.pending')}</p>
      ) : details.status === 'rejected' ? (
        <p>{t('rooms.err.failed')}</p>
      ) : null}
      <div className="cwr-row">
        {room && (
          <button
            type="button"
            className="cwim-button"
            disabled={op.pending}
            onClick={() => markRead(room)}
          >
            {t('rooms.inbox.open')}
          </button>
        )}
        <button
          type="button"
          className="cwim-button"
          disabled={op.pending}
          onClick={() => markRead()}
        >
          {t('rooms.inbox.read')}
        </button>
      </div>
      <Feedback text={op.feedback} />
    </li>
  )
}
