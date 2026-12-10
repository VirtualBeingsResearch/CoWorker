import {
  ChatComposer,
  ChatMessageText,
  MasterDetailLayout,
  MasterDetailPane,
  TimelineFeed,
} from '@coworker/ui/patterns'
import { Button, Textarea, ToastProvider, useToast } from '@coworker/ui/primitives'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react'
import { PortalProvider } from '@coworker/ui/portal'
import '@coworker/ui/theme/dsh-host.css'
import layout from './styles.module.css'
import roomsLayout from './rooms/styles.module.css'
import conversationLayout from './conversationLayout.module.css'
import conversationListLayout from './conversationListStyles.module.css'
import voiceLayout from './voice/styles.module.css'
import workbenchLayout from './workbench/styles.module.css'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import {
  createImApi,
  errorCode,
  type ConnectionRpc,
  type ErrorCode,
  type HumanImIdentity,
  type HumanImMessage,
  type HumanImPeer,
  type ImApi,
} from './api.js'
import { pairingInput } from './pairingInput.js'
import {
  CreateRoom,
  Inbox,
  RoomDetail,
  roomEn,
  roomZh,
  useRoomAliases,
  useRoomDateFormat,
  useRoomDirectory,
  type RoomsPanelProps,
} from './rooms/index.js'
import { RoomInfoPanel } from './rooms/infoPanel.js'
import {
  keyOf,
  type MigrationAttempt,
  type RoomAction,
  type RoomOutcome,
} from './rooms/types.js'
import { projectInbox } from './inboxProjection.js'
import { SpaceAccessBanner } from './rooms/inbox.js'
import { useRoomNoticeExposure, type AcknowledgeInbox } from './useRoomNoticeExposure.js'
import { conversationLocale } from './conversationLocale.js'
import { ConversationAvatar, ConversationList, type SecondaryPane } from './conversationList.js'
import {
  conversationRows,
  dmKey,
  isRoomConversation,
  resolveConversation,
  roomKey,
  type ConversationRow,
} from './conversations.js'
import type { ConversationActions, RoomShortcut } from './conversationActions.js'
import { useConversationPreferences } from './useConversationPreferences.js'
import { useLocalRead } from './useLocalRead.js'
import { hasUnreadDm } from './localRead.js'
import {
  allowsRoomDm,
  canOpenRoomDm,
  projectRoomDmThreads,
  roomDmKey,
  ROOM_DM_MAX_BYTES,
  type RoomDmMessage,
  type RoomDmScope,
} from './roomDm.js'
import { useMessageExposure } from './messageExposure.js'
import { useStickyMessageScroll } from './useStickyMessageScroll.js'
import { VoiceCallBar, VoiceRoomRoster, type VoiceApi } from './voice/index.js'
import { VoiceSessions } from './voice/sessions.js'
import { ConnectedVoiceRoom } from './voiceNetwork.js'
import { WorkbenchPanel, createWorkbenchApi } from './workbench/index.js'
import { RelayPanel } from './relay.js'
import { PeerRoutes } from './peerRoutes.js'
import { IdentityBackupPanel } from './identityBackup.js'
import { extensionLocale } from './extensionLocale.js'
import { HostedRoomsPanel } from './hostedRooms.js'
import { hostedRoomsLocale } from './hostedRoomsLocale.js'
import { RoomAttachments, uploadRoomAttachment } from './attachments.js'

const NS = 'coworker.im'
const PANEL = 'coworker-im'
const BUNDLE = '@virtualbeings/dsh-plugin-coworker-im'
type SettingsDestination = 'pairing' | 'workbench'
const POLL_MS = 5_000
const emptyDrafts = new Map<string, string>()
const voiceApiFor = (api: ImApi): VoiceApi => ({
  setVoicePresence: (roomId, hostNodeId, input, signal) =>
    api.invoke('setVoicePresence', { roomId, hostNodeId, input }, signal),
  sendVoiceSignal: (roomId, hostNodeId, input, signal) =>
    api.invoke('sendVoiceSignal', { roomId, hostNodeId, input }, signal),
  pollRoomVoice: (roomId, hostNodeId, cursor, signal) =>
    api.invoke('pollRoomVoice', { roomId, hostNodeId, cursor }, signal),
})
const MAX_MESSAGE_BYTES = 8 * 1024
const MAX_MESSAGE_LENGTH = 8_000
const encoder = new TextEncoder()

export type Translate = (key: string, args?: Record<string, string | number>) => string
type PageProps = { t: Translate }
type IconProps = { size: number; active: boolean }

interface ClientContext {
  connection: { rpc: ConnectionRpc }
  layout: { selectPanel(id: string): void }
  locale: {
    register(
      namespace: string,
      dictionaries: { en: Record<string, string>; zh: Record<string, string> },
    ): () => void
    bind(namespace: string): Translate
    getLocale(): { active: string }
  }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register(
      options: { name: 'main'; key: string; locale: string },
      component: (props: PageProps) => React.JSX.Element,
    ): () => void
    register(
      options: { name: 'sidebar.panellist'; id: string; order: number; label: () => string },
      component: (props: IconProps) => React.JSX.Element,
    ): () => void
    register(
      options: { name: 'plugins.bundle.config'; key: string; locale: string },
      component: (props: PageProps & { view: 'page' | 'summary' }) => React.JSX.Element | null,
    ): () => void
  }
  effect(register: () => () => void, label: string): void
}

declare const __COWORKER_UI_CSS__: string

function CoworkerUi({ children, slot }: { children: ReactNode; slot: 'main' | 'settings' }) {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const scopes =
    slot === 'main'
      ? `${layout.scope} ${roomsLayout.scope} ${conversationLayout.scope} ${conversationListLayout.scope} ${voiceLayout.scope} ${workbenchLayout.scope}`
      : layout.scope
  return (
    <div data-cw-theme="dsh" data-cw-slot={slot} className={`cw-ui-root ${scopes}`}>
      <style>{__COWORKER_UI_CSS__}</style>
      <PortalProvider container={portal}>
        <ToastProvider>{children}</ToastProvider>
      </PortalProvider>
      <div ref={setPortal} className="cw-portal-root" />
    </div>
  )
}

export const inject = ['slots', 'connection', 'locale', 'layout']

