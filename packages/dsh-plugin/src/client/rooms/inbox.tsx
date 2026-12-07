import { useState } from 'react'
import {
  eventTicket,
  isMigrationConflict,
  retirementDeadline,
  spaceAccessChange,
  type ActiveInvite,
  type InboxEntry as InboxEntryModel,
} from '../inboxProjection.js'
import type { AcknowledgeInbox } from '../useRoomNoticeExposure.js'
import { useRetirementCountdown } from './eviction.js'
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

function SpaceAccessSummary({
  change,
  t,
}: {
  change: NonNullable<ReturnType<typeof spaceAccessChange>>
  t: RoomTranslate
}) {
  const { addedTags, removedTags, addedTagsMore, removedTagsMore, addedRooms, removedRooms } =
    change
  return (
    <div className="cwr-stack">
      <p>{t('rooms.inbox.spaceAccess')}</p>
      {(addedTags.length > 0 || addedTagsMore > 0) && (
        <p>
          {t('rooms.inbox.spaceTagsAdded')} <bdi>{addedTags.join(' · ')}</bdi>
          {addedTagsMore > 0 && <> {t('rooms.inbox.spaceTagsMore', { count: addedTagsMore })}</>}
        </p>
      )}
      {(removedTags.length > 0 || removedTagsMore > 0) && (
        <p>
          {t('rooms.inbox.spaceTagsRemoved')} <bdi>{removedTags.join(' · ')}</bdi>
          {removedTagsMore > 0 && (
            <> {t('rooms.inbox.spaceTagsMore', { count: removedTagsMore })}</>
          )}
        </p>
      )}
      {!!addedRooms && <p>{t('rooms.inbox.spaceRoomsAdded', { count: addedRooms })}</p>}
      {!!removedRooms && <p>{t('rooms.inbox.spaceRoomsRemoved', { count: removedRooms })}</p>}
    </div>
  )
}

export function SpaceAccessBanner({
  entry,
  acknowledge,
  t,
}: {
  entry: InboxEntryModel
  acknowledge: AcknowledgeInbox
  t: RoomTranslate
}) {
  const op = useOperation(t)
  const change = spaceAccessChange(entry.event)
  if (!change) return null
  return (
    <aside className="cwr-card cwr-stack" aria-label={t('rooms.inbox.spaceAccess')}>
      <SpaceAccessSummary change={change} t={t} />
      <div className="cwr-row">
        <button
          type="button"
          className="cwim-button"
          aria-disabled={op.pending}
          onClick={(event) => {
            if (op.pending) return
            const button = event.currentTarget
            const frame = button.closest<HTMLElement>('[data-cwim-room-focus]')
            void op.run(async (signal) => {
              const outcome = await acknowledge(entry.unreadIds, signal)
              if (
                succeeded(outcome) &&
                (document.activeElement === button || document.activeElement === document.body)
              ) {
                frame?.focus({ preventScroll: true })
              }
              return outcome
            })
          }}
        >
          {t('rooms.inbox.read')}
        </button>
      </div>
      <Feedback text={op.feedback} />
    </aside>
  )
}

export type { InboxRow } from './types.js'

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

export function Inbox({
  entries,
  activeInvites,
  acknowledge,
  t,
  call,
  format,
  reload,
  open,
  canMigrate,
  setAlias,
}: {
  entries: InboxEntryModel[]
  activeInvites: ActiveInvite[]
  acknowledge: AcknowledgeInbox
  t: RoomTranslate
  call: RoomCall
  format: FormatDate
  reload: () => void
  open: (key: string, migration?: boolean) => void
  canMigrate: (room: RoomView) => boolean
  setAlias: (key: string, alias: string) => void
}) {
  return (
    <RoomSection title={t('rooms.inbox')}>
      {activeInvites.length === 0 && entries.length === 0 && (
        <p className="cwim-muted">{t('rooms.inbox.empty')}</p>
      )}
      <ul className="cwr-list">
        {entries
          .filter((entry) => entry.activeRetirement)
          .map((entry) => (
            <InboxEntry
              key={entry.event.id}
              {...{ entry, acknowledge, t, format, open, canMigrate }}
            />
          ))}
        {activeInvites.map(({ invite, room, unreadIds }) => (
          <InviteCard
            key={JSON.stringify([
              invite.ticket.host.node_id,
              invite.ticket.room_id,
              invite.ticket.invite_id,
            ])}
            {...{ invite, unreadIds, acknowledge, t, call, format, reload, setAlias }}
            open={room ? () => open(keyOf(room)) : undefined}
          />
        ))}
        {entries
          .filter((entry) => !entry.activeRetirement)
          .map((entry) => (
            <InboxEntry
              key={entry.event.id}
              {...{ entry, acknowledge, t, format, open, canMigrate }}
            />
          ))}
      </ul>
    </RoomSection>
  )
}

