import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ConversationAvatar } from '../conversationList.js'
import type { RoomDrafts } from '../conversations.js'
import { rejectedMigration } from '../inboxProjection.js'
import {
  allowsRoomDm,
  canOpenRoomDm,
  roomDmKey,
  type RoomDmMessage,
  type RoomDmScope,
} from '../roomDm.js'
import { Chat } from './chat.js'
import { EvictionNotice, useRetirementCountdown } from './eviction.js'
import { Inbox, Invitation, type InboxRow } from './inbox.js'
import {
  memberProfile,
  rosterNames,
  type DirectRecipient,
  type ProfileSource,
} from './memberProfile.js'
import { MemberProfileCard } from './memberProfileCard.js'
import { Extensions, Migration, RoomSettings } from './settings.js'
import { MemberList, SpaceOverview } from './space.js'
import { styles } from './styles.js'
import {
  KINDS,
  keyOf,
  succeeded,
  migrationTargets,
  targetOf,
  type FormatDate,
  type MigrationAttempt,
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

export { Inbox, styles as roomStyles }

export function CreateRoom({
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

type DetailProps = RoomsPanelProps &
  RoomDrafts & {
    room: RoomView
    inbox: readonly InboxRow[]
    migrationAttempt?: MigrationAttempt
    saveMigrationAttempt: (attempt: MigrationAttempt) => void
    shortcut?: { pane: 'open' | 'manage' | 'invite' | 'migration' }
    onShortcutHandled: (shortcut: NonNullable<DetailProps['shortcut']>) => void
    rooms: RoomView[]
    open: (key: string) => void
    alias: string
    setAlias: (alias: string) => void
    reload: () => void
    format: FormatDate
    inboxOpen: boolean
    trackSend: (sending: boolean) => void
    readVisible: boolean
    onRead: (id: string) => void
    openDirect: (recipient: DirectRecipient) => void
    privateChats: readonly RoomDmMessage[]
    privateChatsFailed: boolean
    privateChatsBusy: boolean
    hasUnreadPrivateChat: (preview: RoomDmMessage) => boolean
    renderPrivateChat: (scope: RoomDmScope, name: string, readVisible: boolean) => ReactNode
  }
type Pane = 'main' | 'members' | 'manage' | 'invite' | 'extensions' | 'private'
export function RoomDetail(props: DetailProps) {
  const { room, rooms, open, t, alias, call, localActor, reload, renderVoice, peers, inboxOpen } =
    props
  const heading = useId()
  const [pane, setPane] = useState<Pane>('main')
  const [groupSearchOpen, setGroupSearchOpen] = useState(false)
  const group = room.kind === 'group'
  const groupDetailsButton = useRef<HTMLButtonElement>(null)
  const groupSearchButton = useRef<HTMLButtonElement>(null)
  const groupBackButton = useRef<HTMLButtonElement>(null)
  const groupAnnouncement = useRef<HTMLElement>(null)
  const [profileSource, setProfileSource] = useState<ProfileSource>()
  const op = useOperation(t)
  const sync = useOperation(t)
  const ownId = `${localActor.actorId}@${localActor.nodeId}`
  const profile =
    props.readVisible && profileSource && memberProfile(room, profileSource, ownId, peers)
  useEffect(() => {
    if (profileSource && !profile) setProfileSource(undefined)
  }, [profileSource, profile])
  const target = targetOf(room)
  const showInvite =
    !room.archived && (room.role !== 'member' || room.invite_policy !== 'admins_only')
  const showPrivate = allowsRoomDm(room)
  const activePane =
    (pane === 'invite' && !showInvite) || (pane === 'private' && !showPrivate) ? 'main' : pane
  const [privateScope, setPrivateScope] = useState<RoomDmScope>()
  const [privateRevoked, setPrivateRevoked] = useState(false)
  const privateHeading = useRef<HTMLHeadingElement>(null)
  const roomHeading = useRef<HTMLHeadingElement>(null)
  const focusPrivate = useRef(false)
  const roomTabs = useRef<HTMLDivElement>(null)
  const roomHeader = useRef<HTMLElement>(null)
  const deadline =
    room.role === 'owner' && Number.isFinite(room.eviction_at) ? room.eviction_at : undefined
  const countdown = useRetirementCountdown(deadline)
  const canMigrate =
    room.role === 'owner' && !room.archived && (deadline === undefined || !!countdown)
  const migration = useOperation(t)
  const destinations = migrationTargets(
    room.host_node_id,
    localActor.nodeId,
    peers,
    t('rooms.local'),
  )
  const [shortcutDenied, setShortcutDenied] = useState(false)
  const { shortcut, readVisible, onShortcutHandled } = props
  useEffect(() => {
    if (!readVisible || !shortcut) return
    const denied = shortcut.pane === 'invite' && !showInvite
    setShortcutDenied(denied)
    if ((shortcut.pane === 'manage' || shortcut.pane === 'invite') && !denied)
      setPane(shortcut.pane)
    if (shortcut.pane === 'migration') setPane(group || deadline === undefined ? 'manage' : 'main')
    if (shortcut.pane === 'open' && group) setPane('main')
    const focusFrame = requestAnimationFrame(() => {
      if (shortcut.pane === 'migration') {
        const form = roomHeader.current?.querySelector<HTMLDetailsElement>('[data-room-migration]')
        if (form) form.open = true
        const field = form?.querySelector<HTMLSelectElement>('select')
        ;(field && !field.disabled
          ? field
          : (form?.querySelector('summary') ?? roomHeading.current)
        )?.focus()
        onShortcutHandled(shortcut)
        return
      }
      const tab =
        !denied && shortcut.pane !== 'open'
          ? roomTabs.current?.querySelector<HTMLButtonElement>(
              `[data-room-pane="${shortcut.pane}"]`,
            )
          : undefined
      ;(tab ?? roomHeading.current)?.focus()
      onShortcutHandled(shortcut)
    })
    return () => cancelAnimationFrame(focusFrame)
  }, [shortcut, readVisible, showInvite, onShortcutHandled, deadline, group])
  const privateNames = useMemo(() => rosterNames(room), [room])
  const privateAddress = ({ actorId, peerNodeId }: RoomDmScope) => `${actorId}@${peerNodeId}`
  const privateName = (scope: RoomDmScope) =>
    privateNames.get(privateAddress(scope)) ?? scope.actorId
  const unreadPrivate = props.privateChats.some(props.hasUnreadPrivateChat)
  const canViewPrivateScope = privateScope && canOpenRoomDm(room, privateScope, ownId)
  useEffect(() => {
    if (!privateScope || canViewPrivateScope) return
    focusPrivate.current = pane === 'private' && props.readVisible
    setPrivateScope(undefined)
    setPrivateRevoked(true)
  }, [privateScope, canViewPrivateScope, pane, props.readVisible])
  useEffect(() => {
    if (!props.readVisible || !focusPrivate.current) return
    focusPrivate.current = false
    const target = activePane === 'private' ? privateHeading : roomHeading
    target.current?.focus()
  }, [activePane, privateScope, props.readVisible])
  function openPrivate(scope: RoomDmScope) {
    if (!canOpenRoomDm(room, scope, ownId)) return
    focusPrivate.current = true
    setPrivateRevoked(false)
    setPrivateScope(scope)
    setPane('private')
  }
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
  if (showPrivate) menu.splice(2, 0, { pane: 'private', label: t('rooms.dm.tab') })
  if (room.kind !== 'space') menu.push({ pane: 'extensions', label: t('rooms.ext.title') })
  const title = alias || room.name
  const groupChat = group && activePane === 'main'
  const syncButton = (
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
  )
  return (
    <section className={group ? 'cwr-stack cwr-group-room' : 'cwr-stack'} aria-labelledby={heading}>
      <header
        className={groupChat ? 'cwr-group-header cwi-chat-header' : 'cwr-stack'}
        ref={roomHeader}
      >
        <div className="cwr-row cwr-header">
          {group && !groupChat && (
            <button
              ref={groupBackButton}
              type="button"
              className="cwi-action"
              onClick={() => {
                setPane('main')
                requestAnimationFrame(() => groupDetailsButton.current?.focus())
              }}
            >
              <span aria-hidden="true">‹ </span>
              {t('rooms.chat.backToChat')}
            </button>
          )}
          {group && <ConversationAvatar kind="group" title={title} />}
          <div className={group ? 'cwr-group-title' : undefined}>
            <h3 id={heading} ref={roomHeading} tabIndex={-1}>
              <bdi>{title}</bdi>
            </h3>
            {group && (
              <p className="cwim-muted">{t('rooms.members', { count: room.member_count })}</p>
            )}
          </div>
          {groupChat ? (
            <div className="cwr-row cwr-group-actions cwr-group-inline-actions">
              {unreadPrivate && showPrivate && (
                <button
                  type="button"
                  className="cwi-action"
                  onClick={() => {
                    setPane('private')
                    requestAnimationFrame(() => privateHeading.current?.focus())
                  }}
                >
                  {t('rooms.dm.tab')}
                  <span className="cwr-dm-unread" role="img" aria-label={t('rooms.dm.unread')} />
                </button>
              )}
              <button
                ref={groupSearchButton}
                type="button"
                className="cwi-action"
                aria-expanded={groupSearchOpen}
                onClick={() => setGroupSearchOpen((open) => !open)}
              >
                {t('rooms.search.title')}
              </button>
              <button
                ref={groupDetailsButton}
                type="button"
                className="cwi-action"
                onClick={() => {
                  setGroupSearchOpen(false)
                  setPane('members')
                  requestAnimationFrame(() => groupBackButton.current?.focus())
                }}
              >
                {t('rooms.chat.details')}
              </button>
            </div>
          ) : (
            <>
              <span className="cwr-room-role">
                {t(`rooms.kind.${room.kind}`)} ·{' '}
                {t('rooms.yourRole', { role: t(`rooms.role.${room.role}`) })}
              </span>
              {syncButton}
            </>
          )}
        </div>
        {!groupChat && (
          <p className="cwim-muted cwr-room-identity">
            {t('rooms.host')}: <bdi title={room.host_node_id}>{hostLabel}</bdi>
            <span aria-hidden="true"> · </span>
            {t('rooms.owner')}: <bdi>{room.owner_member_id}</bdi>
          </p>
        )}
        {deadline !== undefined && (!group || !groupChat || !room.archived) && (
          <EvictionNotice {...{ deadline, countdown, t }} format={props.format} />
        )}
        {groupChat && countdown && canMigrate && destinations.length > 0 && (
          <button
            type="button"
            className="cwi-action cwr-group-migrate"
            onClick={() => {
              setPane('manage')
              requestAnimationFrame(() => {
                const form =
                  roomHeader.current?.querySelector<HTMLDetailsElement>('[data-room-migration]')
                if (!form) return
                form.open = true
                form.querySelector('summary')?.focus()
              })
            }}
          >
            {t('rooms.settings.migrate')}
          </button>
        )}
        {canMigrate && (
          <div hidden={group ? activePane !== 'manage' : !countdown && activePane !== 'manage'}>
            {destinations.length > 0 ? (
              <Migration
                peers={destinations}
                remote={room.host_node_id !== localActor.nodeId}
                feedback={migration.feedback}
                attempt={props.migrationAttempt}
                saveAttempt={props.saveMigrationAttempt}
                trackSend={props.trackSend}
                wasRejected={(nodeId, roomId) =>
                  rejectedMigration(props.inbox, room, { hostNodeId: nodeId, roomId })
                }
                t={t}
                action={(name, params) =>
                  migration.run(async (signal) => {
                    const result = await call<RoomOutcome>(
                      'roomAction',
                      { ...target, action: name, params },
                      signal,
                    )
                    if (!signal.aborted) reload()
                    return result
                  })
                }
              />
            ) : (
              <p className="cwim-muted">{t('rooms.eviction.noHost')}</p>
            )}
          </div>
        )}
        {room.archived && (
          <p className="cwim-muted" role="status">
            {t('rooms.eviction.archived')}
          </p>
        )}
        {!room.reachable && (
          <p className="cwim-muted" role="status">
            {t('rooms.unreachable')}
          </p>
        )}
        {groupChat && room.announcement?.content && (
          <button
            type="button"
            className="cwi-action cwr-group-announcement"
            onClick={() => {
              setGroupSearchOpen(false)
              setPane('members')
              requestAnimationFrame(() => groupAnnouncement.current?.focus())
            }}
          >
            <strong>{t('rooms.settings.announcement')}</strong>
            <bdi>{room.announcement.content}</bdi>
          </button>
        )}
        {!groupChat && room.announcement?.content && (
          <aside
            ref={group ? groupAnnouncement : undefined}
            tabIndex={group ? -1 : undefined}
            className="cwr-card"
          >
            <strong>{t('rooms.settings.announcement')}</strong>
            <p className="cwr-text" dir="auto">
              {room.announcement.content}
            </p>
          </aside>
        )}
        {shortcutDenied && (
          <p className="cwim-muted" role="status">
            {t('rooms.err.forbidden')}
          </p>
        )}
        <div className="cwr-row" ref={roomTabs} hidden={groupChat}>
          {(group ? menu.filter((item) => item.pane !== 'main') : menu).map((item) => (
            <button
              className="cwim-button"
              type="button"
              key={item.pane}
              data-room-pane={item.pane}
              onClick={() => {
                setShortcutDenied(false)
                setPane(item.pane)
              }}
              aria-pressed={activePane === item.pane}
            >
              {item.label}
              {item.pane === 'private' && unreadPrivate && (
                <span className="cwr-dm-unread" role="img" aria-label={t('rooms.dm.unread')} />
              )}
            </button>
          ))}
        </div>
      </header>
      <Feedback text={op.feedback} />
      <Feedback text={sync.feedback} />
      {privateRevoked && pane === 'private' && (
        <p className="cwim-error" role="status">
          {t('rooms.dm.notAllowed')}
        </p>
      )}
      {room.kind === 'voice' &&
        !room.archived &&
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
        <div className={group ? 'cwr-group-chat-slot' : undefined} hidden={activePane !== 'main'}>
          <Chat
            {...props}
            {...{ ownId, action }}
            searchOpen={group ? groupSearchOpen : undefined}
            onSearchOpenChange={group ? setGroupSearchOpen : undefined}
            onSearchDismiss={group ? () => groupSearchButton.current?.focus() : undefined}
            readVisible={props.readVisible && activePane === 'main'}
            onProfile={setProfileSource}
          />
        </div>
      )}
      {activePane === 'members' && (
        <MemberList {...{ room, ownId, t, action }} onProfile={setProfileSource} />
      )}
      {profile && (
        <MemberProfileCard
          profile={profile}
          t={t}
          onClose={() => setProfileSource(undefined)}
          openDirect={props.openDirect}
          openRoomDm={openPrivate}
        />
      )}
      {activePane === 'private' && (
        <section className="cwr-stack" aria-labelledby={`${heading}-private`}>
          <h4 id={`${heading}-private`} ref={privateHeading} tabIndex={-1}>
            {privateScope && canViewPrivateScope ? (
              <bdi>{privateName(privateScope)}</bdi>
            ) : (
              t('rooms.dm.tab')
            )}
          </h4>
          {privateScope && canViewPrivateScope ? (
            <>
              <p className="cwim-muted">
                <bdi>{privateAddress(privateScope)}</bdi>
              </p>
              <button
                type="button"
                className="cwim-button cwr-dm-back"
                onClick={() => {
                  focusPrivate.current = true
                  setPrivateScope(undefined)
                }}
              >
                {t('rooms.dm.back')}
              </button>
              {props.renderPrivateChat(privateScope, privateName(privateScope), props.readVisible)}
            </>
          ) : (
            <>
              {props.privateChatsFailed && (
                <p className="cwim-error" role="alert">
                  {t('rooms.dm.loadFailed')}
                </p>
              )}
              {props.privateChats.length ? (
                <ul className="cwr-list">
                  {props.privateChats.map((preview) => (
                    <li key={roomDmKey(preview)}>
                      <button
                        type="button"
                        className="cwr-nav-button"
                        onClick={() =>
                          openPrivate({
                            roomId: preview.roomId,
                            hostNodeId: preview.hostNodeId,
                            peerNodeId: preview.peerNodeId,
                            actorId: preview.actorId,
                          })
                        }
                      >
                        <span className="cwr-row">
                          <strong>
                            <bdi>{privateName(preview)}</bdi>
                          </strong>
                          <small>
                            <bdi>{privateAddress(preview)}</bdi>
                          </small>
                          {props.hasUnreadPrivateChat(preview) && (
                            <span
                              className="cwr-dm-unread"
                              role="img"
                              aria-label={t('rooms.dm.unread')}
                            />
                          )}
                          <time dateTime={preview.timestamp}>
                            {props.format(preview.timestamp)}
                          </time>
                        </span>
                        <small className="cwr-dm-preview" dir="auto">
                          {preview.text}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                !props.privateChatsFailed && (
                  <p className="cwim-muted">
                    {t(props.privateChatsBusy ? 'rooms.dm.loading' : 'rooms.dm.empty')}
                  </p>
                )
              )}
            </>
          )}
        </section>
      )}
      {activePane === 'manage' && <RoomSettings {...props} action={action} />}
      {activePane === 'invite' && <Invitation {...props} />}
      {activePane === 'extensions' && <Extensions {...{ room, t, action }} />}
    </section>
  )
}
