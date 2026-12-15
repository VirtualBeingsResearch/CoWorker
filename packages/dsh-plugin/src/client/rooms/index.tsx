import { Button, HoverCard, Input, Select } from '@coworker/ui/primitives'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { MembersIcon, PinIcon, SearchIcon, TopicIcon } from '../design/icons.js'
import { ConversationAvatar } from '@coworker/ui/im'
import type { RoomDrafts } from '../conversations.js'
import type { RoomShortcut } from '@coworker/ui/im'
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

export { Inbox }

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
          <Input
            required
            value={name}
            maxLength={160}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Label>
        <div className="cwr-grid">
          <Label title={t('rooms.kind')}>
            <Select
              value={kind}
              onChange={(nextValue) => setKind(nextValue as RoomKind)}
              options={[
                ...KINDS.map((value) => ({ value: value, label: t(`rooms.kind.${value}`) })),
              ]}
            />
          </Label>
          <Label title={t('rooms.host')}>
            <Select
              value={hostNodeId}
              onChange={(nextValue) => setHost(nextValue)}
              options={[
                { value: localActor.nodeId, label: t('rooms.local') },
                ...hosts.map((peer) => ({
                  value: peer.nodeId,
                  label: peer.name ? `${peer.name} · ${peer.nodeId}` : peer.nodeId,
                })),
              ]}
            />
          </Label>
        </div>
        <div className="cwr-row">
          <Button type="submit" variant="primary" disabled={op.pending || !name.trim()}>
            {t(op.pending ? 'rooms.working' : 'rooms.create')}
          </Button>
          <Button type="button" disabled={op.pending} onClick={done}>
            {t('rooms.cancel')}
          </Button>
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
    shortcut?: { pane: RoomShortcut }
    onShortcutHandled: (shortcut: NonNullable<DetailProps['shortcut']>) => void
    rooms: RoomView[]
    open: (key: string) => void
    alias: string
    setAlias: (alias: string) => void
    infoOpen: boolean
    onToggleInfo: () => void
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
    openRoomDm: (scope: RoomDmScope) => void
  }