function InviteCard({
  invite,
  unreadIds,
  acknowledge,
  t,
  call,
  format,
  reload,
  setAlias,
  open,
}: {
  invite: RoomInvite
  unreadIds: string[]
  acknowledge: AcknowledgeInbox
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
        if (succeeded(result)) {
          if (decision === 'accept' && alias.trim())
            setAlias(`${ticket.host.node_id}/${ticket.room_id}`, alias.trim())
          await acknowledge(unreadIds, signal)
        }
        if (!signal.aborted) reload()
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
  entry: { event, room, inviteStatus, unreadIds, activeRetirement },
  acknowledge,
  t,
  format,
  open,
  canMigrate,
}: {
  entry: InboxEntryModel
  acknowledge: AcknowledgeInbox
  t: RoomTranslate
  format: FormatDate
  open: (key: string, migration?: boolean) => void
  canMigrate: (room: RoomView) => boolean
}) {
  const op = useOperation(t)
  const details = event.details ?? {}
  const ticket = eventTicket(event)
  const deadline = retirementDeadline(event)
  const countdown = useRetirementCountdown(activeRetirement ? deadline : undefined)
  const conflict = isMigrationConflict(event)
  const accessChange = spaceAccessChange(event)
  const canOpenMigration =
    room?.role === 'owner' &&
    !room.archived &&
    (room.eviction_at === undefined || room.eviction_at > Date.now()) &&
    canMigrate(room)
  const latestRejection = room?.migration_rejection
  const currentConflict =
    conflict &&
    latestRejection?.new_host_node_id === details.new_host_node_id &&
    latestRejection?.new_room_id === details.new_room_id
  const startMigration = Boolean(canOpenMigration && (countdown || currentConflict))
  return (
    <li className={activeRetirement ? 'cwr-card cwr-stack cwr-eviction' : 'cwr-card cwr-stack'}>
      <div className="cwr-row">
        <strong>
          <bdi>
            {room?.name ??
              (typeof ticket?.room_name === 'string' ? ticket.room_name : undefined) ??
              (typeof details.room_name === 'string' ? details.room_name : undefined) ??
              (typeof details.room === 'string' ? details.room : t('rooms.inbox.event'))}
          </bdi>
        </strong>
        <time>{format(event.timestamp)}</time>
      </div>
      {deadline ? (
        <p>
          {t(activeRetirement ? 'rooms.eviction.ends' : 'rooms.eviction.record', {
            date: format(deadline),
          })}
        </p>
      ) : inviteStatus ? (
        <p>{t(`rooms.invite.${inviteStatus}`)}</p>
      ) : accessChange ? (
        <SpaceAccessSummary change={accessChange} t={t} />
      ) : event.type === 'room.migrated' ? (
        <p>{t('rooms.inbox.migrated')}</p>
      ) : event.type === 'room.removed' ? (
        <p>{t('rooms.inbox.removed')}</p>
      ) : conflict ? (
        <p>
          {t('rooms.inbox.migrationConflict')} <bdi>{String(details.new_host_node_id)}</bdi>
        </p>
      ) : details.status === 'pending' ? (
        <p>{t('rooms.pending')}</p>
      ) : details.error_code || details.status === 'rejected' || details.status === 'failed' ? (
        <p>{t('rooms.err.failed')}</p>
      ) : null}
      {countdown && <p className="cwim-muted">{t('rooms.eviction.remaining', countdown)}</p>}
      {typeof details.inviter_note === 'string' && details.inviter_note && (
        <p className="cwr-text" dir="auto">
          {details.inviter_note}
        </p>
      )}
      <div className="cwr-row">
        {room && (
          <button
            type="button"
            className="cwim-button"
            disabled={op.pending}
            onClick={() => open(keyOf(room), startMigration)}
          >
            {t(
              startMigration
                ? currentConflict
                  ? 'rooms.inbox.startNewMigration'
                  : 'rooms.settings.migrate'
                : activeRetirement
                  ? 'rooms.eviction.open'
                  : 'rooms.inbox.open',
            )}
          </button>
        )}
        {accessChange ? (
          <button
            type="button"
            className="cwim-button"
            aria-disabled={op.pending || !unreadIds.length}
            onClick={() => {
              if (!op.pending && unreadIds.length)
                void op.run((signal) => acknowledge(unreadIds, signal))
            }}
          >
            {t(unreadIds.length ? 'rooms.inbox.read' : 'rooms.inbox.wasRead')}
          </button>
        ) : unreadIds.length > 0 ? (
          <button
            type="button"
            className="cwim-button"
            disabled={op.pending}
            onClick={() => void op.run((signal) => acknowledge(unreadIds, signal))}
          >
            {t('rooms.inbox.read')}
          </button>
        ) : (
          <span className="cwim-muted">{t('rooms.inbox.wasRead')}</span>
        )}
      </div>
      <Feedback text={op.feedback} />
    </li>
  )
}
