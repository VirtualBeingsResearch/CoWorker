import { useState } from 'react'
import { roomClass } from './classes.js'
import { NoticeBanner } from '../../patterns/index.js'
import { Button, Checkbox, Input, Select, Textarea } from '../../primitives/index.js'
import {
  Alert,
  Bubble,
  Check,
  ChevronDown,
  ChevronUp,
  Close,
  Clock,
  Eye,
  Inbox as InboxIcon,
  Members,
  Shield,
  Speaker,
} from '../../icons/index.js'
import {
  retirementDeadline,
  spaceAccessChange,
  type ActiveInvite,
  type InboxEntry as InboxEntryModel,
} from './inboxProjection.js'
import {
  buildSystemInbox,
  hostKeyFingerprint,
  INBOX_FILTERS,
  inviteCountdown,
  isTicketActive,
  relativeTime,
  shortNodeId,
  useInboxClock,
  type InboxFilter,
  type InboxTicketView,
  type SystemInboxItem,
} from './inboxModel.js'
import type { AcknowledgeInbox } from './types.js'
import { useRetirementCountdown } from './eviction.js'
import { ChoiceChecklist, Confirm, Feedback, Label, useOperation } from './ui.js'
import {
  keyOf,
  succeeded,
  type FormatDate,
  type PairRequestItem,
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
    <div className={roomClass('cwr-stack')}>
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
    <NoticeBanner
      as="aside"
      tone="info"
      aria-label={t('rooms.inbox.spaceAccess')}
      actions={
        <Button
          type="button"
          size="sm"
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
        </Button>
      }
    >
      <SpaceAccessSummary change={change} t={t} />
      <Feedback text={op.feedback} />
    </NoticeBanner>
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
  // Disabled peers stay paired, but they cannot accept new invitations.
  const candidates = peers
    .filter((peer) => !('enabled' in peer && peer.enabled === false))
    .flatMap((peer) =>
      peer.actors
        .filter(
          (actor) =>
            !room.members.some(
              (member) => member.node_id === peer.nodeId && member.actor === actor,
            ),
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
      className={roomClass('cwr-stack')}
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
        <ChoiceChecklist
          label={t('rooms.invite.recipients')}
          selected={recipients}
          onChange={setRecipients}
          disabled={op.pending}
          options={candidates.map((item) => ({
            value: item.id,
            label: item.label ? [item.label, item.id].join(' · ') : item.id,
          }))}
        />
      ) : (
        <p className={roomClass('cwim-muted')}>{t('rooms.invite.noPeers')}</p>
      )}
      <Label title={t('rooms.invite.mode')}>
        <Select
          value={room.invite_policy === 'opt_in' ? 'opt_in' : mode}
          onChange={(nextValue) => setMode(nextValue === 'direct' ? 'direct' : 'opt_in')}
          disabled={op.pending || room.invite_policy === 'opt_in'}
          options={[
            { value: 'opt_in', label: t('rooms.invite.optIn') },
            { value: 'direct', label: t('rooms.invite.direct') },
          ]}
        />
      </Label>
      <Label title={t('rooms.invite.history')}>
        <Select
          value={history}
          onChange={(nextValue) => setHistory(nextValue as typeof history)}
          disabled={op.pending}
          options={[
            { value: 'all', label: t('rooms.invite.historyAll') },
            { value: 'recent_20', label: t('rooms.invite.history20') },
            { value: 'since_joined', label: t('rooms.invite.historyNew') },
          ]}
        />
      </Label>
      <Label title={t('rooms.invite.note')}>
        <Textarea
          rows={3}
          maxLength={1000}
          value={note}
          readOnly={op.pending}
          onChange={(event) => setNote(event.currentTarget.value)}
        />
      </Label>
      <Button type="submit" variant="primary" disabled={op.pending || !recipients.length}>
        {t(op.pending ? 'rooms.working' : 'rooms.invite.send')}
      </Button>
      <Feedback text={op.feedback} />
    </form>
  )
}

type Respond = (
  input: {
    invite: RoomInvite
    decision: 'accept' | 'decline'
    alias: string
    unreadIds: readonly string[]
  },
  signal: AbortSignal,
) => Promise<RoomOutcome>

interface CardContext {
  t: RoomTranslate
  format: FormatDate
  locale: string
  now: number
  localNodeId: string
  selected?: string
  onSelect: (view?: InboxTicketView) => void
  open: (key: string) => void
  migrate: (key: string) => void
  setAlias: (key: string, alias: string) => void
  respond: Respond
  respondPairRequest: (
    requestId: string,
    decision: 'accept' | 'decline',
    options: { reEnable?: boolean; keepLoopbackEndpoint?: boolean },
    signal: AbortSignal,
  ) => Promise<RoomOutcome>
  markRead: (ids: readonly string[], signal: AbortSignal) => Promise<RoomOutcome>
  remove: (ids: readonly string[], signal: AbortSignal) => Promise<RoomOutcome>
  aliasOf: (room: { host_node_id: string; room_id: string }) => string
  batch: boolean
  checked: ReadonlySet<string>
  toggleCheck: (key: string, checked: boolean) => void
}

const TINTS = 6