export function apply(ctx: ClientContext): void {
  const api = createImApi(ctx.connection.rpc)
  const workbenchApi = createWorkbenchApi(api.invoke)
  ctx.effect(
    () =>
      ctx.locale.register(NS, {
        en: {
          ...en.ui,
          ...extensionLocale(0),
          ...roomEn,
          ...conversationLocale(0),
          ...hostedRoomsLocale(0),
        },
        zh: {
          ...zh.ui,
          ...extensionLocale(1),
          ...roomZh,
          ...conversationLocale(1),
          ...hostedRoomsLocale(1),
        },
      }),
    'coworker-im: locale',
  )
  const t = ctx.locale.bind(NS)
  // The bundle detail and Coworker are separate main panels. Carry only the next destination.
  let nextSettings: SettingsDestination | undefined
  function Main({ t: translate }: PageProps) {
    const [initialPane] = useState(() => nextSettings)
    useEffect(() => {
      nextSettings = undefined
    }, [])
    return (
      <ImPage
        api={api}
        workbenchApi={workbenchApi}
        t={translate}
        locale={ctx.locale.getLocale().active}
        initialPane={initialPane}
      />
    )
  }
  function BundleSettings({ t: translate, view }: PageProps & { view: 'page' | 'summary' }) {
    const [navigationFailed, setNavigationFailed] = useState(false)
    if (view !== 'page') return null
    function open(destination: SettingsDestination) {
      nextSettings = destination
      try {
        ctx.layout.selectPanel(PANEL)
      } catch {
        nextSettings = undefined
        setNavigationFailed(true)
      }
    }
    return (
      <div className="cwim cwim-bundle-settings">
        <p className="cwim-muted">{translate('settings.description')}</p>
        <div className="cwim-button-group">
          <Button onClick={() => open('pairing')}>{translate('nav.pairing')}</Button>
          <Button onClick={() => open('workbench')}>{translate('nav.workbench')}</Button>
        </div>
        {navigationFailed && (
          <p className="cwim-error" role="alert">
            {translate('settings.navigationFailed')}
          </p>
        )}
      </div>
    )
  }
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, (props) => (
      <CoworkerUi slot="main">
        <Main {...props} />
      </CoworkerUi>
    )),
  )
  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register({ name: 'plugins.bundle.config', key: BUNDLE, locale: NS }, (props) =>
      props.view === 'page' ? (
        <CoworkerUi slot="settings">
          <BundleSettings {...props} />
        </CoworkerUi>
      ) : null,
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL, order: 40, label: () => t('title') },
      PanelIcon,
    ),
  )
}

function PanelIcon({ size, active }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        fill={active ? 'currentColor' : 'none'}
        fillOpacity=".15"
        d="M15 14H9l-4 3v-3a3 3 0 0 1-2-3V6a3 3 0 0 1 3-3h9a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3Z"
      />
      <path d="M13 18h4l4 3v-4a3 3 0 0 0 1-2v-4a3 3 0 0 0-1-2M7 8.5h7" />
    </svg>
  )
}

function useOwnedSignal() {
  const scope = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => {
      scope.current = null
      controller.abort()
    }
  }, [])
  return scope
}

function useRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  refresh: number,
  options: { poll?: boolean; paused?: boolean } = {},
) {
  const { poll = false, paused = false } = options
  const [data, setData] = useState<T>()
  const [error, setError] = useState<ErrorCode>()
  const [busy, setBusy] = useState(!paused)
  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    function schedule() {
      if (poll && document.visibilityState !== 'hidden')
        timer = setTimeout(() => void read(false), POLL_MS)
    }
    async function read(showBusy: boolean) {
      if (signal.aborted || running || (poll && document.visibilityState === 'hidden')) return
      running = true
      if (showBusy) setBusy(true)
      try {
        const next = await load(signal)
        if (!signal.aborted) {
          setData(next)
          setError(undefined)
        }
      } catch (failure) {
        if (!signal.aborted) setError(errorCode(failure))
      } finally {
        running = false
        if (!signal.aborted) {
          setBusy(false)
          schedule()
        }
      }
    }
    function visibilityChanged() {
      clearTimeout(timer)
      if (document.visibilityState !== 'hidden') void read(false)
    }
    if (poll) document.addEventListener('visibilitychange', visibilityChanged, { signal })
    void read(true)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [load, refresh, poll, paused])
  return { data, setData, error, busy }
}

function ImPage({
  api,
  workbenchApi,
  t,
  locale,
  initialPane,
}: {
  api: ImApi
  workbenchApi: ReturnType<typeof createWorkbenchApi>
  t: Translate
  locale: string
  initialPane?: SettingsDestination | undefined
}) {
  const [refresh, setRefresh] = useState(0)
  const [secondary, setSecondary] = useState<SecondaryPane | 'chat' | undefined>(initialPane)
  const snapshot = useRead(api.snapshot, refresh, { poll: true })
  const reviewCount = useRead(workbenchApi.reviewCount, refresh, { poll: true })
  const pendingReviews = reviewCount.error ? 0 : (reviewCount.data ?? 0)
  const reloadPeers = () => setRefresh((version) => version + 1)
  return (
    <>
      {snapshot.data ? (
        <ImWorkspace
          key={snapshot.data.local.nodeId}
          {...{
            api,
            workbenchApi,
            t,
            locale,
            refresh,
            snapshot,
            reloadPeers,
            secondary,
            setSecondary,
            pendingReviews,
          }}
          identity={snapshot.data.local}
          peers={snapshot.data.peers}
        />
      ) : (
        <section className="cwim" aria-label={t('title')}>
          <div className="cwim-page">
            <header className="cwim-topbar">
              <h1>{t('conversations.title')}</h1>
              <div className="cwi-actions" aria-label={t('conversations.tools')}>
                {snapshot.error && (
                  <Button
                    onClick={() => setSecondary('chat')}
                    aria-pressed={secondary !== 'workbench'}
                  >
                    {t('conversations.title')}
                  </Button>
                )}
                <Button
                  onClick={() => setSecondary('workbench')}
                  aria-pressed={secondary === 'workbench'}
                >
                  {pendingReviews
                    ? t('workbench.commands.reviewCount', { count: pendingReviews })
                    : t('nav.workbench')}
                </Button>
                <Button disabled={snapshot.busy} onClick={reloadPeers}>
                  {t('refresh')}
                </Button>
              </div>
            </header>
            {secondary === 'workbench' ? (
              <WorkbenchPanel api={workbenchApi} t={t} locale={locale} />
            ) : snapshot.error ? (
              <>
                <p className="cwim-error" role="alert">
                  {t('refreshFailed', { reason: t(`error.${snapshot.error}`) })}
                </p>
                <IdentityBackupPanel api={api} t={t} restore onRestored={reloadPeers} />
              </>
            ) : (
              <p className="cwim-muted" role="status">
                {t('loading')}
              </p>
            )}
          </div>
        </section>
      )}
    </>
  )
}