type Pane = 'main' | 'members' | 'manage' | 'invite' | 'extensions' | 'private'
export function RoomDetail(props: DetailProps) {
  const {
    room,
    rooms,
    open,
    t,
    alias,
    call,
    localActor,
    reload,
    renderVoice,
    peers,
    inboxOpen,
    infoOpen,
    onToggleInfo,
  } = props
  const heading = useId()
  const [pane, setPane] = useState<Pane>('main')
  const [searchOpen, setSearchOpen] = useState(false)
  const compactChat = room.kind === 'group' || room.kind === 'channel'
  const detailsButton = useRef<HTMLButtonElement>(null)
  const wasInfoOpen = useRef(infoOpen)
  useEffect(() => {
    // Closing the info panel (from inside it or by opening a secondary pane)
    // hands focus back to its trigger.
    if (wasInfoOpen.current && !infoOpen) detailsButton.current?.focus()
    wasInfoOpen.current = infoOpen
  }, [infoOpen])
  const searchButton = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const announcement = useRef<HTMLElement>(null)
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
  const privateHeading = useRef<HTMLHeadingElement>(null)
  const roomHeading = useRef<HTMLHeadingElement>(null)
  const roomTabs = useRef<HTMLElement>(null)
  const roomHeader = useRef<HTMLElement>(null)
  const migrationHost = useRef<HTMLInputElement>(null)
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
    const denied =
      (shortcut.pane === 'invite' && !showInvite) || (shortcut.pane === 'private' && !showPrivate)
    setShortcutDenied(denied)
    if (
      (shortcut.pane === 'manage' ||
        shortcut.pane === 'invite' ||
        shortcut.pane === 'private' ||
        shortcut.pane === 'members') &&
      !denied
    )
      setPane(shortcut.pane)
    if (shortcut.pane === 'migration')
      setPane(compactChat || deadline === undefined ? 'manage' : 'main')
    if (shortcut.pane === 'open' && compactChat) setPane('main')
    const focusFrame = requestAnimationFrame(() => {
      if (shortcut.pane === 'migration') {
        const form = roomHeader.current?.querySelector<HTMLDetailsElement>('[data-room-migration]')
        if (form) form.open = true
        const field = migrationHost.current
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
  }, [shortcut, readVisible, showInvite, showPrivate, onShortcutHandled, deadline, compactChat])
  const privateNames = useMemo(() => rosterNames(room), [room])
  const privateAddress = ({ actorId, peerNodeId }: RoomDmScope) => `${actorId}@${peerNodeId}`
  const privateName = (scope: RoomDmScope) =>
    privateNames.get(privateAddress(scope)) ?? scope.actorId
  const unreadPrivate = props.privateChats.some(props.hasUnreadPrivateChat)
  function openPrivate(scope: RoomDmScope) {
    if (canOpenRoomDm(room, scope, ownId)) props.openRoomDm(scope)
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
  const voiceRoom = room.kind === 'voice'
  const [voiceTextOpen, setVoiceTextOpen] = useState(false)
  const voiceTextRef = useRef<HTMLDivElement>(null)
  const chatPane = compactChat && activePane === 'main'
  const syncButton = (
    <Button
      type="button"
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
    </Button>
  )
  return (
    <section
      className={
        voiceRoom && !room.archived
          ? 'cwr-stack cwr-voice-room'
          : compactChat
            ? 'cwr-stack cwr-chat-room'
            : 'cwr-stack'
      }
      aria-labelledby={heading}
    >
      <header
        className={chatPane ? 'cwr-chat-header cwi-chat-header' : 'cwr-room-header'}
        ref={roomHeader}
      >
        <div className="cwr-row cwr-header">
          {compactChat && !chatPane && (
            <Button
              ref={backButton}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setPane('main')
                requestAnimationFrame(() => detailsButton.current?.focus())
              }}
            >
              <span aria-hidden="true">‹ </span>
              {t(room.kind === 'channel' ? 'rooms.chat.backToPosts' : 'rooms.chat.backToChat')}
            </Button>
          )}
          <div className={chatPane ? 'cwi-chat-heading' : 'cwr-row cwr-room-title'}>
            {chatPane ? (
              <div className="cwi-chat-identity">
                <div className="cwr-chat-title-row">
                  <span className="cwr-chat-glyph" aria-hidden="true">
                    {room.kind === 'channel' ? '📢' : <TopicIcon />}
                  </span>
                  <h3 id={heading} ref={roomHeading} tabIndex={-1}>
                    <bdi title={title}>{title}</bdi>
                  </h3>
                  <span className="cwr-kind-pill">{t(`rooms.kind.${room.kind}`)}</span>
                </div>
                <p className="cwim-muted cwr-chat-hostline">
                  {t('rooms.host')}:{' '}
                  <HoverCard content={<bdi>{room.host_node_id}</bdi>}>
                    {(trigger) => (
                      <Button {...trigger} variant="ghost" size="sm" className="cwr-host-preview">
                        <bdi>{hostLabel}</bdi>
                      </Button>
                    )}
                  </HoverCard>
                  <span className="cwr-chat-members">
                    <MembersIcon />
                    {t('rooms.members', { count: room.member_count })}
                  </span>
                </p>
              </div>
            ) : (
              <>
                <ConversationAvatar kind={room.kind} title={title} />
                <div className="cwr-room-name">
                  <h3 id={heading} ref={roomHeading} tabIndex={-1}>
                    <bdi>{title}</bdi>
                  </h3>
                  <p className="cwim-muted">
                    {t(`rooms.kind.${room.kind}`)}
                    <span aria-hidden="true"> · </span>
                    {t('rooms.yourRole', { role: t(`rooms.role.${room.role}`) })}
                  </p>
                </div>
              </>
            )}
          </div>
          {chatPane ? (
            <div className="cwi-chat-actions">
              {unreadPrivate && showPrivate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPane('private')
                    requestAnimationFrame(() => privateHeading.current?.focus())
                  }}
                >
                  {t('rooms.dm.tab')}
                  <span className="cwr-dm-unread" role="img" aria-label={t('rooms.dm.unread')} />
                </Button>
              )}
              <Button
                ref={searchButton}
                type="button"
                variant="ghost"
                size="sm"
                className="cwr-icon-action"
                aria-expanded={searchOpen}
                aria-label={t('rooms.search.title')}
                title={t('rooms.search.title')}
                onClick={() => setSearchOpen((open) => !open)}
              >
                <SearchIcon />
              </Button>
              <Button
                ref={detailsButton}
                type="button"
                variant="ghost"
                size="sm"
                className="cwr-icon-action"
                aria-expanded={infoOpen}
                aria-label={t(
                  room.kind === 'channel' ? 'rooms.chat.channelDetails' : 'rooms.chat.details',
                )}
                title={t(
                  room.kind === 'channel' ? 'rooms.chat.channelDetails' : 'rooms.chat.details',
                )}
                onClick={() => {
                  setSearchOpen(false)
                  onToggleInfo()
                }}
              >
                <MembersIcon />
              </Button>
            </div>
          ) : (
            syncButton
          )}
        </div>
        {!chatPane && (
          <p className="cwim-muted cwr-room-identity">
            {t('rooms.host')}:{' '}
            <HoverCard content={<bdi>{room.host_node_id}</bdi>}>
              {(trigger) => (
                <Button {...trigger} variant="ghost" size="sm" className="cwr-host-preview">
                  <bdi>{hostLabel}</bdi>
                </Button>
              )}
            </HoverCard>
            <span aria-hidden="true"> · </span>
            {t('rooms.owner')}: <bdi>{room.owner_member_id}</bdi>
          </p>
        )}
        {deadline !== undefined && (!compactChat || !chatPane || !room.archived) && (
          <EvictionNotice {...{ deadline, countdown, t }} format={props.format} />
        )}
        {chatPane && countdown && canMigrate && destinations.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="cwr-chat-migrate"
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
          </Button>
        )}
        {canMigrate && (
          <div
            hidden={compactChat ? activePane !== 'manage' : !countdown && activePane !== 'manage'}
          >
            {destinations.length > 0 ? (
              <Migration
                hostRef={migrationHost}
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
        {chatPane && room.announcement?.content && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="cwr-chat-announcement"
            aria-label={`${t('rooms.settings.announcement')}: ${room.announcement.content}`}
            onClick={() => {
              setSearchOpen(false)
              setPane('members')
              requestAnimationFrame(() => announcement.current?.focus())
            }}
          >
            <PinIcon />
            <bdi>{room.announcement.content}</bdi>
          </Button>
        )}
        {!chatPane && room.announcement?.content && (
          <aside
            ref={compactChat ? announcement : undefined}
            tabIndex={compactChat ? -1 : undefined}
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
        <nav className="cwr-room-tabs" ref={roomTabs} hidden={chatPane} aria-labelledby={heading}>
          {(compactChat || (voiceRoom && !room.archived)
            ? menu.filter((item) => item.pane !== 'main')
            : menu
          ).map((item) => (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              key={item.pane}
              data-room-pane={item.pane}
              onClick={() => {
                setShortcutDenied(false)
                setPane(item.pane)
              }}
              aria-current={activePane === item.pane ? 'page' : undefined}
            >
              {item.label}
              {item.pane === 'private' && unreadPrivate && (
                <span className="cwr-dm-unread" role="img" aria-label={t('rooms.dm.unread')} />
              )}
            </Button>
          ))}
        </nav>
      </header>
      <Feedback text={op.pending ? t('rooms.working') : op.feedback} />
      <Feedback text={sync.feedback} />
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
            hidden: inboxOpen || activePane !== 'main' || !voiceTextOpen,
            messages: voiceMessages,
            openText: () => {
              setPane('main')
              setVoiceTextOpen(true)
              open(keyOf(room))
              requestAnimationFrame(() => voiceTextRef.current?.focus())
            },
            closeText: () => setVoiceTextOpen(false),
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
        <div
          className={compactChat ? 'cwr-chat-slot' : voiceRoom ? 'cwr-voice-text-slot' : undefined}
          ref={voiceRoom ? voiceTextRef : undefined}
          tabIndex={voiceRoom ? -1 : undefined}
          hidden={activePane !== 'main' || (voiceRoom && !room.archived && !voiceTextOpen)}
        >
          <Chat
            {...props}
            {...{ ownId, action }}
            searchOpen={compactChat ? searchOpen : undefined}
            onSearchOpenChange={compactChat ? setSearchOpen : undefined}
            onSearchDismiss={compactChat ? () => searchButton.current?.focus() : undefined}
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
            {t('rooms.dm.tab')}
          </h4>
          {props.privateChatsFailed && (
            <p className="cwim-error" role="alert">
              {t('rooms.dm.loadFailed')}
            </p>
          )}
          {props.privateChats.length ? (
            <ul className="cwr-list">
              {props.privateChats.map((preview) => (
                <li key={roomDmKey(preview)}>
                  <Button
                    type="button"
                    variant="ghost"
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
                      <time dateTime={preview.timestamp}>{props.format(preview.timestamp)}</time>
                    </span>
                    <small className="cwr-dm-preview" dir="auto">
                      {preview.text}
                    </small>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            !props.privateChatsFailed && (
              <div className="cwr-stack">
                <p className="cwim-muted">
                  {t(props.privateChatsBusy ? 'rooms.dm.loading' : 'rooms.dm.empty')}
                </p>
                {!props.privateChatsBusy && (
                  <Button
                    type="button"
                    className="cwr-dm-back"
                    onClick={() => {
                      setPane('members')
                      requestAnimationFrame(() =>
                        roomTabs.current
                          ?.querySelector<HTMLButtonElement>('[data-room-pane="members"]')
                          ?.focus(),
                      )
                    }}
                  >
                    {t('rooms.dm.browseMembers')}
                  </Button>
                )}
              </div>
            )
          )}
        </section>
      )}
      {activePane === 'manage' && <RoomSettings {...props} action={action} />}
      {activePane === 'invite' && <Invitation {...props} />}
      {activePane === 'extensions' && <Extensions {...{ room, t, action }} />}
    </section>
  )
}