function InboxAvatar({ name, nodeId }: { name: string; nodeId: string }) {
  let hash = 0
  for (const character of nodeId) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % TINTS
  return (
    <span className={roomClass('cwi-inbox-avatar')} data-tint={hash} aria-hidden="true">
      {(name.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
}

function historyLabel(t: RoomTranslate, mode: InboxTicketView['ticket']['history_mode']) {
  if (mode === 'recent_20') return t('rooms.inbox.historyRecent')
  if (mode === 'since_joined') return t('rooms.inbox.historySince')
  return t('rooms.inbox.historyAll')
}

function countdownText(
  t: RoomTranslate,
  countdown: ReturnType<typeof inviteCountdown>,
): string | undefined {
  if (!countdown) return undefined
  return remainingLabel(t, countdown)
}

function remainingLabel(
  t: RoomTranslate,
  { days, hours, minutes }: { days: number; hours: number; minutes: number },
) {
  if (days > 0)
    return hours > 0
      ? t('rooms.inbox.remainingDays', { days, hours })
      : t('rooms.inbox.remainingDaysOnly', { days })
  if (hours > 0) return t('rooms.inbox.remainingHours', { hours })
  return t('rooms.inbox.remainingMinutes', { minutes: Math.max(1, minutes) })
}

function StatusBadge({
  status,
  t,
}: {
  status: RoomInvite['status'] | undefined
  t: RoomTranslate
}) {
  if (!status) return null
  const tone =
    status === 'joined'
      ? 'success'
      : status === 'expired'
        ? 'warning'
        : status === 'revoked' || status === 'rejected'
          ? 'danger'
          : 'neutral'
  return (
    <span className={roomClass('cwi-inbox-badge')} data-tone={tone}>
      {t(`rooms.invite.${status}`)}
    </span>
  )
}

function TicketButton({ view, context }: { view?: InboxTicketView; context: CardContext }) {
  if (!view) return null
  const active = context.selected === view.key
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-pressed={active}
      onClick={() => context.onSelect(active ? undefined : view)}
    >
      <Eye />
      {context.t('rooms.inbox.viewTicket')}
    </Button>
  )
}

function NoteStrip({ note, t }: { note: string; t: RoomTranslate }) {
  return (
    <p className={roomClass('cwi-inbox-note')} dir="auto">
      <Bubble />
      <span>
        <span className={roomClass('cwi-inbox-note-label')}>{t('rooms.inbox.note')}</span>
        <bdi>{note}</bdi>
      </span>
    </p>
  )
}

function TargetRoom({
  view,
  t,
  localNodeId,
  action,
}: {
  view: InboxTicketView
  t: RoomTranslate
  localNodeId: string
  action?: React.ReactNode
}) {
  const host = shortNodeId(view.ticket.host.node_id)
  return (
    <div className={roomClass('cwi-inbox-target')}>
      <span className={roomClass('cwi-inbox-target-icon')} aria-hidden="true">
        <Speaker />
      </span>
      <div className={roomClass('cwi-inbox-target-text')}>
        <p className={roomClass('cwi-inbox-target-name')}>
          <bdi>{view.ticket.room_name}</bdi>
        </p>
        <p className={roomClass('cwi-inbox-target-meta')}>
          {t(`rooms.kind.${view.ticket.room_kind}`)}
          {view.room && view.room.member_count > 0
            ? ` | ${t('rooms.inbox.members', { count: view.room.member_count })}`
            : ''}
          {` | ${
            view.ticket.host.node_id === localNodeId
              ? t('rooms.inbox.hostDirect', { host })
              : t('rooms.inbox.host', { host })
          }`}
          {` | ${t('rooms.inbox.history', { mode: historyLabel(t, view.ticket.history_mode) })}`}
        </p>
      </div>
      {action}
    </div>
  )
}

function PairRequestCard({ item, context }: { item: SystemInboxItem; context: CardContext }) {
  const { t, now } = context
  const req = item.pairRequest!
  const [reEnable, setReEnable] = useState(false)
  const op = useOperation(t)
  const isPending = req.status === 'pending'
  const countdown = isPending ? inviteCountdown(req.expiresAt, now) : undefined
  const remaining = countdownText(t, countdown)
  const respond = (decision: 'accept' | 'decline') =>
    void op.run((signal) =>
      context.respondPairRequest(
        req.requestId,
        decision,
        { ...(reEnable ? { reEnable: true } : {}) },
        signal,
      ),
    )
  const badgeTone =
    req.status === 'accepted'
      ? 'success'
      : req.status === 'expired'
        ? 'warning'
        : req.status === 'declined'
          ? 'danger'
          : 'neutral'
  return (
    <article
      className={roomClass('cwi-inbox-card')}
      data-kind="pair_request"
      data-pair-request-id={req.requestId}
      data-pair-request-status={req.status}
    >
      <header className={roomClass('cwi-inbox-card-head')}>
        <div className={roomClass('cwi-inbox-who')}>
          <InboxAvatar name={req.requesterName} nodeId={req.requesterNodeId} />
          <div className={roomClass('cwi-inbox-who-text')}>
            <p className={roomClass('cwi-inbox-line')}>
              <bdi className={roomClass('cwi-inbox-name')}>{req.requesterName}</bdi>
              <span className={roomClass('cwi-inbox-id')}>{shortNodeId(req.requesterNodeId)}</span>
              <span className={roomClass('cwi-inbox-verb')}>
                {t('rooms.inbox.pairRequestedYou')}
              </span>
            </p>
            <p className={roomClass('cwi-inbox-subline')}>
              <span>
                {t('rooms.inbox.pairSelfReported')} · ed25519{' '}
                <bdi>{hostKeyFingerprint(req.requesterPublicKey)}</bdi>
                {req.inviteLabel
                  ? ` · ${t('rooms.inbox.pairInviteLabel', { label: req.inviteLabel })}`
                  : ''}
              </span>
            </p>
          </div>
        </div>
        <div className={roomClass('cwi-inbox-card-actions')}>
          {isPending ? (
            remaining && (
              <span
                className={roomClass('cwi-inbox-remaining')}
                data-urgent={countdown?.urgent || undefined}
              >
                <Clock />
                {remaining}
              </span>
            )
          ) : (
            <span className={roomClass('cwi-inbox-badge')} data-tone={badgeTone}>
              {t(`rooms.inbox.pairStatus.${req.status}`)}
            </span>
          )}
        </div>
      </header>
      {req.note && <NoteStrip note={req.note} t={t} />}
      <div className={roomClass('cwi-inbox-target')}>
        <span className={roomClass('cwi-inbox-target-icon')} aria-hidden="true">
          <Shield />
        </span>
        <div className={roomClass('cwi-inbox-target-text')}>
          <p className={roomClass('cwi-inbox-target-name')}>
            <bdi>
              {req.requesterEndpoint ||
                t(
                  req.requesterReachability === 'outbound_only'
                    ? 'rooms.inbox.pairOutboundOnly'
                    : 'rooms.inbox.pairNoEndpoint',
                )}
            </bdi>
          </p>
          <p className={roomClass('cwi-inbox-target-meta')}>
            {t('rooms.inbox.pairActors', { actors: req.requesterActors.join(', ') })}
          </p>
        </div>
      </div>
      {isPending && req.loopbackWarning && (
        <NoticeBanner tone="warning">{t('rooms.inbox.pairLoopbackWarning')}</NoticeBanner>
      )}
      {isPending && req.existingDisabled && (
        <NoticeBanner tone="warning">
          <div className={roomClass('cwr-stack')}>
            <p>{t('rooms.inbox.pairDisabledWarning')}</p>
            <label>
              <Checkbox
                checked={reEnable}
                onChange={(event) => setReEnable(event.currentTarget.checked)}
              />{' '}
              <span>{t('rooms.inbox.pairReEnableLabel')}</span>
            </label>
          </div>
        </NoticeBanner>
      )}
      {isPending && (
        <div className={roomClass('cwi-inbox-foot')}>
          <div className={roomClass('cwi-inbox-foot-actions')}>
            <Button
              variant="ghost"
              size="sm"
              disabled={op.pending}
              onClick={() => respond('decline')}
            >
              <Close />
              {t('rooms.invite.decline')}
            </Button>
            <Button
              variant="primary"
              disabled={op.pending || (Boolean(req.existingDisabled) && !reEnable)}
              onClick={() => respond('accept')}
            >
              <Check />
              {t('rooms.inbox.pairAccept')}
            </Button>
          </div>
        </div>
      )}
      <Feedback text={op.feedback} />
    </article>
  )
}

function InviteCard({ item, context }: { item: SystemInboxItem; context: CardContext }) {
  const { t, now } = context
  const invite = item.invite!
  const view = item.ticket!
  const ticket = invite.ticket
  const [collapsed, setCollapsed] = useState(false)
  const [alias, setAlias] = useState('')
  const op = useOperation(t)
  const countdown = inviteCountdown(ticket.expires_at, now)
  const remaining = countdownText(t, countdown)
  const respond = (decision: 'accept' | 'decline') =>
    void op.run((signal) =>
      context.respond({ invite, decision, alias, unreadIds: item.unreadIds }, signal),
    )
  return (
    <article className={roomClass('cwi-inbox-card')} data-kind="invite">
      <header className={roomClass('cwi-inbox-card-head')}>
        <div className={roomClass('cwi-inbox-who')}>
          <InboxAvatar name={view.name} nodeId={view.nodeId} />
          <div className={roomClass('cwi-inbox-who-text')}>
            <p className={roomClass('cwi-inbox-line')}>
              <bdi className={roomClass('cwi-inbox-name')}>{view.name}</bdi>
              <span className={roomClass('cwi-inbox-id')}>{shortNodeId(view.nodeId)}</span>
              <span className={roomClass('cwi-inbox-verb')}>{t('rooms.inbox.invitedYou')}</span>
            </p>
            {collapsed && (
              <p className={roomClass('cwi-inbox-subline')}>
                <Speaker />
                <bdi className={roomClass('cwi-inbox-room')}>{ticket.room_name}</bdi>
                <span className={roomClass('cwi-inbox-room-meta')}>
                  {t(`rooms.kind.${ticket.room_kind}`)}
                  {item.room && item.room.member_count > 0
                    ? ` · ${t('rooms.inbox.members', { count: item.room.member_count })}`
                    : ''}
                </span>
              </p>
            )}
          </div>
        </div>
        <div className={roomClass('cwi-inbox-card-actions')}>
          {countdown?.urgent && (
            <span className={roomClass('cwi-inbox-badge')} data-tone="danger">
              {t('rooms.inbox.expiringSoon')}
            </span>
          )}
          {remaining && (
            <span
              className={roomClass('cwi-inbox-remaining')}
              data-urgent={countdown?.urgent || undefined}
            >
              <Clock />
              {remaining}
            </span>
          )}
          <TicketButton view={view} context={context} />
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? 'rooms.inbox.expand' : 'rooms.inbox.collapse')}
            onClick={() => setCollapsed((current) => !current)}
          >
            {collapsed ? <ChevronDown /> : <ChevronUp />}
          </Button>
        </div>
      </header>
      {!collapsed && (
        <>
          {view.note && <NoteStrip note={view.note} t={t} />}
          <TargetRoom view={view} t={t} localNodeId={context.localNodeId} />
          <div className={roomClass('cwi-inbox-foot')}>
            <label className={roomClass('cwi-inbox-alias')}>
              <span>{t('rooms.inbox.alias')}</span>
              <Input
                value={alias}
                maxLength={160}
                readOnly={op.pending}
                placeholder={ticket.room_name}
                onChange={(event) => setAlias(event.currentTarget.value)}
              />
            </label>
            <div className={roomClass('cwi-inbox-foot-actions')}>
              <Button
                variant="ghost"
                size="sm"
                disabled={op.pending}
                onClick={() => respond('decline')}
              >
                <Close />
                {t('rooms.invite.decline')}
              </Button>
              <Button variant="primary" disabled={op.pending} onClick={() => respond('accept')}>
                <Check />
                {t('rooms.inbox.acceptInvite')}
              </Button>
            </div>
          </div>
        </>
      )}
      <Feedback text={op.feedback} />
    </article>
  )
}