function ImWorkspace({
  api,
  workbenchApi,
  t,
  locale,
  identity,
  peers,
  refresh,
  snapshot,
  reloadPeers,
  secondary,
  setSecondary,
  pendingReviews,
}: {
  api: ImApi
  workbenchApi: ReturnType<typeof createWorkbenchApi>
  pendingReviews: number
  t: Translate
  locale: string
  identity: HumanImIdentity
  peers: HumanImPeer[]
  refresh: number
  snapshot: ReturnType<typeof useRead<Awaited<ReturnType<ImApi['snapshot']>>>>
  reloadPeers: () => void
  secondary: SecondaryPane | 'chat' | undefined
  setSecondary: (pane: SecondaryPane | 'chat') => void
}) {
  const [query, setQuery] = useState('')
  const notify = useToast()
  const [selection, setSelection] = useState('')
  const [mobileView, setMobileView] = useState<'list' | 'detail'>(() =>
    secondary && secondary !== 'chat' ? 'detail' : 'list',
  )
  const [drafts, setDrafts] = useState(emptyDrafts)
  const [migrationAttempts, setMigrationAttempts] = useState(
    () => new Map<string, MigrationAttempt>(),
  )
  const [sendStates, setSendStates] = useState(
    () => new Map<string, { sending: boolean; error?: ErrorCode }>(),
  )
  const sendingConversations = useRef(new Set<string>())
  const searchRef = useRef<HTMLInputElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const returningToList = useRef(false)
  const scope = useOwnedSignal()
  const format = useRoomDateFormat(locale)
  const directory = useRoomDirectory(api.invoke)
  const { rooms, invites, inbox } = directory.data
  const refreshRooms = directory.refresh
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(() => new Set())
  const roomNoticeSurface = useRef<HTMLDivElement>(null)
  const inboxProjection = useMemo(
    () => projectInbox({ events: inbox, invites, rooms, acknowledged }),
    [inbox, invites, rooms, acknowledged],
  )
  const acknowledgeInbox = useCallback<AcknowledgeInbox>(
    async (ids, signal) => {
      if (!ids.length) return { status: 'accepted' }
      const results = await Promise.allSettled(
        ids.map((id) => api.invoke('readRoomInbox', { id }, signal)),
      )
      const read = ids.filter((_, index) => results[index]?.status === 'fulfilled')
      if (!signal.aborted && read.length) {
        setAcknowledged((previous) => new Set([...previous, ...read]))
        refreshRooms()
      }
      return { status: read.length === ids.length ? 'accepted' : 'rejected' }
    },
    [api, refreshRooms],
  )
  useEffect(() => {
    if (!inbox.length && directory.loading) return
    const unconfirmed = new Set(inbox.filter((event) => !event.read).map((event) => event.id))
    setAcknowledged((previous) => {
      const next = new Set([...previous].filter((id) => unconfirmed.has(id)))
      return next.size === previous.size ? previous : next
    })
  }, [inbox, directory.loading])
  const { aliases, setAlias } = useRoomAliases(identity.nodeId)
  const {
    preferences,
    setAlias: setDirectAlias,
    setPinned,
    setMuted,
  } = useConversationPreferences(identity.nodeId)
  const [roomShortcut, setRoomShortcut] = useState<{ key: string; pane: RoomShortcut }>()
  const clearRoomShortcut = useCallback((shortcut: { pane: RoomShortcut }) => {
    setRoomShortcut((current) => (current === shortcut ? undefined : current))
  }, [])
  const preview = useRead(api.chatPreviews, refresh, { poll: true, paused: peers.length === 0 })
  const {
    state: localRead,
    receiveDms,
    receiveRoomDmPreviews,
    readMessage,
    readConversations,
  } = useLocalRead(identity.nodeId)
  const roomDmPreview = useRead(api.roomDmPreviews, refresh, {
    poll: true,
    paused: !rooms.some(allowsRoomDm),
  })
  const roomDms = useMemo(
    () => projectRoomDmThreads(roomDmPreview.data, rooms, `${identity.actorId}@${identity.nodeId}`),
    [roomDmPreview.data, rooms, identity.actorId, identity.nodeId],
  )
  const [openedRoomDms, setOpenedRoomDms] = useState<ReadonlyMap<string, RoomDmScope>>(
    () => new Map(),
  )
  const validRoomDm = (target: RoomDmScope) =>
    rooms.some((room) => canOpenRoomDm(room, target, `${identity.actorId}@${identity.nodeId}`))
  const removedPrivateChat = openedRoomDms.get(selection)
  const privateChatUnavailable =
    !directory.loading && removedPrivateChat && !validRoomDm(removedPrivateChat)
  const hasUnreadPrivateChat = (message: RoomDmMessage) =>
    hasUnreadDm(localRead, roomDmKey(message), message)
  const unreadPrivateRooms = useMemo(() => {
    const unread = new Set<string>()
    for (const [key, threads] of roomDms.threads) {
      if (threads.some((message) => hasUnreadDm(localRead, roomDmKey(message), message)))
        unread.add(key)
    }
    return unread
  }, [roomDms.threads, localRead])
  useEffect(() => {
    if (roomDms.inbound.length) receiveRoomDmPreviews(roomDms.inbound)
  }, [roomDms.inbound, receiveRoomDmPreviews])
  const inbound = preview.data?.inbound
  useEffect(() => {
    if (inbound) receiveDms(inbound)
  }, [inbound, receiveDms])
  const [voiceSessions] = useState(() => new VoiceSessions())
  const activeVoice = useSyncExternalStore(voiceSessions.subscribe, voiceSessions.getActive)
  const activeRoom =
    activeVoice?.memberId === `${identity.actorId}@${identity.nodeId}`
      ? rooms.find(
          (room) =>
            room.kind === 'voice' &&
            !room.archived &&
            room.room_id === activeVoice.call.roomId &&
            room.host_node_id === activeVoice.call.hostNodeId,
        )
      : undefined
  const voiceKey = activeRoom && roomKey(keyOf(activeRoom))
  const canSpeakInCall = Boolean(
    activeRoom && (activeRoom.voice_speak_policy === 'all' || activeRoom.role !== 'member'),
  )
  useEffect(() => {
    const leave = () => voiceSessions.leave()
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [voiceSessions])
  useEffect(() => {
    if (!activeVoice) return
    // Synchronize room membership with the live media session.
    if (voiceKey) activeVoice.call.setSpeakPermission(canSpeakInCall)
    else voiceSessions.leave(activeVoice)
  }, [activeVoice, voiceKey, canSpeakInCall, voiceSessions])
  const [sendingRooms, setSendingRooms] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [infoOpen, setInfoOpen] = useState(false)
  const toggleInfo = useCallback(() => setInfoOpen((open) => !open), [])
  const voiceApi = useMemo(() => voiceApiFor(api), [api])
  const roomProps: RoomsPanelProps = {
    call: api.invoke,
    localActor: identity,
    peers,
    t,
    locale,
    renderVoice: (props) => (
      <ConnectedVoiceRoom
        {...props}
        api={voiceApi}
        connection={api}
        t={t}
        sessions={voiceSessions}
        onCallFailure={(message) => notify({ message })}
      />
    ),
    renderAttachments: (props) => <RoomAttachments {...props} t={t} />,
    uploadAttachment: uploadRoomAttachment,
  }
  const rows = useMemo(
    () =>
      conversationRows({
        peers,
        rooms,
        previews: preview.data?.latest ?? [],
        roomDmMessages: roomDms.threads,
        openedRoomDms: [...openedRoomDms.values()],
        localRead,
        unreadPrivateRooms,
        roomNoticeIds: inboxProjection.roomNoticeIds,
        aliases,
        preferences,
        drafts,
        nodeId: identity.nodeId,
        t,
        locale,
      }),
    [
      peers,
      rooms,
      preview.data?.latest,
      roomDms.threads,
      openedRoomDms,
      localRead,
      unreadPrivateRooms,
      inboxProjection.roomNoticeIds,
      aliases,
      preferences,
      drafts,
      identity.nodeId,
      t,
      locale,
    ],
  )
  const selected = useMemo(
    () => resolveConversation(rows, selection, inbox),
    [rows, selection, inbox],
  )
  const selectedKey = selected?.key ?? selection
  const onboarding = !directory.loading && !directory.failed && !rows.length && !peers.length
  const pane =
    secondary === 'chat' ? undefined : (secondary ?? (onboarding ? 'pairing' : undefined))
  const exposedRoom = !pane && selected && isRoomConversation(selected) ? keyOf(selected.room) : ''
  const roomNoticeIds = inboxProjection.exposureNoticeIds.get(exposedRoom)
  useRoomNoticeExposure(roomNoticeSurface, exposedRoom, roomNoticeIds, acknowledgeInbox)
  const { inboxCount } = inboxProjection

  useEffect(() => {
    if (mobileView === 'detail') {
      backRef.current?.focus()
      return
    }
    if (!returningToList.current) return
    returningToList.current = false
    const list = searchRef.current?.closest('.cwi-list-pane')
    const target =
      list?.querySelector<HTMLButtonElement>('.cwi-actions button[aria-current="page"]') ??
      list?.querySelector<HTMLButtonElement>('.cwi-feature-row[aria-current="page"]') ??
      list?.querySelector<HTMLButtonElement>('.cwi-row-button[aria-current="page"]') ??
      list?.querySelector<HTMLButtonElement>('.cwi-space-toggle[data-current-child]') ??
      (searchRef.current?.value.trim() ? searchRef.current : undefined) ??
      list?.querySelector<HTMLHeadingElement>('.cwi-list-title h1')
    target?.focus()
  }, [mobileView])

  const unavailablePrivateRef = useRef<HTMLDivElement>(null)
  const emptyTitle = useId()
  const secondarySurface = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (
      !pane &&
      mobileView === 'detail' &&
      privateChatUnavailable &&
      document.activeElement === document.body
    )
      unavailablePrivateRef.current?.focus()
  }, [pane, mobileView, privateChatUnavailable])
  const directHeadingRef = useRef<HTMLHeadingElement>(null)
  const [directFocus, setDirectFocus] = useState<{ key: string }>()
  useEffect(() => {
    if (!pane && selected && !isRoomConversation(selected) && selected.key === directFocus?.key) {
      directHeadingRef.current?.focus()
      setDirectFocus(undefined)
    }
  }, [directFocus, pane, selected])

  useEffect(() => {
    if (selected && selected.key !== selection) setSelection(selected.key)
  }, [selected, selection])

  function openConversation(key: string, focusHeading = false) {
    setRoomShortcut(undefined)
    setDirectFocus(focusHeading ? { key } : undefined)
    setSelection(key)
    setSecondary('chat')
    setMobileView('detail')
  }
  function openPrivateChat(target: RoomDmScope) {
    if (!validRoomDm(target)) return
    const key = roomDmKey(target)
    setOpenedRoomDms((current) => (current.has(key) ? current : new Map(current).set(key, target)))
    openConversation(key, true)
  }
  const openRoom = (key: string) => openConversation(roomKey(key))
  function openInboxRoom(key: string, migration?: boolean) {
    openRoom(key)
    if (migration) setRoomShortcut({ key: roomKey(key), pane: 'migration' })
  }
  function markChatRead(row: ConversationRow) {
    if (row.kind === 'direct') {
      const known = [...(preview.data?.latest ?? []), ...(preview.data?.inbound ?? [])].filter(
        (message) =>
          message.peerNodeId === row.peer.nodeId &&
          message.actorId === row.actor &&
          message.direction === 'inbound',
      )
      readConversations(new Map([[row.key, known.map((message) => message.id)]]))
      return
    }
    if (row.kind === 'room-dm') {
      const ids = roomDms.inbound
        .filter((message) => roomDmKey(message) === row.key)
        .map((message) => message.id)
      readConversations(new Map([[row.key, ids]]))
      return
    }
    const entries = new Map<string, string[]>([
      [row.key, row.room.messages.map((message) => message.message_id)],
    ])
    for (const thread of roomDms.threads.get(keyOf(row.room)) ?? [])
      entries.set(roomDmKey(thread), [])
    for (const message of roomDms.inbound) entries.get(roomDmKey(message))?.push(message.id)
    readConversations(entries)
  }
  const actions: ConversationActions = {
    alias: (row) =>
      !isRoomConversation(row)
        ? (preferences.get(row.key)?.alias ?? '')
        : (aliases[keyOf(row.room)] ?? ''),
    saveAlias: (row, value) =>
      isRoomConversation(row) ? setAlias(keyOf(row.room), value) : setDirectAlias(row.key, value),
    pin: (row, value) => setPinned(row.key, value),
    mute: (row, value) => setMuted(row.key, value),
    read: markChatRead,
    room: (row, next) => {
      if (!isRoomConversation(row)) return
      openConversation(row.key)
      setRoomShortcut({ key: row.key, pane: next })
    },
  }
  function openSecondary(next: SecondaryPane) {
    if (next === pane && mobileView === 'detail') return
    setSecondary(next)
    setMobileView('detail')
  }
  function openFromEmpty(next: SecondaryPane) {
    openSecondary(next)
    requestAnimationFrame(() => secondarySurface.current?.focus())
  }
  function refreshAll() {
    reloadPeers()
    directory.refresh()
  }
  const updateDraft = useCallback((key: string, value: string) => {
    setDrafts((previous) => {
      if ((previous.get(key) ?? '') === value) return previous
      const next = new Map(previous)
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    })
  }, [])
  const updateDirectDraft = (value: string) => {
    updateDraft(selectedKey, value)
    setSendStates((previous) => {
      const state = previous.get(selectedKey)
      if (!state?.error || state.error === 'unavailable') return previous
      const next = new Map(previous)
      next.delete(selectedKey)
      return next
    })
  }
  async function send(
    text: string,
    privateScope?: RoomDmScope,
  ): Promise<HumanImMessage | undefined> {
    const signal = scope.current?.signal
    const key = privateScope ? roomDmKey(privateScope) : selectedKey
    if (!signal || sendingConversations.current.has(key)) return
    const direct = selected?.kind === 'direct' ? selected : undefined
    if (privateScope ? !validRoomDm(privateScope) : !direct) return
    sendingConversations.current.add(key)
    setSendStates((previous) => new Map(previous).set(key, { sending: true }))
    try {
      if (privateScope) {
        const sent = await api.sendRoomDm(privateScope, text, signal)
        if (signal.aborted) return
        roomDmPreview.setData((previous) => ({
          inbound: previous?.inbound ?? [],
          latest: [sent, ...(previous?.latest ?? []).filter((entry) => roomDmKey(entry) !== key)],
        }))
        return finishSend(sent)
      }
      if (!direct) return
      const sent = await api.send(
        { peerNodeId: direct.peer.nodeId, actorId: direct.actor },
        text,
        signal,
      )
      if (signal.aborted) return
      preview.setData((previous) => ({
        inbound: previous?.inbound ?? [],
        latest: [
          sent,
          ...(previous?.latest ?? []).filter(
            (entry) => dmKey(entry.peerNodeId, entry.actorId) !== key,
          ),
        ],
      }))
      return finishSend(sent)
    } catch (failure) {
      if (!signal.aborted) {
        setSendStates((previous) =>
          new Map(previous).set(key, { sending: false, error: errorCode(failure) }),
        )
      }
    } finally {
      sendingConversations.current.delete(key)
    }
    function finishSend(sent: HumanImMessage) {
      updateDraft(key, '')
      setSendStates((previous) => {
        const next = new Map(previous)
        next.delete(key)
        return next
      })
      return sent
    }
  }
  const sendState = sendStates.get(selectedKey)
  const activeVoiceRow = rows.find((row) => row.key === voiceKey && row.kind === 'voice')
  const showCallBar = Boolean(activeVoice && activeVoiceRow)
  const renderedRooms = rows.filter(
    (row) =>
      isRoomConversation(row) &&
      (row.key === selectedKey || row.key === voiceKey || sendingRooms.has(row.key)),
  )
  function trackRoomSend(key: string, sending: boolean) {
    setSendingRooms((current) => {
      const next = new Map(current)
      const count = (current.get(key) ?? 0) + (sending ? 1 : -1)
      if (count > 0) next.set(key, count)
      else next.delete(key)
      return next
    })
  }

  const infoRoom =
    !pane && infoOpen && selected && isRoomConversation(selected) ? selected.room : undefined
  let infoAction: RoomAction = async () => ({ status: 'rejected' })
  if (infoRoom) {
    const target = { host_node_id: infoRoom.host_node_id, room_id: infoRoom.room_id }
    const signal = new AbortController().signal
    infoAction = (name, params = {}) =>
      api.invoke<RoomOutcome>('roomAction', { ...target, action: name, params }, signal).then(
        (result) => {
          directory.refresh()
          return result
        },
      )
  }
  return (
    <MasterDetailLayout
      as="section"
      className="cwim cwi-shell"
      data-mobile-view={mobileView}
      data-has-call={showCallBar || undefined}
      data-info-open={infoRoom ? '' : undefined}
      aria-label={t('title')}
    >
      <ConversationList
        {...{
          rows,
          pane,
          query,
          setQuery,
          inboxCount,
          pendingReviews,
          onboarding,
          locale,
          t,
          searchRef,
        }}
        selected={selectedKey}
        callRoomKey={activeVoiceRow?.key}
        callMembers={
          activeVoiceRow?.kind === 'voice' ? (
            <VoiceRoomRoster
              sessions={voiceSessions}
              roomId={activeVoiceRow.room.room_id}
              hostNodeId={activeVoiceRow.room.host_node_id}
              t={t}
            />
          ) : undefined
        }
        select={(key) => {
          const row = rows.find((entry) => entry.key === key)
          if (row?.kind === 'room-dm') openPrivateChat(row.scope)
          else if (row && isRoomConversation(row)) actions.room(row, 'open')
          else openConversation(key, true)
        }}
        actions={actions}
        setPane={openSecondary}
        refreshing={snapshot.busy}
        loading={directory.loading && !rows.length}
        notices={
          <>
            {snapshot.error && (
              <p className="cwim-error" role="status">
                {t('refreshFailed', { reason: t(`error.${snapshot.error}`) })}
              </p>
            )}
            {directory.failed && (
              <p className="cwim-error" role="status">
                {t('rooms.err.unreachable')}
              </p>
            )}
            {roomDmPreview.error && (
              <p className="cwim-muted" role="status">
                {t('rooms.dm.loadFailed')}
              </p>
            )}
            {preview.error && (
              <p className="cwim-muted" role="status">
                {t('conversations.previewFailed')}
              </p>
            )}
          </>
        }
        onRefresh={refreshAll}
      />
      <MasterDetailPane className="cwi-main">
        <div className="cwi-mobile-bar">
          <Button
            ref={backRef}
            variant="ghost"
            size="sm"
            className="cwi-back"

            onClick={() => {
              returningToList.current = true
              setMobileView('list')
            }}
          >
            <span aria-hidden="true">← </span>
            {t('conversations.back')}
          </Button>
        </div>
        <div className="cwi-main-scroll" hidden={Boolean(pane)}>
          {selected && !isRoomConversation(selected) ? (
            <section className="cwi-direct" aria-label={selected.title}>
              <header className="cwi-chat-header cwi-direct-header">
                <div className="cwi-chat-heading">
                  <ConversationAvatar {...selected} />
                  <div className="cwi-chat-identity">
                    <h2 ref={directHeadingRef} tabIndex={-1}>
                      <bdi>{selected.title}</bdi>
                    </h2>
                    <p className="cwim-muted">
                      {t(selected.kind === 'room-dm' ? 'rooms.dm.detail' : 'conversations.direct')}
                      {(selected.kind === 'room-dm' || selected.subtitle !== selected.title) && (
                        <>
                          {' '}
                          ·{' '}
                          {selected.kind === 'room-dm' ? (
                            <button
                              type="button"
                              className="cwi-action cwi-room-dm-source"
                              aria-label={t('rooms.dm.back', { room: selected.subtitle })}
                              onClick={() => {
                                const key = roomKey(keyOf(selected.room))
                                openConversation(key)
                                setRoomShortcut({ key, pane: 'private' })
                              }}
                            >
                              <bdi>{selected.subtitle}</bdi>
                            </button>
                          ) : (
                            <bdi>{selected.subtitle}</bdi>
                          )}
                        </>
                      )}
                    </p>
                  </div>
                </div>
              </header>
              <Conversation
                key={selected.key}
                nodeId={
                  selected.kind === 'room-dm' ? selected.scope.peerNodeId : selected.peer.nodeId
                }
                actor={selected.kind === 'room-dm' ? selected.scope.actorId : selected.actor}
                authorName={selected.kind === 'room-dm' ? selected.title : undefined}
                privateScope={selected.kind === 'room-dm' ? selected.scope : undefined}
                draft={drafts.get(selected.key) ?? ''}
                setDraft={updateDirectDraft}
                sending={sendState?.sending ?? false}
                sendError={sendState?.error}
                readVisible={!pane}
                onRead={(id) => readMessage(selected.key, id)}
                onReceived={receiveDms}
                send={(text) =>
                  send(text, selected.kind === 'room-dm' ? selected.scope : undefined)
                }
                {...{ api, refresh, t, locale }}
              />
            </section>
          ) : (
            !selected &&
            (directory.loading || privateChatUnavailable || selection ? (
              <div
                className="cwi-placeholder cwim-muted"
                role="status"
                ref={privateChatUnavailable ? unavailablePrivateRef : undefined}
                tabIndex={privateChatUnavailable ? -1 : undefined}
              >
                {t(
                  directory.loading
                    ? 'loading'
                    : privateChatUnavailable
                      ? 'rooms.dm.notAllowed'
                      : 'conversations.emptySelection',
                )}
              </div>
            ) : (
              <section className="cwi-placeholder cwi-empty-state" aria-labelledby={emptyTitle}>
                <svg className="cwi-empty-mark" viewBox="0 0 48 48" fill="none" aria-hidden="true">
                  <path
                    d="M24 6.5a16.5 16.5 0 0 0-9.1 30.3l-1.2 5.1 7.6-2.5c.9.2 1.8.3 2.7.3A16.6 16.6 0 1 0 24 6.5Z"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M17.5 23.5h.1m6.3 0h.1m6.3 0h.1"
                    stroke="currentColor"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                  />
                </svg>
                <h2 id={emptyTitle}>{t('conversations.select')}</h2>
                <nav className="cwi-empty-actions" aria-label={t('conversations.tools')}>
                  <Button variant="primary" onClick={() => openFromEmpty('create')}>
                    {t('rooms.create')}
                  </Button>
                  <Button variant="ghost" onClick={() => openFromEmpty('pairing')}>
                    {t('nav.pairing')}
                  </Button>
                  <Button variant="ghost" onClick={() => openFromEmpty('workbench')}>
                    {t('nav.workbench')}
                  </Button>
                </nav>
              </section>
            ))
          )}
          {renderedRooms.map(
            (row) =>
              isRoomConversation(row) && (
                <div
                  className={
                    row.kind === 'group' || row.kind === 'channel' ? 'cwr cwr-chat-frame' : 'cwr'
                  }
                  key={row.key}
                  ref={keyOf(row.room) === exposedRoom ? roomNoticeSurface : undefined}
                  data-cwim-room-focus={row.kind === 'space' ? '' : undefined}
                  tabIndex={row.kind === 'space' ? -1 : undefined}
                  aria-label={row.kind === 'space' ? row.title : undefined}
                  hidden={row.key !== selectedKey}
                >
                  {(() => {
                    const entry = inboxProjection.spaceNotices.get(keyOf(row.room))
                    return (
                      entry && (
                        <SpaceAccessBanner
                          key={entry.event.id}
                          entry={entry}
                          acknowledge={acknowledgeInbox}
                          t={roomProps.t}
                        />
                      )
                    )
                  })()}
                  <RoomDetail
                    {...roomProps}
                    room={row.room}
                    inbox={inbox}
                    migrationAttempt={migrationAttempts.get(row.key)}
                    saveMigrationAttempt={(attempt) =>
                      setMigrationAttempts((current) => new Map(current).set(row.key, attempt))
                    }
                    shortcut={roomShortcut?.key === row.key ? roomShortcut : undefined}
                    onShortcutHandled={clearRoomShortcut}
                    rooms={rooms}
                    open={openRoom}
                    alias={aliases[keyOf(row.room)] ?? ''}
                    setAlias={(value) => setAlias(keyOf(row.room), value)}
                    infoOpen={infoOpen}
                    onToggleInfo={toggleInfo}
                    reload={directory.refresh}
                    format={format}
                    inboxOpen={pane === 'inbox' || row.key !== selectedKey}
                    drafts={drafts}
                    setDraft={updateDraft}
                    trackSend={(sending) => trackRoomSend(row.key, sending)}
                    readVisible={!pane && row.key === selectedKey}
                    onRead={(id) => readMessage(row.key, id)}
                    openDirect={({ nodeId, actor }) => openConversation(dmKey(nodeId, actor), true)}
                    privateChats={roomDms.threads.get(keyOf(row.room)) ?? []}
                    privateChatsBusy={roomDmPreview.busy}
                    privateChatsFailed={Boolean(roomDmPreview.error)}
                    hasUnreadPrivateChat={hasUnreadPrivateChat}
                    openRoomDm={openPrivateChat}
                  />
                </div>
              ),
          )}
        </div>
        {pane && (
          <div className="cwi-main-scroll" key={pane} ref={secondarySurface} tabIndex={-1}>
            {pane === 'pairing' ? (
              <div className="cwim-page">
                <Pairing
                  local={identity}
                  api={api}
                  t={t}
                  onOpenChat={(peer) => {
                    if (peer.actors[0]) openConversation(dmKey(peer.nodeId, peer.actors[0]), true)
                  }}
                  onPaired={(peer) => {
                    snapshot.setData(
                      (current) =>
                        current && {
                          ...current,
                          peers: [
                            ...current.peers.filter((entry) => entry.nodeId !== peer.nodeId),
                            peer,
                          ],
                        },
                    )
                    if (peer.actors[0]) setSelection(dmKey(peer.nodeId, peer.actors[0]))
                    // Keep the pairing instructions visible for the reciprocal exchange.
                    setSecondary('pairing')
                    reloadPeers()
                  }}
                />
                <section className="cwim-pairing-settings" aria-label={t('pairing.advanced')}>
                  <h2>{t('pairing.advanced')}</h2>
                  <RelayPanel api={api} peers={peers} t={t} />
                  <PeerRoutes api={api} local={identity} peers={peers} t={t} />
                  <details className="cwr-card">
                    <summary>{t('hostedRooms.title')}</summary>
                    <HostedRoomsPanel call={api.invoke} {...{ t, format }} />
                  </details>
                  <IdentityBackupPanel api={api} t={t} restore={false} onRestored={reloadPeers} />
                </section>
              </div>
            ) : pane === 'workbench' ? (
              <WorkbenchPanel api={workbenchApi} t={t} locale={locale} />
            ) : (
              <div className="cwr cwr-stack">
                {pane === 'inbox' ? (
                  <Inbox
                    entries={inboxProjection.entries}
                    activeInvites={inboxProjection.activeInvites}
                    acknowledge={acknowledgeInbox}
                    {...{ t, format, setAlias }}
                    call={api.invoke}
                    reload={directory.refresh}
                    open={openInboxRoom}
                    canMigrate={(room) =>
                      room.host_node_id !== identity.nodeId ||
                      peers.some((peer) => peer.canHost && peer.nodeId !== room.host_node_id)
                    }
                  />
                ) : (
                  <CreateRoom
                    {...roomProps}
                    open={openRoom}
                    reload={directory.refresh}
                    done={() => setSecondary('chat')}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </MasterDetailPane>
      {infoRoom && (
        <MasterDetailPane as="aside" className="cwi-info-pane" aria-label={t('rooms.info.title')}>
          <RoomInfoPanel
            room={infoRoom}
            t={t}
            action={infoAction}
            alias={aliases[keyOf(infoRoom)] ?? ''}
            setAlias={(value) => setAlias(keyOf(infoRoom), value)}
            peers={peers}
            rooms={rooms}
            localActor={identity}
            ownId={`${identity.actorId}@${identity.nodeId}`}
            onClose={() => setInfoOpen(false)}
            onInvite={() => setRoomShortcut({ key: roomKey(keyOf(infoRoom)), pane: 'invite' })}
            onMembers={() => setRoomShortcut({ key: roomKey(keyOf(infoRoom)), pane: 'members' })}
          />
        </MasterDetailPane>
      )}
      {activeVoiceRow?.kind === 'voice' && activeVoice && (
        <div className="cwi-call-bar">
          <VoiceCallBar
            sessions={voiceSessions}
            roomTitle={activeVoiceRow.title}
            canSpeak={canSpeakInCall}
            openRoom={() => openConversation(activeVoiceRow.key)}
            t={t}
          />
        </div>
      )}
    </MasterDetailLayout>
  )
}

function Pairing({
  local,
  api,
  t,
  onPaired,
  onOpenChat,
}: {
  local: HumanImIdentity
  api: ImApi
  t: Translate
  onPaired: (peer: HumanImPeer) => void
  onOpenChat: (peer: HumanImPeer) => void
}) {
  const title = useId()
  const inputHint = useId()
  const inputError = useId()
  const importForm = useRef<HTMLFormElement>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const [showCode, setShowCode] = useState(false)
  const [code, setCode] = useState('')
  const notify = useToast()
  const [copyStatus, setCopyStatus] = useState<'copyFailed'>()
  const [pairError, setPairError] = useState<ErrorCode>()
  const [imported, setImported] = useState<HumanImPeer>()
  const [busy, setBusy] = useState(false)
  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
  const pairing = useMemo(() => pairingInput(code), [code])
  const { tooLong } = pairing
  useEffect(() => {
    if (imported && importForm.current?.contains(document.activeElement)) {
      resultHeading.current?.focus()
    }
  }, [imported])

  async function copy() {
    const signal = scope.current?.signal
    if (!signal || copying.current) return
    copying.current = true
    setCopyStatus(undefined)
    try {
      await navigator.clipboard.writeText(local.pairingCode)
      if (!signal.aborted) notify({ message: t('pairing.copied') })
    } catch {
      if (!signal.aborted) {
        setShowCode(true)
        setCopyStatus('copyFailed')
      }
    } finally {
      copying.current = false
    }
  }

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || pending.current || tooLong || !pairing.code) return
    pending.current = true
    setBusy(true)
    setPairError(undefined)
    setImported(undefined)
    try {
      const paired = await api.pair(pairing.code, signal)
      if (!signal.aborted) {
        setCode('')
        setImported(paired)
        onPaired(paired)
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      pending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  return (
    <section className="cwim-pairing-page" aria-labelledby={title}>
      <header className="cwim-pairing-heading">
        <h1 id={title}>{t('pairing.title')}</h1>
        <p className="cwim-muted">{t('pairing.description')}</p>
      </header>
      <div className="cwim-pairing">
        <ol className="cwim-steps">
          <li>
            <h2>{t('pairing.exportTitle')}</h2>
            <p className="cwim-muted">{t('pairing.exportHelp')}</p>
            {local.endpoint.startsWith('http:') && (
              <p className="cwim-muted">{t('pairing.localOnly')}</p>
            )}
            <Button onClick={() => void copy()}>{t('pairing.copy')}</Button>
            <p className={copyStatus === 'copyFailed' ? 'cwim-error' : 'cwim-muted'} role="status">
              {copyStatus && t(`pairing.${copyStatus}`)}
            </p>
            <details open={showCode} onToggle={(event) => setShowCode(event.currentTarget.open)}>
              <summary>{t('pairing.showCode')}</summary>
              <label className="cwim-field">
                {t('pairing.localCode')}
                <Textarea
                  readOnly
                  dir="ltr"
                  value={local.pairingCode}
                  rows={3}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
            </details>
          </li>
          <li>
            <h2>{t('pairing.importTitle')}</h2>
            <form ref={importForm} onSubmit={(event) => void pair(event)}>
              <p id={inputHint} className="cwim-muted">
                {t('pairing.importHelp')}
              </p>
              <label className="cwim-field">
                {t('pairing.remoteCode')}
                <Textarea
                  value={code}
                  rows={3}
                  dir="ltr"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  readOnly={busy}
                  aria-invalid={tooLong || pairError === 'invalid_pairing'}
                  aria-describedby={tooLong || pairError ? `${inputHint} ${inputError}` : inputHint}
                  onChange={(event) => {
                    setCode(event.target.value)
                    setPairError(undefined)
                    setImported(undefined)
                  }}
                />
              </label>
              <Button
                type="submit"
                variant="primary"
                aria-disabled={busy || !pairing.code || tooLong}
              >
                {t(busy ? 'pairing.importing' : 'pairing.import')}
              </Button>
              {(tooLong || pairError) && (
                <p id={inputError} className="cwim-error" role="alert">
                  {t(tooLong ? 'pairing.tooLong' : `error.${pairError}`)}
                </p>
              )}
            </form>
          </li>
        </ol>
        <p className="cwim-pairing-status" role="status">
          {imported && t('pairing.imported')}
        </p>
        {imported && (
          <section className="cwim-pairing-result" aria-labelledby={`${title}-result`}>
            <h2 id={`${title}-result`} ref={resultHeading} tabIndex={-1}>
              {t('pairing.importedPeer', { name: imported.name })}
            </h2>
            <p className="cwim-muted">{t('pairing.imported')}</p>
            {imported.actors.length > 0 && (
              <Button
                variant="primary"

                onClick={() => onOpenChat(imported)}
              >
                {t('conversations.openChat')}
              </Button>
            )}
          </section>
        )}
        <details className="cwim-pairing-node">
          <summary>{t('pairing.thisNode')}</summary>
          <dl className="cwim-identity">
            <div>
              <dt>{t('pairing.nodeId')}</dt>
              <dd>
                <bdi>{local.nodeId}</bdi>
              </dd>
            </div>
            <div>
              <dt>{t('pairing.actorId')}</dt>
              <dd>
                <bdi>{local.actorId}</bdi>
              </dd>
            </div>
            <div>
              <dt>{t('pairing.endpoint')}</dt>
              <dd>
                <bdi>{local.endpoint}</bdi>
              </dd>
            </div>
          </dl>
        </details>
      </div>
    </section>
  )
}

function Conversation({
  api,
  nodeId,
  actor,
  authorName = actor,
  privateScope,
  draft,
  setDraft,
  sending,
  sendError,
  send,
  t,
  locale,
  refresh,
  readVisible,
  onRead,
  onReceived,
}: {
  api: ImApi
  nodeId: string
  actor: string
  authorName?: string
  privateScope?: RoomDmScope
  draft: string
  setDraft: (value: string) => void
  sending: boolean
  sendError: ErrorCode | undefined
  send: (text: string) => Promise<HumanImMessage | undefined>
  t: Translate
  locale: string
  refresh: number
  readVisible: boolean
  onRead: (id: string) => void
  onReceived: (messages: readonly HumanImMessage[], historyKey: string) => void
}) {
  const scope = useOwnedSignal()
  const inputHint = useId()
  const historyKey = privateScope ? roomDmKey(privateScope) : dmKey(nodeId, actor)
  const tooLong = privateScope
    ? encoder.encode(draft).length > ROOM_DM_MAX_BYTES
    : draft.length > MAX_MESSAGE_LENGTH || encoder.encode(draft).length > MAX_MESSAGE_BYTES
  const { hostNodeId, roomId } = privateScope ?? {}
  const load = useCallback(
    (signal: AbortSignal) => {
      const recipient = { peerNodeId: nodeId, actorId: actor }
      return roomId && hostNodeId
        ? api.roomDmMessages({ roomId, hostNodeId, ...recipient }, signal)
        : api.messages(recipient, signal)
    },
    [api, nodeId, actor, roomId, hostNodeId],
  )
  const { data, setData, error, busy } = useRead(load, refresh, { poll: true, paused: sending })
  useEffect(() => {
    if (data) onReceived(data, historyKey)
  }, [data, onReceived, historyKey])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || sending || tooLong || !draft.trim()) return
    const sent = await send(draft)
    if (sent && !signal.aborted) {
      setData((rows) => [
        ...(rows ?? []).filter((row) => row.direction !== sent.direction || row.id !== sent.id),
        sent,
      ])
    }
  }

  const isDenied = (code: ErrorCode | undefined) =>
    code === 'dm_not_allowed' || code === 'forbidden'
  if (privateScope && (isDenied(error) || isDenied(sendError))) {
    return (
      <p className="cwim-error" role="alert">
        {t('rooms.dm.notAllowed')}
      </p>
    )
  }
  const roomDmError = (code: ErrorCode) => {
    if (code === 'operation_pending') return t('rooms.dm.busy')
    if (code === 'upstream_unreachable' || code === 'unavailable') return t('rooms.dm.unreachable')
    return t('chat.sendFailed', { reason: t(`error.${code}`) })
  }

  return (
    <>
      {error && (
        <p className="cwim-error" role="alert">
          {privateScope
            ? t('rooms.dm.loadFailed')
            : t('chat.refreshFailed', { reason: t(`error.${error}`) })}
        </p>
      )}
      <Timeline
        messages={data ?? []}
        busy={busy}
        failed={Boolean(error)}
        {...{ actor: authorName, t, locale, readVisible, onRead }}
      />
      <ChatComposer
        className="cwim-compose cwim-dm-compose"
        surfaceClassName="cwim-composer-surface"
        actionsClassName="cwim-composer-actions"
        onSubmit={(event) => void submit(event)}
        input={{
          dir: 'auto',
          value: draft,
          rows: 2,
          maxLength: MAX_MESSAGE_LENGTH + 1,
          readOnly: sending,
          'aria-label': t('chat.message'),
          placeholder: t('chat.message'),
          'aria-invalid': tooLong || sendError === 'invalid_message',
          'aria-describedby': inputHint,
          onChange: (event) => setDraft(event.target.value),
        }}
        send={{
          disabled: sending || !draft.trim() || tooLong,
          children: t(sending ? 'chat.sending' : 'chat.send'),
        }}
      >
        {tooLong && (
          <p className="cwim-error" role="alert">
            {t(privateScope ? 'rooms.dm.tooLong' : 'chat.tooLong')}
          </p>
        )}
        {sendError && (
          <p className="cwim-error" role="alert">
            {privateScope
              ? roomDmError(sendError)
              : sendError === 'unavailable'
                ? t('chat.sendUnconfirmed')
                : t('chat.sendFailed', { reason: t(`error.${sendError}`) })}
          </p>
        )}
        <p id={inputHint} className="cwim-muted cwim-composer-hint">
          {t(privateScope ? 'rooms.dm.help' : 'chat.deliveryHelp')}
        </p>
      </ChatComposer>
    </>
  )
}

function Timeline({
  messages,
  busy,
  failed,
  actor,
  t,
  locale,
  readVisible,
  onRead,
}: {
  messages: HumanImMessage[]
  busy: boolean
  failed: boolean
  actor: string
  t: Translate
  locale: string
  readVisible: boolean
  onRead: (id: string) => void
}) {
  const title = useId()
  const { viewport, onScroll } = useStickyMessageScroll(messages, { threshold: 48 })
  useMessageExposure(
    viewport,
    '[data-cwi-received]',
    JSON.stringify(messages.filter((row) => row.direction === 'inbound').map((row) => row.id)),
    readVisible,
    (target) => {
      const id = target.dataset.cwiReceived
      if (id) onRead(id)
    },
  )
  const timestamp = useMemo(() => {
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
    try {
      return new Intl.DateTimeFormat(locale, options)
    } catch {
      return new Intl.DateTimeFormat(undefined, options)
    }
  }, [locale])

  return (
    <div className="cwim-timeline">
      <h3 id={title}>{t('chat.recent')}</h3>
      <TimelineFeed
        ref={viewport}
        aria-labelledby={title}
        aria-relevant="additions text"
        tabIndex={0}
        className="cwim-message-log"
        onScroll={onScroll}
      >
        {messages.length ? (
          <ol>
            {messages.map((row) => (
              <li
                key={`${row.direction}:${row.id}`}
                data-cwi-received={
                  row.direction === 'inbound' && row.status === 'received' ? row.id : undefined
                }
                className={`cwim-message cwim-${row.direction}`}
              >
                <div className="cwim-message-byline">
                  <strong>
                    <bdi>{row.direction === 'outbound' ? t('chat.fromYou') : actor}</bdi>
                  </strong>
                  <time dateTime={row.timestamp}>
                    {timestamp.format(Date.parse(row.timestamp))}
                  </time>
                </div>
                <ChatMessageText className="cwim-bubble">{row.text}</ChatMessageText>
                <span className={`cwim-message-status cwim-status-${row.status}`}>
                  {t(`status.${row.status}`)}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          !failed && (
            <p className="cwim-muted cwim-timeline-empty">
              {t(busy ? 'chat.loading' : 'chat.empty')}
            </p>
          )
        )}
      </TimelineFeed>
    </div>
  )
}
