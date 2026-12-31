/*
 * The room's own views: creating one and the room detail with its panes.
 *
 * The shell supplies transport, drafts and the attachments slot; nothing here
 * reaches a host client or browser storage.
 */
import { roomClass } from './classes.js'
import { Button, HoverCard, Input, Select, Tag } from '../../primitives/index.js'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Members, Pin, Search, Topic } from '../../icons/index.js'
import { ConversationAvatar } from '../conversationList.js'
import type { RoomShortcut } from '../conversationActions.js'
import { roomKey, type RoomDrafts } from '../model.js'
import { Chat } from './chat.js'
import { EvictionNotice, useRetirementCountdown } from './eviction.js'
import { Invitation } from './inbox.js'
import { MemberProfileCard } from './memberProfileCard.js'
import {
  memberProfile,
  rosterNames,
  type DirectRecipient,
  type ProfileSource,
} from './memberProfile.js'
import {
  allowsRoomDm,
  canOpenRoomDm,
  roomDmKey,
  type RoomDmMessage,
  type RoomDmScope,
} from './roomDm.js'
import { Extensions, RoomSettings } from './settings.js'
import { MemberList, SpaceOverview } from './space.js'
import { Feedback, Label, RoomSection, useOperation } from './ui.js'
import {
  KINDS,
  keyOf,
  succeeded,
  targetOf,
  type FormatDate,
  type RoomKind,
  type RoomOutcome,
  type RoomView,
  type RoomsPanelProps,
} from './types.js'

