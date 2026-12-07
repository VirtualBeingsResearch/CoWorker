import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Chat } from './chat.js'
import { EvictionNotice } from './eviction.js'
import { groupInbox, Inbox, Invitation, type InboxRow } from './inbox.js'
import { Extensions, RoomSettings } from './settings.js'
import { MemberList, SpaceOverview } from './space.js'
import { styles } from './styles.js'
import {
  KINDS,
  keyOf,
  succeeded,
  targetOf,
  type FormatDate,
  type RoomCall,
  type RoomInvite,
  type RoomKind,
  type RoomOutcome,
  type RoomsPanelProps,
  type RoomView,
} from './types.js'
import { Feedback, Label, RoomSection, useOperation } from './ui.js'

export type { RoomsPanelProps, RoomCall, RoomTranslate } from './types.js'
export { roomEn, roomZh } from './locales.js'

const pollMs = 6_000
const initial = { rooms: [] as RoomView[], invites: [] as RoomInvite[], inbox: [] as InboxRow[] }

function useDirectory(call: RoomCall) {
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
    async function read() {
      if (loading || signal.aborted) return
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

export function RoomsPanel(props: RoomsPanelProps) {
  const { t, call, localActor, locale } = props
  const title = useId()
  const [active, setActive] = useState('')
  const [inboxOpen, setInbox] = useState(false)
  const [creating, setCreating] = useState(false)
  const catalog = useMemo(() => aliasStore(localActor.nodeId), [localActor.nodeId])
  const [aliases, setAliases] = useState(() => catalog.read())
  const { data, loading, failed, refresh } = useDirectory(call)
  const selected = data.rooms.find((room) => keyOf(room) === active)
  const format = useMemo<FormatDate>(() => {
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
  const unread =
    data.invites.filter((invite) => invite.status === 'pending').length +
    groupInbox(data.invites, data.inbox).length
  const open = (key: string) => {
    setActive(key)
    setInbox(false)
  }
  const setAlias = (key: string, value: string) =>
    setAliases((current) => {
      const next = { ...current }
      if (value) next[key] = value
      else delete next[key]
      catalog.write(next)
      return next
    })
  const joinedRooms = data.rooms
  const joinedKeys = new Set(joinedRooms.map(keyOf))
  const visibleChildKeys = new Set(
    joinedRooms.flatMap((room) => (room.kind === 'space' ? room.visible_rooms.map(keyOf) : [])),
  )
  const directory = joinedRooms.filter((room) => !visibleChildKeys.has(keyOf(room)))
  return (
    <section className="cwr cwim-card cwr-stack" aria-labelledby={title}>
      <style>{styles}</style>
      <div className="cwr-row cwr-header">
        <h2 id={title}>{t('rooms.title')}</h2>
        <div className="cwr-row">
          <button
            className="cwim-button"
            type="button"
            aria-expanded={creating}
            onClick={() => setCreating((open) => !open)}
          >
            {t('rooms.create')}
          </button>
          <button
            className="cwim-button"
            type="button"
            aria-pressed={inboxOpen}
            onClick={() => setInbox((open) => !open)}
          >
            {unread ? t('rooms.inboxCount', { count: unread }) : t('rooms.inbox')}
          </button>
          <button className="cwim-button" type="button" onClick={refresh}>
            {t('rooms.refresh')}
          </button>
        </div>
      </div>
      {failed && (
        <p className="cwim-error" role="alert">
          {t('rooms.err.unreachable')}
        </p>
      )}
      {creating && (
        <CreateRoom {...props} open={open} reload={refresh} done={() => setCreating(false)} />
      )}
      <div className="cwr-layout">
        <nav className="cwr-nav" aria-label={t('rooms.list')}>
          {loading ? (
            <p className="cwim-muted" role="status">
              {t('rooms.loading')}
            </p>
          ) : (
            directory.length === 0 && <p className="cwim-muted">{t('rooms.none')}</p>
          )}
          <ul className="cwr-list">
            {directory.map((room) => (
              <li key={keyOf(room)}>
                <button
                  type="button"
                  className="cwr-nav-button"
                  aria-current={!inboxOpen && active === keyOf(room) ? 'page' : undefined}
                  onClick={() => open(keyOf(room))}
                >
                  <bdi>{aliases[keyOf(room)] || room.name}</bdi>
                  <small>{t(`rooms.kind.${room.kind}`)}</small>
                </button>
                {room.kind === 'space' && (
                  <ul className="cwr-list cwr-children">
                    {room.visible_rooms
                      .filter((child) => joinedKeys.has(keyOf(child)))
                      .map((child) => (
                        <li key={keyOf(child)}>
                          <button
                            type="button"
                            className="cwr-nav-button"
                            aria-current={
                              !inboxOpen && active === keyOf(child) ? 'page' : undefined
                            }
                            onClick={() => open(keyOf(child))}
                          >
                            <bdi>{aliases[keyOf(child)] || child.name}</bdi>
                            <small>{t(`rooms.kind.${child.kind}`)}</small>
                          </button>
                        </li>
                      ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </nav>
        <div className="cwr-content">
          {inboxOpen && (
            <Inbox
              events={data.inbox}
              invites={data.invites}
              rooms={joinedRooms}
              {...{ t, call, format, reload: refresh, open, setAlias }}
            />
          )}
          {selected && (
            <div hidden={inboxOpen}>
              <RoomDetail
                key={keyOf(selected)}
                room={selected}
                rooms={joinedRooms}
                {...props}
                open={open}
                alias={aliases[keyOf(selected)] ?? ''}
                setAlias={(alias) => setAlias(keyOf(selected), alias)}
                reload={refresh}
                format={format}
                inboxOpen={inboxOpen}
              />
            </div>
          )}
          {!inboxOpen && !selected && !loading && <p className="cwim-muted">{t('rooms.empty')}</p>}
        </div>
      </div>
    </section>
  )
}

function CreateRoom({
  localActor,
  peers,
  t,
  call,
  open,
  reload,
  done,
}: RoomsPanelProps & { open: (key: string) => void; reload: () => void; done: () => void }) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<RoomKind>('group')
  const [host, setHost] = useState(localActor.nodeId)
  const hosts = peers.filter((peer) => peer.canHost === true)
  const hostNodeId = hosts.some((peer) => peer.nodeId === host) ? host : localActor.nodeId
  const op = useOperation(t)
  return (
    <RoomSection title={t('rooms.create')}>
      <form
        className="cwr-card cwr-stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (!name.trim()) return
          const roomId = crypto.randomUUID()
          void op.run(async (signal) => {
            const result = await call<RoomOutcome>(
              'createRoom',
              { input: { name: name.trim(), kind, room_id: roomId }, hostNodeId },
              signal,
            )
            if (!signal.aborted && succeeded(result)) {
              reload()
              open(`${hostNodeId}/${roomId}`)
              if (result.status !== 'pending') done()
              else setName('')
            }
            return result
          })
        }}
      >
        <Label title={t('rooms.name')}>
          <input
            required
            value={name}
            maxLength={160}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Label>
        <div className="cwr-grid">
          <Label title={t('rooms.kind')}>
            <select
              value={kind}
              onChange={(event) => setKind(event.currentTarget.value as RoomKind)}
            >
              {KINDS.map((value) => (
                <option key={value} value={value}>
                  {t(`rooms.kind.${value}`)}
                </option>
              ))}
            </select>
          </Label>
          <Label title={t('rooms.host')}>
            <select value={hostNodeId} onChange={(event) => setHost(event.currentTarget.value)}>
              <option value={localActor.nodeId}>{t('rooms.local')}</option>
              {hosts.map((peer) => (
                <option key={peer.nodeId} value={peer.nodeId}>
                  {peer.name ? `${peer.name} · ${peer.nodeId}` : peer.nodeId}
                </option>
              ))}
            </select>
          </Label>
        </div>
        <div className="cwr-row">
          <button
            type="submit"
            className="cwim-button cwim-primary"
            disabled={op.pending || !name.trim()}
          >
            {t(op.pending ? 'rooms.working' : 'rooms.create')}
          </button>
          <button type="button" className="cwim-button" disabled={op.pending} onClick={done}>
            {t('rooms.cancel')}
          </button>
        </div>
        <Feedback text={op.feedback} />
      </form>
    </RoomSection>
  )
}

type DetailProps = RoomsPanelProps & {
  room: RoomView
  rooms: RoomView[]
  open: (key: string) => void
  alias: string
  setAlias: (alias: string) => void
  reload: () => void
  format: FormatDate
  inboxOpen: boolean
}
type Pane = 'main' | 'members' | 'manage' | 'invite' | 'extensions'
function RoomDetail(props: DetailProps) {
  const { room, rooms, open, t, alias, call, localActor, reload, renderVoice, peers, inboxOpen } =
    props
  const heading = useId()
  const [pane, setPane] = useState<Pane>('main')
  const op = useOperation(t)
  const sync = useOperation(t)
  const ownId = `${localActor.actorId}@${localActor.nodeId}`
  const target = targetOf(room)
  const showInvite = room.role !== 'member' || room.invite_policy !== 'admins_only'
  const activePane = pane === 'invite' && !showInvite ? 'main' : pane
  const hostLabel =
    room.host_node_id === localActor.nodeId
      ? t('rooms.local')
      : peers.find((peer) => peer.nodeId === room.host_node_id)?.name || room.host_node_id
  const voiceMessages = useMemo(
    () =>
      room.kind === 'voice'
        ? room.messages
            .filter(
              (message) =>
                !message.thread_root_id &&
                !message.recalled_at &&
                message.content.trim() &&
                `${message.speaker_actor}@${message.speaker_node_id}` !== ownId,
            )
            .sort((left, right) => left.seq - right.seq)
            .slice(-30)
            .map((message) => ({
              id: message.message_id,
              seq: message.seq,
              author: message.speaker_name || `${message.speaker_actor}@${message.speaker_node_id}`,
              text: message.content,
            }))
        : [],
    [ownId, room.kind, room.messages],
  )
  async function action(name: string, params: Record<string, unknown> = {}) {
    return op.run(async (signal) => {
      const result = await call<RoomOutcome>(
        'roomAction',
        { ...target, action: name, params },
        signal,
      )
      if (!signal.aborted) reload()
      return result
    })
  }
  const menu: { pane: Pane; label: string }[] = [
    {
      pane: 'main',
      label: t(
        room.kind === 'space'
          ? 'rooms.space.rooms'
          : room.kind === 'channel'
            ? 'rooms.chat.posts'
            : 'rooms.chat.timeline',
      ),
    },
    { pane: 'members', label: t('rooms.members', { count: room.member_count }) },
    { pane: 'manage', label: t('rooms.manage') },
  ]
  if (showInvite) menu.push({ pane: 'invite', label: t('rooms.invite') })
  if (room.kind !== 'space') menu.push({ pane: 'extensions', label: t('rooms.ext.title') })
  return (
    <section className="cwr-stack" aria-labelledby={heading}>
      <header className="cwr-stack">
        <div className="cwr-row cwr-header">
          <h3 id={heading}>
            <bdi>{alias || room.name}</bdi>
          </h3>
          <span className="cwr-room-role">
            {t(`rooms.kind.${room.kind}`)} ·{' '}
            {t('rooms.yourRole', { role: t(`rooms.role.${room.role}`) })}
          </span>
          <button
            type="button"
            className="cwim-button"
            disabled={sync.pending}
            onClick={() =>
              void sync.run(async (signal) => {
                const result = await call<RoomOutcome>('syncRoom', target, signal)
                if (!signal.aborted) reload()
                return result
              })
            }
          >
            {t(sync.pending ? 'rooms.working' : 'rooms.sync')}
          </button>
        </div>
        <p className="cwim-muted cwr-room-identity">
          {t('rooms.host')}: <bdi title={room.host_node_id}>{hostLabel}</bdi>
          <span aria-hidden="true"> · </span>
          {t('rooms.owner')}: <bdi>{room.owner_member_id}</bdi>
        </p>
        {room.role === 'owner' &&
          typeof room.eviction_at === 'number' &&
          Number.isFinite(room.eviction_at) && (
            <EvictionNotice
              key={room.eviction_at}
              deadline={room.eviction_at}
              format={props.format}
              localHost={room.host_node_id === localActor.nodeId}
              {...{ peers, action, t }}
            />
          )}
        {!room.reachable && (
          <p className="cwim-muted" role="status">
            {t('rooms.unreachable')}
          </p>
        )}
        {room.announcement?.content && (
          <aside className="cwr-card">
            <strong>{t('rooms.settings.announcement')}</strong>
            <p className="cwr-text" dir="auto">
              {room.announcement.content}
            </p>
          </aside>
        )}
        <div className="cwr-row">
          {menu.map((item) => (
            <button
              className="cwim-button"
              type="button"
              key={item.pane}
              onClick={() => setPane(item.pane)}
              aria-pressed={activePane === item.pane}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>
      <Feedback text={sync.feedback ?? op.feedback} />
      {room.kind === 'voice' &&
        renderVoice?.({
          ...target,
          memberId: ownId,
          canSpeak: room.voice_speak_policy === 'all' || room.role !== 'member',
          membershipNotice:
            !room.members_visible && room.role === 'member'
              ? t('rooms.voice.hiddenMembers')
              : undefined,
          textOverlay: {
            hidden: inboxOpen || activePane !== 'main',
            messages: voiceMessages,
            openText: () => {
              setPane('main')
              open(keyOf(room))
            },
          },
        })}
      {room.kind === 'space' ? (
        activePane === 'main' && (
          <SpaceOverview
            {...{ room, rooms, select: open, t, action }}
            localNodeId={localActor.nodeId}
            format={props.format}
          />
        )
      ) : (
        <div hidden={activePane !== 'main'}>
          <Chat {...props} {...{ ownId, action }} />
        </div>
      )}
      {activePane === 'members' && <MemberList {...{ room, ownId, t, action }} />}
      {activePane === 'manage' && <RoomSettings {...props} action={action} />}
      {activePane === 'invite' && <Invitation {...props} />}
      {activePane === 'extensions' && <Extensions {...{ room, t, action }} />}
    </section>
  )
}