function PendingCard({ item, context }: { item: SystemInboxItem; context: CardContext }) {
  const { t, now } = context
  const view = item.ticket!
  const op = useOperation(t)
  const countdown = inviteCountdown(view.ticket.expires_at, now)
  return (
    <article className={roomClass('cwi-inbox-card')} data-kind="pending">
      <header className={roomClass('cwi-inbox-card-head')}>
        <div className={roomClass('cwi-inbox-who')}>
          <span className={roomClass('cwi-inbox-tile')} aria-hidden="true">
            <Members />
          </span>
          <div className={roomClass('cwi-inbox-who-text')}>
            <p className={roomClass('cwi-inbox-line')}>
              <bdi className={roomClass('cwi-inbox-name')}>{view.ticket.room_name}</bdi>
              <span className={roomClass('cwi-inbox-badge')} data-tone="info">
                {t('rooms.inbox.processing')}
              </span>
            </p>
            <p className={roomClass('cwi-inbox-subline')}>
              <span>{t(`rooms.kind.${view.ticket.room_kind}`)}</span>
              <span aria-hidden="true">·</span>
              <span className={roomClass('cwi-inbox-hint')}>
                {t('rooms.inbox.pendingDescription')}
              </span>
            </p>
          </div>
        </div>
        <div className={roomClass('cwi-inbox-card-actions')}>
          {countdown && (
            <span className={roomClass('cwi-inbox-remaining')}>{countdownText(t, countdown)}</span>
          )}
          {item.room && (
            <Button variant="ghost" size="sm" onClick={() => context.open(keyOf(item.room!))}>
              {t('rooms.inbox.viewRoom')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            aria-disabled={op.pending || !item.unreadIds.length}
            onClick={() => {
              if (op.pending || !item.unreadIds.length) return
              void op.run((signal) => context.markRead(item.unreadIds, signal))
            }}
          >
            {t(item.unreadIds.length ? 'rooms.inbox.read' : 'rooms.inbox.wasRead')}
          </Button>
        </div>
      </header>
      <Feedback text={op.feedback} />
    </article>
  )
}

function NoticeFacts({
  change,
  t,
}: {
  change: NonNullable<ReturnType<typeof spaceAccessChange>>
  t: RoomTranslate
}) {
  const facts: { key: string; label: string; tone: 'success' | 'danger' | 'neutral' }[] = []
  for (const tag of change.addedTags.slice(0, 4))
    facts.push({
      key: `tag+:${tag}`,
      label: t('rooms.inbox.tagAddedChip', { name: tag }),
      tone: 'success',
    })
  for (const tag of change.removedTags.slice(0, 4))
    facts.push({
      key: `tag-:${tag}`,
      label: t('rooms.inbox.tagRemovedChip', { name: tag }),
      tone: 'danger',
    })
  const hiddenTags =
    change.addedTagsMore +
    change.removedTagsMore +
    Math.max(0, change.addedTags.length - 4) +
    Math.max(0, change.removedTags.length - 4)
  if (hiddenTags)
    facts.push({
      key: 'tags-more',
      label: t('rooms.inbox.moreChips', { count: hiddenTags }),
      tone: 'neutral',
    })
  if (change.addedRooms)
    facts.push({
      key: 'rooms+',
      label: t('rooms.inbox.roomAddedChip', { count: change.addedRooms }),
      tone: 'success',
    })
  if (change.removedRooms)
    facts.push({
      key: 'rooms-',
      label: t('rooms.inbox.roomRemovedChip', { count: change.removedRooms }),
      tone: 'danger',
    })
  if (!facts.length) return null
  return (
    <ul className={roomClass('cwi-inbox-facts')}>
      {facts.map((fact) => (
        <li key={fact.key} className={roomClass('cwi-inbox-fact')} data-tone={fact.tone}>
          {fact.label}
        </li>
      ))}
    </ul>
  )
}

function NoticeCard({ item, context }: { item: SystemInboxItem; context: CardContext }) {
  const { t, format, locale, now } = context
  const op = useOperation(t)
  const entry = item.entry!
  const deadline = retirementDeadline(entry.event)
  const countdown = useRetirementCountdown(entry.activeRetirement ? deadline : undefined)
  const access = spaceAccessChange(entry.event)
  const details = entry.event.details ?? {}
  const roomName =
    item.room?.name ??
    (typeof details.room_name === 'string' ? details.room_name : undefined) ??
    (typeof details.room === 'string' ? details.room : undefined) ??
    t('rooms.inbox.event')
  const retirement = Boolean(deadline)
  const tone = retirement ? 'warning' : 'neutral'
  const handled = relativeTime(entry.event.timestamp, locale, now) ?? format(entry.event.timestamp)
  const title = retirement
    ? countdown
      ? t('rooms.inbox.evictionTitle', {
          remaining: remainingLabel(t, countdown),
        })
      : t('rooms.eviction.title')
    : roomName
  const description = retirement
    ? deadline && entry.activeRetirement
      ? t('rooms.inbox.evictionDescription', {
          host: shortNodeId(entry.event.host_node_id ?? item.room?.host_node_id ?? ''),
          room: roomName,
          date: format(deadline),
        })
      : deadline
        ? t('rooms.eviction.record', { date: format(deadline) })
        : undefined
    : access
      ? t('rooms.inbox.spaceAccess')
      : entry.event.type === 'room.removed'
        ? t('rooms.inbox.removed')
        : details.status === 'rejected' ||
            details.status === 'failed' ||
            typeof details.error_code === 'string'
          ? t('rooms.err.failed')
          : t('rooms.inbox.event')
  const openLabel =
    entry.event.type === 'space.access_changed' ? 'rooms.inbox.openSpace' : 'rooms.inbox.open'
  return (
    <article className={roomClass('cwi-inbox-card')} data-kind="notice" data-tone={tone}>
      <header className={roomClass('cwi-inbox-notice-head')}>
        {context.batch && (
          <span className={roomClass('cwi-inbox-select')}>
            <Checkbox
              checked={context.checked.has(item.key)}
              aria-label={t('rooms.inbox.batchSelect', { room: roomName })}
              onChange={(event) => context.toggleCheck(item.key, event.currentTarget.checked)}
            />
          </span>
        )}
        <span className={roomClass('cwi-inbox-tile')} data-tone={tone} aria-hidden="true">
          <Alert />
        </span>
        <div className={roomClass('cwi-inbox-notice-body')}>
          <div className={roomClass('cwi-inbox-notice-top')}>
            <p className={roomClass('cwi-inbox-line')}>
              <bdi className={roomClass('cwi-inbox-name')}>{title}</bdi>
              {retirement && (
                <span className={roomClass('cwi-inbox-badge')} data-tone="warning">
                  {t('rooms.inbox.important')}
                </span>
              )}
              <span className={roomClass('cwi-inbox-time')}>{handled}</span>
            </p>
            <div className={roomClass('cwi-inbox-card-actions')}>
              {item.room && (
                <Button variant="ghost" size="sm" onClick={() => context.open(keyOf(item.room!))}>
                  {t(openLabel)}
                </Button>
              )}
              {retirement && item.room && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => context.migrate(keyOf(item.room!))}
                >
                  {t('rooms.inbox.migrate')}
                </Button>
              )}
              {!!item.unreadIds.length && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={op.pending}
                  onClick={() => void op.run((signal) => context.markRead(item.unreadIds, signal))}
                >
                  {t(retirement ? 'rooms.inbox.gotIt' : 'rooms.inbox.read')}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={op.pending}
                onClick={() => void op.run((signal) => context.remove(item.eventIds, signal))}
              >
                {t('rooms.delete')}
              </Button>
            </div>
          </div>
          {description && <p className={roomClass('cwi-inbox-description')}>{description}</p>}
          {access && <NoticeFacts change={access} t={t} />}
          <Feedback text={op.feedback} />
        </div>
      </header>
    </article>
  )
}

function HistoryCard({ item, context }: { item: SystemInboxItem; context: CardContext }) {
  const { t, format, locale, now } = context
  const entry = item.entry!
  const op = useOperation(t)
  const [expanded, setExpanded] = useState(false)
  const view = item.ticket
  const name = view?.name ?? item.room?.name ?? t('rooms.inbox.event')
  const nodeId = view?.nodeId ?? entry.event.host_node_id ?? ''
  const roomName = view?.ticket.room_name ?? item.room?.name ?? t('rooms.inbox.event')
  const status = item.ticket?.status ?? entry.inviteStatus
  const handled = relativeTime(entry.event.timestamp, locale, now) ?? format(entry.event.timestamp)
  const alias = item.room ? context.aliasOf(item.room) : ''
  return (
    <article
      className={roomClass('cwi-inbox-card')}
      data-kind="history"
      data-selected={view && context.selected === view.key ? '' : undefined}
    >
      <header className={roomClass('cwi-inbox-card-head')}>
        <div className={roomClass('cwi-inbox-who')}>
          {context.batch && (
            <Checkbox
              checked={context.checked.has(item.key)}
              aria-label={t('rooms.inbox.batchSelect', { room: roomName })}
              onChange={(event) => context.toggleCheck(item.key, event.currentTarget.checked)}
            />
          )}
          <InboxAvatar name={name} nodeId={nodeId} />
          <div className={roomClass('cwi-inbox-who-text')}>
            <p className={roomClass('cwi-inbox-line')}>
              <bdi className={roomClass('cwi-inbox-name')}>{name}</bdi>
              {view && <span className={roomClass('cwi-inbox-id')}>{shortNodeId(nodeId)}</span>}
              {view && (
                <span className={roomClass('cwi-inbox-verb')}>{t('rooms.inbox.invitedYou')}</span>
              )}
            </p>
            <p className={roomClass('cwi-inbox-subline')}>
              <Speaker />
              <bdi className={roomClass('cwi-inbox-room')}>{roomName}</bdi>
              <span className={roomClass('cwi-inbox-room-meta')}>
                {view ? t(`rooms.kind.${view.ticket.room_kind}`) : t('rooms.inbox.event')}
                {item.room && item.room.member_count > 0
                  ? ` · ${t('rooms.inbox.members', { count: item.room.member_count })}`
                  : ''}
              </span>
            </p>
          </div>
        </div>
        <div className={roomClass('cwi-inbox-card-actions')}>
          <StatusBadge status={status} t={t} />
          <span className={roomClass('cwi-inbox-time')}>{handled}</span>
          {!context.batch && <TicketButton view={view} context={context} />}
          {!context.batch && (
            <Button
              variant="ghost"
              size="sm"
              disabled={op.pending}
              onClick={() => void op.run((signal) => context.remove(item.eventIds, signal))}
            >
              {t('rooms.inbox.removeRecord')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            aria-label={t(expanded ? 'rooms.inbox.collapse' : 'rooms.inbox.expand')}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <ChevronUp /> : <ChevronDown />}
          </Button>
        </div>
      </header>
      {expanded && (
        <>
          {view?.note && <NoteStrip note={view.note} t={t} />}
          {view && (
            <TargetRoom
              view={view}
              t={t}
              localNodeId={context.localNodeId}
              action={
                item.room ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => context.open(keyOf(item.room!))}
                  >
                    {t('rooms.inbox.enterRoom')}
                  </Button>
                ) : undefined
              }
            />
          )}
          {item.room && alias && (
            <p className={roomClass('cwi-inbox-alias-note')}>
              {t('rooms.inbox.aliasNote')} <bdi>{alias}</bdi>
            </p>
          )}
        </>
      )}
      <Feedback text={op.feedback} />
    </article>
  )
}

function InboxEmpty({ t, onHistory }: { t: RoomTranslate; onHistory: () => void }) {
  return (
    <div className={roomClass('cwi-inbox-empty')}>
      <span className={roomClass('cwi-inbox-empty-icon')} aria-hidden="true">
        <InboxIcon size={24} />
      </span>
      <h3>{t('rooms.inbox.emptyTitle')}</h3>
      <p>{t('rooms.inbox.emptyDescription')}</p>
      <Button variant="ghost" size="sm" onClick={onHistory}>
        {t('rooms.inbox.emptyAction')}
      </Button>
    </div>
  )
}

function filterLabel(t: RoomTranslate, filter: InboxFilter) {
  switch (filter) {
    case 'pending':
      return t('rooms.inbox.filterPending')
    case 'processing':
      return t('rooms.inbox.filterProcessing')
    case 'notice':
      return t('rooms.inbox.filterNotice')
    case 'history':
      return t('rooms.inbox.filterHistory')
    default:
      return t('rooms.inbox.filterAll')
  }
}

export function Inbox({
  entries,
  activeInvites,
  pairRequests = [],
  acknowledge,
  t,
  call,
  format,
  locale,
  reload,
  onPeerChanged,
  open,
  migrate,
  setAlias,
  aliasOf = () => '',
  selected,
  onSelect,
  localNodeId,
}: {
  entries: InboxEntryModel[]
  activeInvites: ActiveInvite[]
  pairRequests?: readonly PairRequestItem[]
  acknowledge: AcknowledgeInbox
  t: RoomTranslate
  call: RoomCall
  format: FormatDate
  locale: string
  reload: () => void
  onPeerChanged?: () => void
  open: (key: string) => void
  migrate: (key: string) => void
  setAlias: (key: string, alias: string) => void
  aliasOf?: (room: { host_node_id: string; room_id: string }) => string
  selected?: InboxTicketView
  onSelect: (view?: InboxTicketView) => void
  localNodeId: string
}) {
  const now = useInboxClock()
  const view = buildSystemInbox({ invites: activeInvites, entries, pairRequests, now })
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [batch, setBatch] = useState(false)
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set())
  const op = useOperation(t)
  const shown = view.items.filter((item) => filter === 'all' || item.filter === filter)
  const clearable = view.items.filter(
    (item) => item.filter === 'notice' || item.filter === 'history',
  )
  const batchScope = view.items.filter((item) =>
    filter === 'all'
      ? item.filter === 'notice' || item.filter === 'history'
      : item.filter === filter,
  )
  const clearScope = filter === 'all' ? clearable : batchScope
  const listActions =
    (filter === 'all' || filter === 'notice' || filter === 'history') &&
    clearScope.length > 0 &&
    !batch
  const clearLabel = t(
    filter === 'notice'
      ? 'rooms.inbox.clearNotice'
      : filter === 'history'
        ? 'rooms.inbox.clearHistory'
        : 'rooms.inbox.clearAll',
  )
  const clearQuestion = t(
    filter === 'notice'
      ? 'rooms.inbox.clearNoticeConfirm'
      : filter === 'history'
        ? 'rooms.inbox.clearConfirm'
        : 'rooms.inbox.clearAllConfirm',
    { count: clearScope.length },
  )
  const context: CardContext = {
    t,
    format,
    locale,
    now,
    localNodeId,
    selected: selected?.key,
    onSelect,
    open,
    migrate,
    setAlias,
    aliasOf,
    batch: batch && filter !== 'pending' && filter !== 'processing',
    checked,
    toggleCheck: (key, on) =>
      setChecked((current) => {
        const next = new Set(current)
        if (on) next.add(key)
        else next.delete(key)
        return next
      }),
    markRead: async (ids, signal) => {
      const result = await acknowledge(ids, signal)
      if (!signal.aborted) reload()
      return result
    },
    remove: async (ids, signal) => {
      const result = await call<RoomOutcome>('removeRoomInbox', { ids: [...ids] }, signal)
      if (!signal.aborted && succeeded(result)) {
        setChecked(new Set())
        reload()
      }
      return result
    },
    respond: async ({ invite, decision, alias, unreadIds }, signal) => {
      const result = await call<RoomOutcome>(
        'respondRoomInvite',
        { inviteId: invite.ticket.invite_id, decision },
        signal,
      )
      if (signal.aborted) return result
      if (succeeded(result)) {
        const key = `${invite.ticket.host.node_id}/${invite.ticket.room_id}`
        if (decision === 'accept' && alias.trim()) setAlias(key, alias.trim())
        await acknowledge(unreadIds, signal)
      }
      if (!signal.aborted) reload()
      return result
    },
    respondPairRequest: async (requestId, decision, options, signal) => {
      await call(
        'pairRequests.respond',
        {
          requestId,
          decision,
          ...(options.reEnable ? { reEnable: true } : {}),
          ...(options.keepLoopbackEndpoint ? { keepLoopbackEndpoint: true } : {}),
        },
        signal,
      )
      if (!signal.aborted) {
        reload()
        onPeerChanged?.()
      }
      return { status: 'accepted' }
    },
  }
  const selectedIds = new Set(
    view.items.filter((item) => checked.has(item.key)).flatMap((item) => item.eventIds),
  )
  return (
    <section className={roomClass('cwi-inbox')} aria-label={t('rooms.inbox.title')}>
      <header className={roomClass('cwi-inbox-head')}>
        <div className={roomClass('cwi-inbox-heading')}>
          <h2>{t('rooms.inbox.title')}</h2>
          <p>{t('rooms.inbox.subtitle')}</p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-disabled={op.pending || !view.unreadIds.length}
          onClick={() => {
            if (op.pending || !view.unreadIds.length) return
            void op.run(async (signal) => {
              const result = await acknowledge(view.unreadIds, signal)
              if (!signal.aborted) reload()
              return result
            })
          }}
        >
          {t('rooms.inbox.markAllRead')}
        </Button>
      </header>
      <div
        className={roomClass('cwi-inbox-filters')}
        role="group"
        aria-label={t('rooms.inbox.filters')}
      >
        {INBOX_FILTERS.map((entry) => {
          const count = view.counts[entry]
          return (
            <button
              key={entry}
              type="button"
              className={roomClass('cwi-inbox-chip')}
              aria-pressed={filter === entry}
              onClick={() => setFilter(entry)}
            >
              <span>{filterLabel(t, entry)}</span>
              {count > 0 && <span className={roomClass('cwi-inbox-chip-count')}>{count}</span>}
            </button>
          )
        })}
      </div>
      <ul className={roomClass('cwi-inbox-stream')} data-empty={view.items.length ? undefined : ''}>
        {shown.map((item) => (
          <li key={item.key} className={roomClass('cwi-inbox-item')}>
            {item.kind === 'pair_request' ? (
              <PairRequestCard item={item} context={context} />
            ) : item.kind === 'invite' ? (
              <InviteCard item={item} context={context} />
            ) : item.kind === 'pending' ? (
              <PendingCard item={item} context={context} />
            ) : item.kind === 'notice' ? (
              <NoticeCard item={item} context={context} />
            ) : (
              <HistoryCard {...{ item, context }} />
            )}
          </li>
        ))}
        {!shown.length && (
          <li className={roomClass('cwi-inbox-item')}>
            {view.items.length ? (
              <div className={roomClass('cwi-inbox-empty')} data-compact>
                <h3>{t('rooms.inbox.filterEmptyTitle')}</h3>
                <Button variant="ghost" size="sm" onClick={() => setFilter('all')}>
                  {t('rooms.inbox.filterReset')}
                </Button>
              </div>
            ) : (
              <InboxEmpty t={t} onHistory={() => setFilter('history')} />
            )}
          </li>
        )}
      </ul>
      {listActions && (
        <div className={roomClass('cwi-inbox-list-actions')}>
          <span className={roomClass('cwi-inbox-clear')}>
            <Confirm
              t={t}
              label={clearLabel}
              question={clearQuestion}
              destructive
              disabled={op.pending}
              action={() =>
                op.run((signal) =>
                  context.remove(
                    clearScope.flatMap((item) => item.eventIds),
                    signal,
                  ),
                )
              }
            />
          </span>
          <Button variant="ghost" size="sm" onClick={() => setBatch(true)}>
            {t('rooms.inbox.batchManage')}
          </Button>
        </div>
      )}
      <Feedback text={op.feedback} />
      {batch && (
        <div
          className={roomClass('cwi-inbox-batch')}
          role="group"
          aria-label={t('rooms.inbox.batchManage')}
        >
          <p className={roomClass('cwi-inbox-batch-count')}>
            <Check aria-hidden="true" />
            {t('rooms.inbox.batchSelected', { count: selectedIds.size })}
          </p>
          <div className={roomClass('cwi-inbox-batch-actions')}>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setChecked(new Set(batchScope.map((item) => item.key)))}
            >
              {t('rooms.inbox.batchAll')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={op.pending || !selectedIds.size}
              onClick={() =>
                void op.run(async (signal) => {
                  const result = await context.remove([...selectedIds], signal)
                  if (!signal.aborted && succeeded(result)) setBatch(false)
                  return result
                })
              }
            >
              {t('rooms.inbox.batchRemove')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setBatch(false)
                setChecked(new Set())
              }}
            >
              {t('rooms.inbox.batchCancel')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

function AuditField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={roomClass('cwi-audit-field')}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

function AuditCheck({ label }: { label: string }) {
  return (
    <p className={roomClass('cwi-audit-check')}>
      <span className={roomClass('cwi-audit-check-mark')} aria-hidden="true">
        <Check />
      </span>
      {label}
    </p>
  )
}

export function InboxAudit({
  selection,
  t,
  format,
  onClose,
}: {
  selection?: InboxTicketView
  t: RoomTranslate
  format: FormatDate
  onClose: () => void
}) {
  const now = useInboxClock()
  const [copied, setCopied] = useState<'copied' | 'failed'>()
  const active = isTicketActive(selection, now)
  const countdown = selection ? inviteCountdown(selection.ticket.expires_at, now) : undefined
  const publicKey = selection?.ticket.host.public_key
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied('copied')
    } catch {
      setCopied('failed')
    }
  }
  return (
    <section className={roomClass('cwi-audit')} aria-label={t('rooms.inbox.auditTitle')}>
      <header className={roomClass('cwi-audit-head')}>
        <h2>{t('rooms.inbox.auditTitle')}</h2>
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('rooms.inbox.auditClose')}
          onClick={onClose}
        >
          <Close />
        </Button>
      </header>
      <div className={roomClass('cwi-audit-divider')} />
      {!selection ? (
        <div className={roomClass('cwi-audit-empty')}>
          <span className={roomClass('cwi-audit-empty-icon')} aria-hidden="true">
            <Shield size={24} />
          </span>
          <h3>{t('rooms.inbox.auditEmptyTitle')}</h3>
          <p>{t('rooms.inbox.auditEmptyDescription')}</p>
        </div>
      ) : (
        <div className={roomClass('cwi-audit-body')}>
          <div className={roomClass('cwi-audit-context')}>
            <InboxAvatar name={selection.name} nodeId={selection.nodeId} />
            <div>
              <p className={roomClass('cwi-audit-context-title')}>
                {t('rooms.inbox.auditCurrent', { name: selection.name })}
              </p>
              <p className={roomClass('cwi-audit-context-hint')}>
                {countdown
                  ? t('rooms.inbox.auditHint', {
                      remaining: countdownText(t, countdown) ?? '',
                    })
                  : t('rooms.inbox.auditHintExpired', {
                      date: format(selection.ticket.expires_at),
                    })}
              </p>
            </div>
          </div>
          <div className={roomClass('cwi-audit-ticket')}>
            <h3>{t('rooms.inbox.auditDetails')}</h3>
            <p className={roomClass('cwi-audit-verdict')} data-valid={active || undefined}>
              <Shield aria-hidden="true" />
              {t(active ? 'rooms.inbox.auditValid' : 'rooms.inbox.auditExpired')}
            </p>
            <dl className={roomClass('cwi-audit-fields')}>
              <AuditField label={t('rooms.inbox.auditTicketId')}>
                <span className={roomClass('cwi-audit-mono')}>{selection.ticket.invite_id}</span>
              </AuditField>
              <AuditField label={t('rooms.inbox.auditHost')}>
                <span className={roomClass('cwi-audit-mono')}>
                  <bdi>{selection.ticket.host.node_id}</bdi>
                </span>
              </AuditField>
              {publicKey && (
                <AuditField label={t('rooms.inbox.auditKey')}>
                  <span className={roomClass('cwi-audit-key-row')}>
                    <span className={roomClass('cwi-audit-mono')}>
                      ed25519 {hostKeyFingerprint(publicKey)}
                    </span>
                    <Button variant="ghost" size="sm" onClick={() => void copy(publicKey)}>
                      {t('rooms.inbox.auditCopy')}
                    </Button>
                  </span>
                  {copied && (
                    <span className={roomClass('cwi-audit-copied')} role="status">
                      {t(
                        copied === 'copied'
                          ? 'rooms.inbox.auditCopied'
                          : 'rooms.inbox.auditCopyFailed',
                      )}
                    </span>
                  )}
                </AuditField>
              )}
              <AuditField label={t('rooms.inbox.auditMode')}>
                {t(
                  selection.ticket.mode === 'direct' ? 'rooms.invite.direct' : 'rooms.invite.optIn',
                )}
              </AuditField>
              <AuditField label={t('rooms.inbox.auditHistory')}>
                {historyLabel(t, selection.ticket.history_mode)}
              </AuditField>
            </dl>
            <div className={roomClass('cwi-audit-block')}>
              <p className={roomClass('cwi-audit-block-title')}>
                {t('rooms.inbox.auditSignature')}
              </p>
              <AuditCheck label={t('rooms.inbox.auditSignatureLine')} />
            </div>
            <div className={roomClass('cwi-audit-block')}>
              <p className={roomClass('cwi-audit-block-title')}>{t('rooms.inbox.auditBinding')}</p>
              <AuditCheck label={t('rooms.inbox.auditBindingLine')} />
            </div>
            <div className={roomClass('cwi-audit-block')}>
              <p className={roomClass('cwi-audit-block-title')}>{t('rooms.inbox.auditSecurity')}</p>
              <p className={roomClass('cwi-audit-security')}>
                {t('rooms.inbox.auditSecurityLine')}
              </p>
            </div>
            <details className={roomClass('cwi-audit-raw')}>
              <summary>{t('rooms.inbox.auditRaw')}</summary>
              <pre>{JSON.stringify(selection.ticket, null, 2)}</pre>
            </details>
          </div>
          {selection.room && (
            <div className={roomClass('cwi-audit-rules')}>
              <h3>{t('rooms.inbox.auditRules')}</h3>
              <dl className={roomClass('cwi-audit-fields')}>
                <AuditField label={t('rooms.inbox.auditMemberDm')}>
                  {t(
                    selection.room.allow_member_dm ? 'rooms.inbox.auditOn' : 'rooms.inbox.auditOff',
                  )}
                </AuditField>
                <AuditField label={t('rooms.inbox.auditMembersVisible')}>
                  {t(
                    selection.room.members_visible ? 'rooms.inbox.auditOn' : 'rooms.inbox.auditOff',
                  )}
                </AuditField>
                <AuditField label={t('rooms.inbox.auditHistory')}>
                  {historyLabel(t, selection.ticket.history_mode)}
                </AuditField>
              </dl>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