export function CreateRoom({
  localActor,
  peers,
  t,
  call,
  open,
  reload,
  done,
  newRoomId,
  initialKind,
  parentSpace,
}: RoomsPanelProps & {
  open: (key: string, created?: { kind: RoomKind; parentSpaceKey?: string }) => void
  reload: () => void
  done: () => void
  newRoomId: () => string
  initialKind?: RoomKind
  parentSpace?: RoomView
}) {
  const childKinds = KINDS.filter((value) => value !== 'space')
  const availableKinds: readonly RoomKind[] = parentSpace ? childKinds : KINDS
  const defaultKind: RoomKind =
    initialKind && availableKinds.includes(initialKind) ? initialKind : 'group'
  const [name, setName] = useState('')
  const [kind, setKind] = useState<RoomKind>(defaultKind)
  const [host, setHost] = useState(localActor.nodeId)
  // Disabled peers keep their history but cannot host new rooms.
  const hosts = peers.filter(
    (peer) => peer.canHost === true && !('enabled' in peer && peer.enabled === false),
  )
  const hostNodeId = parentSpace
    ? parentSpace.host_node_id
    : hosts.some((peer) => peer.nodeId === host)
      ? host
      : localActor.nodeId
  const op = useOperation(t)
  const sectionTitle = parentSpace
    ? t('rooms.space.createChild')
    : defaultKind === 'space'
      ? t('conversations.createSpace')
      : t('rooms.create')
  return (
    <RoomSection title={sectionTitle}>
      <form
        className={roomClass('cwr-card cwr-stack')}
        onSubmit={(event) => {
          event.preventDefault()
          if (!name.trim()) return
          const roomId = newRoomId()
          void op.run(async (signal) => {
            const result = parentSpace
              ? await call<RoomOutcome>(
                  'roomAction',
                  {
                    ...targetOf(parentSpace),
                    action: 'space.room.create',
                    params: {
                      room_id: roomId,
                      kind: kind === 'space' ? 'group' : kind,
                      name: name.trim(),
                      access_tags: [],
                      tag_match_mode: 'any',
                    },
                  },
                  signal,
                )
              : await call<RoomOutcome>(
                  'createRoom',
                  { input: { name: name.trim(), kind, room_id: roomId }, hostNodeId },
                  signal,
                )
            if (!signal.aborted && succeeded(result)) {
              reload()
              open(`${hostNodeId}/${roomId}`, {
                kind: parentSpace && kind === 'space' ? 'group' : kind,
                parentSpaceKey: parentSpace ? roomKey(keyOf(parentSpace)) : undefined,
              })
              if (result.status !== 'pending') done()
              else setName('')
            }
            return result
          })
        }}
      >
        {parentSpace && (
          <p className={roomClass('cwim-muted')}>
            <bdi>{parentSpace.name}</bdi>
          </p>
        )}
        <Label title={t('rooms.name')}>
          <Input
            required
            value={name}
            maxLength={160}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Label>
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.kind')}>
            <Select
              value={kind}
              onChange={(nextValue) => setKind(nextValue as RoomKind)}
              options={[
                ...availableKinds.map((value) => ({
                  value: value,
                  label: t(`rooms.kind.${value}`),
                })),
              ]}
            />
          </Label>
          {!parentSpace && (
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
          )}
        </div>
        <div className={roomClass('cwr-row')}>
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
    newRoomId: () => string
    room: RoomView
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
    newRoomId,
    peers,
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
  const messageOp = useOperation(t, { successFeedback: false })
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
  const deadline =
    room.role === 'owner' && Number.isFinite(room.eviction_at) ? room.eviction_at : undefined
  const countdown = useRetirementCountdown(deadline)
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
    if (shortcut.pane === 'open' && compactChat) setPane('main')
    const focusFrame = requestAnimationFrame(() => {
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
  }, [shortcut, readVisible, showInvite, showPrivate, onShortcutHandled, compactChat])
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
  async function requestRoomAction(
    name: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const result = await call<RoomOutcome>(
      'roomAction',
      { ...target, action: name, params },
      signal,
    )
    if (!signal.aborted) reload()
    return result
  }
  function action(name: string, params: Record<string, unknown> = {}) {
    return op.run((signal) => requestRoomAction(name, params, signal))
  }
  function messageAction(name: string, params: Record<string, unknown> = {}) {
    return messageOp.run((signal) => requestRoomAction(name, params, signal))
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
      className={roomClass(compactChat ? 'cwr-stack cwr-chat-room' : 'cwr-stack')}
      aria-labelledby={heading}
    >
      <header
        className={roomClass(chatPane ? 'cwr-chat-header cwi-chat-header' : 'cwr-room-header')}
        data-cw-chat-header={chatPane ? '' : undefined}
      >
        <div className={roomClass('cwr-row cwr-header')}>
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
          <div className={roomClass(chatPane ? 'cwi-chat-heading' : 'cwr-row cwr-room-title')}>
            {chatPane ? (
              <div className={roomClass('cwi-chat-identity')}>
                <div className={roomClass('cwr-chat-title-row')}>
                  <span className={roomClass('cwr-chat-glyph')} aria-hidden="true">
                    {room.kind === 'channel' ? '📢' : <Topic />}
                  </span>
                  <h3 id={heading} ref={roomHeading} tabIndex={-1}>
                    <bdi title={title}>{title}</bdi>
                  </h3>
                  <Tag tone="muted">{t(`rooms.kind.${room.kind}`)}</Tag>
                </div>
                <p className={roomClass('cwim-muted cwr-chat-hostline')}>
                  {t('rooms.host')}:{' '}
                  <HoverCard content={<bdi>{room.host_node_id}</bdi>}>
                    {(trigger) => (
                      <Button
                        {...trigger}
                        variant="ghost"
                        size="sm"
                        className={roomClass('cwr-host-preview')}
                      >
                        <bdi>{hostLabel}</bdi>
                      </Button>
                    )}
                  </HoverCard>
                  <span className={roomClass('cwr-chat-members')}>
                    <Members />
                    {t('rooms.members', { count: room.member_count })}
                  </span>
                </p>
              </div>
            ) : (
              <>
                <ConversationAvatar kind={room.kind} title={title} id={keyOf(room)} size={36} />
                <div className={roomClass('cwr-room-name')}>
                  <h3 id={heading} ref={roomHeading} tabIndex={-1}>
                    <bdi>{title}</bdi>
                  </h3>
                  <p className={roomClass('cwim-muted')}>
                    {t(`rooms.kind.${room.kind}`)}
                    <span aria-hidden="true"> · </span>
                    {t('rooms.yourRole', { role: t(`rooms.role.${room.role}`) })}
                  </p>
                </div>
              </>
            )}
          </div>
          {chatPane ? (
            <div className={roomClass('cwi-chat-actions')}>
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
                  <span
                    className={roomClass('cwr-dm-unread')}
                    role="img"
                    aria-label={t('rooms.dm.unread')}
                  />
                </Button>
              )}
              <Button
                ref={searchButton}
                type="button"
                variant="ghost"
                size="sm"
                className={roomClass('cwr-icon-action')}
                aria-expanded={searchOpen}
                aria-label={t('rooms.search.title')}
                title={t('rooms.search.title')}
                onClick={() => setSearchOpen((open) => !open)}
              >
                <Search />
              </Button>
              <Button
                ref={detailsButton}
                type="button"
                variant="ghost"
                size="sm"
                className={roomClass('cwr-icon-action')}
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
                <Members />
              </Button>
            </div>
          ) : (
            syncButton
          )}
        </div>
        {!chatPane && (
          <p className={roomClass('cwim-muted cwr-room-identity')}>
            {t('rooms.host')}:{' '}
            <HoverCard content={<bdi>{room.host_node_id}</bdi>}>
              {(trigger) => (
                <Button
                  {...trigger}
                  variant="ghost"
                  size="sm"
                  className={roomClass('cwr-host-preview')}
                >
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
        {room.archived && (
          <p className={roomClass('cwim-muted')} role="status">
            {t('rooms.eviction.archived')}
          </p>
        )}
        {!room.reachable && (
          <p className={roomClass('cwim-muted')} role="status">
            {t('rooms.unreachable')}
          </p>
        )}
        {chatPane && room.announcement?.content && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={roomClass('cwr-chat-announcement')}
            aria-label={`${t('rooms.settings.announcement')}: ${room.announcement.content}`}
            onClick={() => {
              setSearchOpen(false)
              setPane('members')
              requestAnimationFrame(() => announcement.current?.focus())
            }}
          >
            <Pin />
            <bdi>{room.announcement.content}</bdi>
          </Button>
        )}
        {!chatPane && room.announcement?.content && (
          <aside
            ref={compactChat ? announcement : undefined}
            tabIndex={compactChat ? -1 : undefined}
            className={roomClass('cwr-card')}
          >
            <strong>{t('rooms.settings.announcement')}</strong>
            <p className={roomClass('cwr-text')} dir="auto">
              {room.announcement.content}
            </p>
          </aside>
        )}
        {shortcutDenied && (
          <p className={roomClass('cwim-muted')} role="status">
            {t('rooms.err.forbidden')}
          </p>
        )}
        <nav
          className={roomClass('cwr-room-tabs')}
          ref={roomTabs}
          hidden={chatPane}
          aria-labelledby={heading}
        >
          {(compactChat ? menu.filter((item) => item.pane !== 'main') : menu).map((item) => (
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
                <span
                  className={roomClass('cwr-dm-unread')}
                  role="img"
                  aria-label={t('rooms.dm.unread')}
                />
              )}
            </Button>
          ))}
        </nav>
      </header>
      <Feedback text={op.pending ? t('rooms.working') : op.feedback} />
      <Feedback text={sync.feedback} />
      <Feedback text={messageOp.feedback} />
      {room.kind === 'space' ? (
        activePane === 'main' && (
          <SpaceOverview
            {...{ room, rooms, select: open, t, action }}
            localNodeId={localActor.nodeId}
            format={props.format}
            newRoomId={newRoomId}
          />
        )
      ) : (
        <div
          className={roomClass(compactChat ? 'cwr-chat-slot' : undefined)}
          hidden={activePane !== 'main'}
        >
          <Chat
            {...props}
            {...{ ownId }}
            action={messageAction}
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
        <section className={roomClass('cwr-stack')} aria-labelledby={`${heading}-private`}>
          <h4 id={`${heading}-private`} ref={privateHeading} tabIndex={-1}>
            {t('rooms.dm.tab')}
          </h4>
          {props.privateChatsFailed && (
            <p className={roomClass('cwim-error')} role="alert">
              {t('rooms.dm.loadFailed')}
            </p>
          )}
          {props.privateChats.length ? (
            <ul className={roomClass('cwr-list')}>
              {props.privateChats.map((preview) => (
                <li key={roomDmKey(preview)}>
                  <Button
                    type="button"
                    variant="ghost"
                    className={roomClass('cwr-nav-button')}
                    onClick={() =>
                      openPrivate({
                        roomId: preview.roomId,
                        hostNodeId: preview.hostNodeId,
                        peerNodeId: preview.peerNodeId,
                        actorId: preview.actorId,
                      })
                    }
                  >
                    <span className={roomClass('cwr-row')}>
                      <strong>
                        <bdi>{privateName(preview)}</bdi>
                      </strong>
                      <small>
                        <bdi>{privateAddress(preview)}</bdi>
                      </small>
                      {props.hasUnreadPrivateChat(preview) && (
                        <span
                          className={roomClass('cwr-dm-unread')}
                          role="img"
                          aria-label={t('rooms.dm.unread')}
                        />
                      )}
                      <time dateTime={preview.timestamp}>{props.format(preview.timestamp)}</time>
                    </span>
                    <small className={roomClass('cwr-dm-preview')} dir="auto">
                      {preview.text}
                    </small>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            !props.privateChatsFailed && (
              <div className={roomClass('cwr-stack')}>
                <p className={roomClass('cwim-muted')}>
                  {t(props.privateChatsBusy ? 'rooms.dm.loading' : 'rooms.dm.empty')}
                </p>
                {!props.privateChatsBusy && (
                  <Button
                    type="button"
                    className={roomClass('cwr-dm-back')}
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
