import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from 'react'
import { Button } from '../primitives/index.js'
import { MasterDetailLayout, MasterDetailPane } from '../patterns/MasterDetailLayout.js'
import {
  composerDocumentsEqual,
  emptyComposerDocument,
  isComposerDocumentEmpty,
  type ComposerDocument,
} from '../patterns/composerDocument.js'
import {
  conversationRows,
  hasUnreadRoomDmReminder,
  resolveConversation,
} from './conversationRows.js'
import {
  PERSONAL_SPACE_ID,
  dmKey,
  isRoomConversation,
  roomKey,
  spaceContextSections,
  type ConversationRow,
  type HumanImIdentity,
  type HumanImPeer,
  type SpaceContextId,
  type Translate,
} from './model.js'
import { projectInbox } from './rooms/inboxProjection.js'
import {
  allowsRoomDm,
  canOpenRoomDm,
  projectRoomDmThreads,
  roomDmKey,
  type RoomDmMessage,
  type RoomDmPreviews,
  type RoomDmScope,
} from './rooms/roomDm.js'
import {
  type AttachmentRef,
  type FormatDate,
  keyOf,
  targetOf,
  type HumanImMessage,
  type RoomAction,
  type RoomCall,
  type RoomKind,
  type RoomOutcome,
  type RoomsPanelProps,
} from './rooms/types.js'
import { useRoomNoticeExposure, type AcknowledgeInbox } from './rooms/noticeExposure.js'
import { useRoomDateFormat } from './rooms/dateFormat.js'
import { useRoomDirectory } from './rooms/directory.js'
import {
  CreateRoom,
  Inbox,
  InboxAudit,
  RoomDetail,
  type DirectConversation,
  type InboxTicketView,
} from './rooms/index.js'
import { RoomInfoPanel } from './rooms/infoPanel.js'
import { SpaceAccessBanner } from './rooms/inbox.js'
import { roomClass, roomSelector } from './rooms/classes.js'
import {
  ConversationAvatar,
  ConversationList,
  kindLabel,
  type CreateRoomPreset,
  type SecondaryPane,
} from './conversationList.js'
import { type ConversationActions, type RoomShortcut } from './conversationActions.js'
import { loadPluginDrafts, savePluginDrafts } from './drafts.js'
import { useRoomAliases } from './useRoomAliases.js'
import { useConversationPreferences } from './useConversationPreferences.js'
import { useLocalRead } from './useLocalRead.js'
import { answeredRoom, askedRoom, subscribeToRoom } from './roomRequest.js'

const WORKSPACE_POLL_MS = 5_000

type WorkspaceAdminApi = Pick<WorkspaceApi, 'invoke' | 'pair'>

export type GovernanceSection = 'identity' | 'hosted' | 'relay' | 'security'

export interface GovernanceSettingsProps {
  nodeId: string
  actorId: string
  endpoint: string
  /** Local pairing code, used by the top card's copy action. */
  pairingCode: string
  capabilities?: { host?: boolean; roomDm?: boolean; relay?: boolean }
  /** Optional reachability status tag displayed beside the online status. */
  reachability?: ReactNode
  /** Optional actions rendered beside the local node copy buttons. */
  nodeActions?: ReactNode
  /** Controlled local navigation between the four governance sections. */
  section: GovernanceSection
  onSectionChange: (section: GovernanceSection) => void
  /** Leave the settings page for the conversation list. */
  onClose?: () => void
  /** Open the room/space creation pane. */
  onCreateRoom?: () => void
  /** Focus target when another surface opens the settings page. */
  titleRef?: RefObject<HTMLHeadingElement | null>
  t: Translate
  identity: ReactNode
  hosted: ReactNode
  relay: ReactNode
  security: ReactNode
}

export interface LocalNetworkDrawerProps {
  local: HumanImIdentity
  api: WorkspaceAdminApi
  t: Translate
  onIdentityUpdated?: (identity: HumanImIdentity) => void
  onDismiss: () => void
}

export interface LocalReachabilityBadgeProps {
  local: HumanImIdentity
  t: Translate
}

export interface HostedRoomsPanelProps {
  call: RoomCall
  format: FormatDate
  t: Translate
}

export interface IdentityBackupPanelProps {
  api: WorkspaceAdminApi
  t: Translate
  local?: HumanImIdentity
  restore: boolean
  onRestored: () => void
}

export interface PairingProps {
  local: HumanImIdentity
  api: WorkspaceAdminApi
  t: Translate
  onPaired: (peer: HumanImPeer) => void
  onOpenChat: (peer: HumanImPeer) => void
  /** Refresh peers after an active connectivity probe finishes. */
  onProbeComplete?: () => void
  /** Refresh local identity after live network configuration updates. */
  onIdentityUpdated?: (identity: HumanImIdentity) => void
  /** Switch to the relay section with this peer preselected. */
  onOpenRelay?: (nodeId: string) => void
  /** Open the local cross-device network configuration drawer. */
  onOpenNetworkSettings?: () => void
  /** Rendered inside the centered pairing dialog: no page heading or duplicate identity details. */
  embedded?: boolean
  /** Incrementing value that focuses the import textarea. */
  focusRequest?: number
}

export interface PeerRoutesProps {
  api: WorkspaceAdminApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
  /** Refresh peers after the route table changed. */
  onChanged: () => void
  /** Empty-state action that switches to identity and expands the pairing area. */
  onNavigateToPairing: () => void
}

export interface RelayPanelProps {
  api: WorkspaceAdminApi
  peers: readonly HumanImPeer[]
  t: Translate
  /** Controlled peer preselection, set when a peer row asks for relay management. */
  selectedNodeId?: string
  onSelectNodeId?: (nodeId: string) => void
  /** Refresh peers after relay credentials change. */
  onChanged: () => void
}

export interface ConnectedPeersPanelProps {
  api: WorkspaceAdminApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
  /** Refresh the peer snapshot and rooms after an update or removal. */
  onChanged: () => void
  /** Open a direct conversation with the given peer actor. */
  onOpenChat: (peer: HumanImPeer, actor: string) => void
  /** Switch to the relay section with this peer preselected. */
  onOpenRelay: (nodeId: string) => void
  /** Clear local conversation state after a peer was unbound. */
  onPeerRemoved: (nodeId: string, actors: readonly string[]) => void
  /** Controlled collapsible pairing area. */
  pairingOpen: boolean
  onPairingOpenChange: (open: boolean) => void
  /** The host-provided pairing surface rendered inside the collapsible area. */
  pairing: ReactNode
}

export interface OutboxPanelProps {
  api: WorkspaceAdminApi
  peers: readonly HumanImPeer[]
  t: Translate
  /** Refresh the peer snapshot after the queue changed. */
  onChanged: () => void
}

type RoomAttachmentSlotProps = Parameters<NonNullable<RoomsPanelProps['renderAttachments']>>[0]
type ConversationSourceSlotProps = {
  nodeId: string
  actor: string
  privateScope?: RoomDmScope
} & Omit<
  Parameters<typeof DirectConversation>[0],
  'nodeId' | 'actor' | 'privateScope' | 'load' | 'errorOf'
>

export interface WorkspaceComponents {
  GovernanceSettings: ComponentType<GovernanceSettingsProps>
  HostedRoomsPanel: ComponentType<HostedRoomsPanelProps>
  IdentityBackupPanel: ComponentType<IdentityBackupPanelProps>
  LocalNetworkDrawer?: ComponentType<LocalNetworkDrawerProps>
  LocalReachabilityBadge?: ComponentType<LocalReachabilityBadgeProps>
  Pairing: ComponentType<PairingProps>
  PeerRoutes: ComponentType<PeerRoutesProps>
  RelayPanel: ComponentType<RelayPanelProps>
  ConnectedPeersPanel: ComponentType<ConnectedPeersPanelProps>
  OutboxPanel: ComponentType<OutboxPanelProps>
  renderRoomAttachments: (props: RoomAttachmentSlotProps) => ReactNode
  renderDmAttachments?: (props: {
    peerNodeId: string
    actorId: string
    messageId: string
    attachments: AttachmentRef[]
  }) => ReactNode
  renderConversationSource: (props: ConversationSourceSlotProps) => ReactNode
}

export interface WorkspaceReadState<T> {
  data?: T
  busy: boolean
  error?: string
  setData(updater: (current: T | undefined) => T | undefined): void
}

export interface WorkspaceSnapshot {
  local: HumanImIdentity
  peers: HumanImPeer[]
}

export interface WorkspaceApi {
  invoke<T>(method: string, payload: unknown, signal: AbortSignal): Promise<T>
  pair(code: string, signal: AbortSignal, note?: string): Promise<HumanImPeer>
  snapshot(signal: AbortSignal): Promise<WorkspaceSnapshot>
  chatPreviews(
    signal: AbortSignal,
  ): Promise<{ latest: HumanImMessage[]; inbound: HumanImMessage[] }>
  roomDmPreviews(signal: AbortSignal): Promise<RoomDmPreviews>
  send(
    recipient: { peerNodeId: string; actorId: string },
    text: string,
    signal: AbortSignal,
    attachmentIds?: readonly string[],
  ): Promise<HumanImMessage>
  deleteDm(
    recipient: { peerNodeId: string; actorId: string },
    signal: AbortSignal,
  ): Promise<boolean>
  deleteRoomDm(scope: RoomDmScope, signal: AbortSignal): Promise<boolean>
  sendRoomDm(scope: RoomDmScope, text: string, signal: AbortSignal): Promise<RoomDmMessage>
}

export interface ImWorkspaceProps {
  api: WorkspaceApi
  t: Translate
  locale: string
  identity: HumanImIdentity
  peers: HumanImPeer[]
  refresh: number
  snapshot: WorkspaceReadState<WorkspaceSnapshot>
  reloadPeers: () => void
  secondary: SecondaryPane | 'chat' | undefined
  setSecondary: (pane: SecondaryPane | 'chat') => void
  initialSection?: GovernanceSection | undefined
  navigationRequest?: number
  openSpace?: () => void
  errorOf: (failure: unknown) => string
  storage: Storage | undefined
  newRoomId: () => string
  uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']>
  uploadDmAttachment?: (props: {
    peerNodeId: string
    file: File
    signal: AbortSignal
  }) => Promise<{ attachmentId: string }>
  components: WorkspaceComponents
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

function useWorkspaceRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  refresh: number,
  options: { poll?: boolean; paused?: boolean } = {},
  errorOf: (failure: unknown) => string,
) {
  const { poll = false, paused = false } = options
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(!paused)
  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    function schedule() {
      if (poll && document.visibilityState !== 'hidden')
        timer = setTimeout(() => void read(false), WORKSPACE_POLL_MS)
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
        if (!signal.aborted) setError(errorOf(failure))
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
  }, [errorOf, load, refresh, poll, paused])
  return { data, setData, error, busy }
}

export function ImWorkspace(props: ImWorkspaceProps) {
  const {
    api,
    t,
    locale,
    identity,
    peers,
    refresh,
    snapshot,
    reloadPeers,
    secondary,
    setSecondary,
    initialSection,
    navigationRequest,
    openSpace,
    errorOf,
    storage,
    newRoomId,
    uploadRoomAttachment,
    uploadDmAttachment,
    components,
  } = props
  const {
    GovernanceSettings,
    HostedRoomsPanel,
    IdentityBackupPanel,
    LocalNetworkDrawer,
    LocalReachabilityBadge,
    Pairing,
    PeerRoutes,
    RelayPanel,
    ConnectedPeersPanel,
    OutboxPanel,
    renderRoomAttachments,
    renderDmAttachments,
    renderConversationSource,
  } = components
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState('')
  const [governanceSection, setGovernanceSection] = useState<GovernanceSection>(
    () => initialSection ?? 'identity',
  )
  useEffect(() => {
    if (navigationRequest && initialSection) {
      setGovernanceSection(initialSection)
      setPairingOpen(false)
      setNetworkDrawerOpen(false)
    }
  }, [navigationRequest, initialSection])
  const [pairingOpen, setPairingOpen] = useState(false)
  const [networkDrawerOpen, setNetworkDrawerOpen] = useState(false)
  const [relayNodeId, setRelayNodeId] = useState<string | undefined>(undefined)
  const [pairingFocus, setPairingFocus] = useState(0)
  const [activeSpace, setActiveSpace] = useState<SpaceContextId>(PERSONAL_SPACE_ID)
  const [createIntent, setCreateIntent] = useState<{
    version: number
    preset?: CreateRoomPreset
  }>({ version: 0 })
  const [mobileView, setMobileView] = useState<'list' | 'detail'>(() =>
    secondary && secondary !== 'chat' ? 'detail' : 'list',
  )
  const [drafts, setDrafts] = useState<Map<string, ComposerDocument>>(() =>
    loadPluginDrafts(storage),
  )
  const [sendStates, setSendStates] = useState(
    () => new Map<string, { sending: boolean; error?: string }>(),
  )
  const sendingConversations = useRef(new Set<string>())
  const searchRef = useRef<HTMLInputElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const returningToList = useRef(false)
  const scope = useOwnedSignal()
  const format = useRoomDateFormat(locale)
  const directory = useRoomDirectory(api.invoke)
  const { rooms, invites, inbox, pairRequests } = directory.data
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
  const { aliases, setAlias } = useRoomAliases(identity.nodeId, storage)
  const {
    preferences,
    setAlias: setDirectAlias,
    setPinned,
    setMuted,
    setHidden,
  } = useConversationPreferences(identity.nodeId, storage)
  const [roomShortcut, setRoomShortcut] = useState<{ key: string; pane: RoomShortcut }>()
  const [auditTicket, setAuditTicket] = useState<InboxTicketView>()
  const clearRoomShortcut = useCallback((shortcut: { pane: RoomShortcut }) => {
    setRoomShortcut((current) => (current === shortcut ? undefined : current))
  }, [])
  const preview = useWorkspaceRead(
    api.chatPreviews,
    refresh,
    { poll: true, paused: peers.length === 0 },
    errorOf,
  )
  const {
    state: localRead,
    receiveDms,
    receiveRoomDmPreviews,
    readMessage,
    readConversations,
    forgetConversation,
  } = useLocalRead(identity.nodeId, storage)
  const roomDmPreview = useWorkspaceRead(
    api.roomDmPreviews,
    refresh,
    { poll: true, paused: !rooms.some(allowsRoomDm) },
    errorOf,
  )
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
    hasUnreadRoomDmReminder(localRead, preferences, message)
  const unreadPrivateRooms = useMemo(() => {
    const unread = new Set<string>()
    for (const [key, threads] of roomDms.threads) {
      if (threads.some((message) => hasUnreadRoomDmReminder(localRead, preferences, message)))
        unread.add(key)
    }
    return unread
  }, [roomDms.threads, localRead, preferences])
  useEffect(() => {
    if (roomDms.inbound.length) receiveRoomDmPreviews(roomDms.inbound)
  }, [roomDms.inbound, receiveRoomDmPreviews])
  const inbound = preview.data?.inbound
  useEffect(() => {
    if (inbound) receiveDms(inbound)
  }, [inbound, receiveDms])
  const [sendingRooms, setSendingRooms] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [infoOpen, setInfoOpen] = useState(false)
  const toggleInfo = useCallback(() => setInfoOpen((open) => !open), [])
  const roomProps: RoomsPanelProps = {
    call: api.invoke,
    localActor: identity,
    peers,
    t,
    locale,
    renderAttachments: renderRoomAttachments,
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
  const selected = useMemo(() => resolveConversation(rows, selection), [rows, selection])
  const selectedPeer =
    selected?.kind === 'direct'
      ? peers.find((peer) => peer.nodeId === selected.peer.nodeId)
      : undefined
  const selectedKey = selected?.key ?? selection
  const spaceContext = useMemo(
    () =>
      spaceContextSections({
        rows,
        activeSpace,
        query: '',
        kindLabel: (kind) => kindLabel(t, kind),
      }),
    [rows, activeSpace, t],
  )
  const currentSpace = spaceContext.activeSpace
  const onboarding = !directory.loading && !directory.failed && !rows.length && !peers.length
  const pane =
    secondary === 'chat' ? undefined : (secondary ?? (onboarding ? 'pairing' : undefined))
  const exposedRoom = !pane && selected && isRoomConversation(selected) ? keyOf(selected.room) : ''
  const roomNoticeIds = inboxProjection.exposureNoticeIds.get(exposedRoom)
  useRoomNoticeExposure(roomNoticeSurface, exposedRoom, roomNoticeIds, acknowledgeInbox)
  const pendingPairRequestCount = useMemo(
    () =>
      pairRequests.filter(
        (req) => req.status === 'pending' && Date.parse(req.expiresAt) > Date.now(),
      ).length,
    [pairRequests],
  )
  const inboxCount = inboxProjection.inboxCount + pendingPairRequestCount

  useEffect(() => {
    if (mobileView === 'detail') {
      backRef.current?.focus()
      return
    }
    if (!returningToList.current) return
    returningToList.current = false
    const list = searchRef.current?.closest(roomSelector('cwi-list-pane'))
    const rowButton = `${roomSelector('cwi-row-button')}[aria-current="page"]`
    const target =
      list?.querySelector<HTMLButtonElement>(
        `${roomSelector('cwi-actions')} button[aria-current="page"]`,
      ) ??
      list?.querySelector<HTMLButtonElement>(
        `${roomSelector('cwi-feature-row')}[aria-current="page"]`,
      ) ??
      list?.querySelector<HTMLButtonElement>(rowButton) ??
      list?.querySelector<HTMLButtonElement>(`${roomSelector('cwi-space-trigger')}`) ??
      (searchRef.current?.value.trim() ? searchRef.current : undefined) ??
      list?.querySelector<HTMLHeadingElement>(`${roomSelector('cwi-list-head')} h1`)
    target?.focus()
  }, [mobileView])

  const unavailablePrivateRef = useRef<HTMLDivElement>(null)
  const emptyTitle = useId()
  const secondarySurface = useRef<HTMLDivElement>(null)
  const settingsTitleRef = useRef<HTMLHeadingElement>(null)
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

  // A chat the collaboration space's page asked for is opened as soon as this panel is up and has read the node's
  // rooms: the panel is opened for the asking, and so is mounted — or mounted again — only after it.
  const asked = useSyncExternalStore(subscribeToRoom, askedRoom, askedRoom)
  useEffect(() => {
    // Once the node's rooms were read — and not before: a room asked for before the first read is not "not kept".
    if (!asked || directory.loading || directory.failed) return
    const room = rooms.find((room) => room.room_id === asked && !room.archived)
    if (room) {
      const key = roomKey(keyOf(room))
      const row = rows.find((entry) => entry.key === key)
      if (row) setActiveSpace(spaceContext.resolveOwnerSpace(row))
      openConversation(key, true)
    }
    // …and a room this node does not keep is asked for no longer.
    answeredRoom()
  }, [asked, directory.loading, directory.failed, rooms])

  function focusSpaceForRow(row: ConversationRow | undefined) {
    if (!row) return
    if (row.kind === 'direct') {
      if (!spaceContext.isProjectedInSpace(row, currentSpace)) {
        setActiveSpace(PERSONAL_SPACE_ID)
      }
      return
    }
    setActiveSpace(spaceContext.resolveOwnerSpace(row))
  }

  function openConversation(key: string, focusHeading = false, targetSpace?: SpaceContextId) {
    if (targetSpace !== undefined) setActiveSpace(targetSpace)
    setRoomShortcut(undefined)
    setDirectFocus(focusHeading ? { key } : undefined)
    setHidden(key, undefined)
    setSelection(key)
    setSecondary('chat')
    setMobileView('detail')
  }
  function openPrivateChat(target: RoomDmScope) {
    if (!validRoomDm(target)) return
    const key = roomDmKey(target)
    const roomRow = rows.find(
      (entry) => entry.key === roomKey(`${target.hostNodeId}/${target.roomId}`),
    )
    if (roomRow) setActiveSpace(spaceContext.resolveOwnerSpace(roomRow))
    setOpenedRoomDms((current) => (current.has(key) ? current : new Map(current).set(key, target)))
    openConversation(key, true)
  }
  function openPeerChat(peer: HumanImPeer, actor: string) {
    const key = dmKey(peer.nodeId, actor)
    // Only restore the specific actor chat the user clicked; if it was hidden it
    // is not yet in `rows`, so fall back to the personal space when needed.
    setHidden(key, undefined)
    const row = rows.find((entry) => entry.key === key)
    if (row) focusSpaceForRow(row)
    else if (currentSpace !== PERSONAL_SPACE_ID) setActiveSpace(PERSONAL_SPACE_ID)
    openConversation(key, true)
  }
  function handlePeerRemoved(nodeId: string, actors: readonly string[]) {
    // Rooms the removed node hosted, rooms it owns on this node (which the
    // unbind deletes), and their private threads all disappear from this
    // device; their local state must not linger.
    const roomKeys = rooms
      .filter(
        (room) =>
          room.host_node_id === nodeId ||
          (room.host_node_id === identity.nodeId && room.owner_member_id.endsWith(`@${nodeId}`)),
      )
      .flatMap((room) => [
        roomKey(keyOf(room)),
        ...(roomDms.threads.get(keyOf(room)) ?? []).map((thread) => roomDmKey(thread)),
      ])
    const keys = [...actors.map((actor) => dmKey(nodeId, actor)), ...roomKeys]
    setDrafts((previous) => {
      let next = previous
      for (const key of keys) {
        if (!next.has(key)) continue
        if (next === previous) next = new Map(previous)
        next.delete(key)
      }
      if (next === previous) return previous
      savePluginDrafts(next, storage)
      return next
    })
    for (const key of keys) {
      forgetConversation(key)
      setHidden(key, undefined)
    }
    // Re-pairing the same node later must not inherit a stale local read or hidden chat.
    if (keys.includes(selection)) {
      setSelection('')
      setMobileView('list')
    }
    // The room list still shows the removed node's rooms until this refresh.
    directory.refresh()
  }
  async function enablePeer(peerNodeId: string) {
    const signal = scope.current?.signal
    if (!signal) return
    await api.invoke<HumanImPeer>('updatePeer', { nodeId: peerNodeId, enabled: true }, signal)
    if (!signal.aborted) reloadPeers()
  }
  const openRoom = (key: string, created?: { kind: RoomKind; parentSpaceKey?: string }) => {
    const fullKey = roomKey(key)
    const existing = rows.find((entry) => entry.key === fullKey)
    if (existing) {
      setActiveSpace(spaceContext.resolveOwnerSpace(existing))
    } else if (created) {
      setActiveSpace(
        created.kind === 'space' ? fullKey : (created.parentSpaceKey ?? PERSONAL_SPACE_ID),
      )
    }
    openConversation(fullKey)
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
    alias: (given) => {
      const row = given as ConversationRow
      return !isRoomConversation(row)
        ? (preferences.get(row.key)?.alias ?? '')
        : (aliases[keyOf(row.room)] ?? '')
    },
    saveAlias: (given, value) => {
      const row = given as ConversationRow
      return isRoomConversation(row)
        ? setAlias(keyOf(row.room), value)
        : setDirectAlias(row.key, value)
    },
    pin: (given, value) => setPinned(given.key, value),
    mute: (given, value) => setMuted(given.key, value),
    read: (given) => markChatRead(given as ConversationRow),
    remove: async (given) => {
      const row = given as ConversationRow
      if (isRoomConversation(row)) return false
      const signal = scope.current?.signal
      if (!signal) return false
      const previousMessageId =
        row.kind === 'direct'
          ? preview.data?.latest.find(
              (message) => message.peerNodeId === row.peer.nodeId && message.actorId === row.actor,
            )?.id
          : roomDms.threads.get(keyOf(row.room))?.find((message) => roomDmKey(message) === row.key)
              ?.id
      try {
        if (row.kind === 'direct') {
          await api.deleteDm({ peerNodeId: row.peer.nodeId, actorId: row.actor }, signal)
          if (signal.aborted) return false
          preview.setData((previous) =>
            previous
              ? {
                  latest: previous.latest.filter(
                    (message) =>
                      message.peerNodeId !== row.peer.nodeId || message.actorId !== row.actor,
                  ),
                  inbound: previous.inbound.filter(
                    (message) =>
                      message.peerNodeId !== row.peer.nodeId || message.actorId !== row.actor,
                  ),
                }
              : previous,
          )
        } else {
          await api.deleteRoomDm(row.scope, signal)
          if (signal.aborted) return false
          roomDmPreview.setData((previous) =>
            previous
              ? {
                  latest: previous.latest.filter((message) => roomDmKey(message) !== row.key),
                  inbound: previous.inbound.filter((message) => roomDmKey(message) !== row.key),
                }
              : previous,
          )
          setOpenedRoomDms((previous) => {
            if (!previous.has(row.key)) return previous
            const next = new Map(previous)
            next.delete(row.key)
            return next
          })
        }
      } catch {
        return false
      }
      setHidden(row.key, previousMessageId ?? '')
      updateDraft(row.key, emptyComposerDocument())
      forgetConversation(row.key)
      setSendStates((previous) => {
        if (!previous.has(row.key)) return previous
        const next = new Map(previous)
        next.delete(row.key)
        return next
      })
      if (selection === row.key) {
        setSelection('')
        setMobileView('list')
      }
      return true
    },
    room: (given, next) => {
      const row = given as ConversationRow
      if (!isRoomConversation(row)) return
      openConversation(row.key)
      setRoomShortcut({ key: row.key, pane: next })
    },
  }
  function openSecondary(next: SecondaryPane) {
    if (next === 'create') {
      setCreateIntent((current) => ({ version: current.version + 1, preset: undefined }))
    } else if (next === 'pairing') {
      setGovernanceSection('identity')
    }
    if (next === pane && mobileView === 'detail') return
    setSecondary(next)
    setMobileView('detail')
  }
  function openStartDirect() {
    setGovernanceSection('identity')
    setPairingOpen(true)
    setSecondary('pairing')
    setMobileView('detail')
  }
  function openCreateRoom(preset?: CreateRoomPreset) {
    setCreateIntent((current) => ({ version: current.version + 1, preset }))
    setSecondary('create')
    setMobileView('detail')
  }
  function openFromEmpty(next: SecondaryPane) {
    openSecondary(next)
    requestAnimationFrame(() =>
      (next === 'pairing' ? settingsTitleRef.current : secondarySurface.current)?.focus(),
    )
  }
  function refreshAll() {
    reloadPeers()
    directory.refresh()
  }
  const updateDraft = useCallback((key: string, value: ComposerDocument) => {
    setDrafts((previous) => {
      const existing = previous.get(key) ?? emptyComposerDocument()
      if (composerDocumentsEqual(existing, value)) return previous
      const next = new Map(previous)
      if (!isComposerDocumentEmpty(value)) next.set(key, value)
      else next.delete(key)
      savePluginDrafts(next, storage)
      return next
    })
  }, [])
  const updateDirectDraft = (value: ComposerDocument) => {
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
    attachmentIds?: readonly string[],
  ): Promise<HumanImMessage | undefined> {
    const signal = scope.current?.signal
    const key = privateScope ? roomDmKey(privateScope) : selectedKey
    if (!signal || sendingConversations.current.has(key)) return
    const direct = selected?.kind === 'direct' ? selected : undefined
    if (privateScope ? !validRoomDm(privateScope) : !direct) return
    if (direct && peers.find((peer) => peer.nodeId === direct.peer.nodeId)?.enabled === false)
      return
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
        attachmentIds,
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
      if (
        sent.status === 'queued' ||
        sent.status === 'failed' ||
        Boolean(selectedPeer?.health?.lastError)
      ) {
        reloadPeers()
      }
      return finishSend(sent)
    } catch (failure) {
      if (!signal.aborted) {
        setSendStates((previous) =>
          new Map(previous).set(key, { sending: false, error: errorOf(failure) }),
        )
      }
    } finally {
      sendingConversations.current.delete(key)
    }
    function finishSend(sent: HumanImMessage) {
      updateDraft(key, emptyComposerDocument())
      setSendStates((previous) => {
        const next = new Map(previous)
        next.delete(key)
        return next
      })
      return sent
    }
  }
  const sendState = sendStates.get(selectedKey)
  const renderedRooms = rows.filter(
    (row) =>
      isRoomConversation(row) &&
      row.kind !== 'voice' &&
      (row.key === selectedKey || sendingRooms.has(row.key)),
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
    // camelCase target + the workspace signal: the drawer's actions are
    // cancelled on unmount instead of leaking a per-render controller. The
    // signal is read at call time, never during render.
    const target = targetOf(infoRoom)
    infoAction = (name, params = {}) => {
      const signal = scope.current?.signal
      if (!signal) return Promise.resolve({ status: 'rejected' })
      return api
        .invoke<RoomOutcome>('roomAction', { ...target, action: name, params }, signal)
        .then((result) => {
          directory.refresh()
          return result
        })
    }
  }
  // Keep MasterDetailLayout (and any room with an in-flight send) mounted while
  // the full-height settings surface is shown, hiding the split cleanly.
  const settingsOpen = pane === 'pairing'
  return (
    <>
      {settingsOpen && (
        <section className={roomClass('cwim cwi-shell cwi-settings')} aria-label={t('title')}>
          <GovernanceSettings
            nodeId={identity.nodeId}
            actorId={identity.actorId}
            endpoint={identity.endpoint}
            pairingCode={identity.pairingCode}
            capabilities={identity.capabilities}
            reachability={
              LocalReachabilityBadge ? <LocalReachabilityBadge local={identity} t={t} /> : undefined
            }
            nodeActions={
              LocalNetworkDrawer ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-network-config-toggle=""
                  onClick={() => setNetworkDrawerOpen(true)}
                >
                  {t('peers.network.button')}
                </Button>
              ) : undefined
            }
            section={governanceSection}
            onSectionChange={setGovernanceSection}
            onClose={() => {
              setSecondary('chat')
              setMobileView('list')
            }}
            onCreateRoom={() => openCreateRoom()}
            titleRef={settingsTitleRef}
            t={t}
            identity={
              <ConnectedPeersPanel
                api={api}
                local={identity}
                peers={peers}
                t={t}
                onChanged={reloadPeers}
                onOpenChat={openPeerChat}
                onOpenRelay={(nodeId) => {
                  setRelayNodeId(nodeId)
                  setGovernanceSection('relay')
                }}
                onPeerRemoved={handlePeerRemoved}
                pairingOpen={pairingOpen}
                onPairingOpenChange={setPairingOpen}
                pairing={
                  <Pairing
                    embedded
                    focusRequest={pairingFocus}
                    local={identity}
                    api={api}
                    t={t}
                    onOpenChat={(peer: HumanImPeer) => {
                      setPairingOpen(false)
                      const actor = peer.actors[0]
                      if (actor) openPeerChat(peer, actor)
                    }}
                    onProbeComplete={reloadPeers}
                    onIdentityUpdated={(nextIdentity: HumanImIdentity) => {
                      snapshot.setData(
                        (current) =>
                          current && {
                            ...current,
                            local: nextIdentity,
                          },
                      )
                      reloadPeers()
                    }}
                    onOpenRelay={(nodeId: string) => {
                      setPairingOpen(false)
                      setRelayNodeId(nodeId)
                      setGovernanceSection('relay')
                    }}
                    onOpenNetworkSettings={
                      LocalNetworkDrawer ? () => setNetworkDrawerOpen(true) : undefined
                    }
                    onPaired={(peer: HumanImPeer) => {
                      for (const actor of peer.actors)
                        setHidden(dmKey(peer.nodeId, actor), undefined)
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
                      const actor = peer.actors[0]
                      if (actor) setSelection(dmKey(peer.nodeId, actor))
                      // Keep the pairing dialog open so the user sees the instant probe result
                      // and can finish the reciprocal exchange.
                      setPairingOpen(true)
                      setSecondary('pairing')
                      reloadPeers()
                    }}
                  />
                }
              />
            }
            hosted={<HostedRoomsPanel call={api.invoke} {...{ t, format }} />}
            relay={
              <>
                <OutboxPanel api={api} peers={peers} t={t} onChanged={reloadPeers} />
                <RelayPanel
                  api={api}
                  peers={peers}
                  t={t}
                  selectedNodeId={relayNodeId}
                  onSelectNodeId={setRelayNodeId}
                  onChanged={reloadPeers}
                />
                <PeerRoutes
                  api={api}
                  local={identity}
                  peers={peers}
                  t={t}
                  onChanged={reloadPeers}
                  onNavigateToPairing={() => {
                    setGovernanceSection('identity')
                    setPairingOpen(true)
                    setPairingFocus((version) => version + 1)
                  }}
                />
              </>
            }
            security={
              <IdentityBackupPanel
                api={api}
                t={t}
                local={identity}
                restore={false}
                onRestored={reloadPeers}
              />
            }
          />
          {LocalNetworkDrawer && networkDrawerOpen && (
            <LocalNetworkDrawer
              local={identity}
              api={api}
              t={t}
              onIdentityUpdated={(nextIdentity: HumanImIdentity) => {
                snapshot.setData(
                  (current) =>
                    current && {
                      ...current,
                      local: nextIdentity,
                    },
                )
                reloadPeers()
              }}
              onDismiss={() => setNetworkDrawerOpen(false)}
            />
          )}
        </section>
      )}
      <MasterDetailLayout
        as="section"
        hidden={settingsOpen}
        className={roomClass('cwim cwi-shell')}
        data-mobile-view={mobileView}
        data-info-open={infoRoom ? '' : undefined}
        data-audit-open={pane === 'inbox' ? '' : undefined}
        data-audit-selected={pane === 'inbox' && auditTicket ? '' : undefined}
        aria-label={t('title')}
      >
        <ConversationList
          {...{
            rows,
            pane,
            query,
            setQuery,
            inboxCount,
            onboarding,
            locale,
            t,
            searchRef,
          }}
          activeSpace={currentSpace}
          onSelectSpace={setActiveSpace}
          localNodeId={identity.nodeId}
          selected={selectedKey}
          openSpace={openSpace}
          select={(key, targetSpace) => {
            const row = rows.find((entry) => entry.key === key)
            if (targetSpace !== undefined) setActiveSpace(targetSpace)
            if (row?.kind === 'room-dm') openPrivateChat(row.scope)
            else if (row && isRoomConversation(row)) actions.room(row, 'open')
            else openConversation(key, true, targetSpace)
          }}
          actions={actions}
          setPane={openSecondary}
          onStartDirect={openStartDirect}
          onCreateRoom={openCreateRoom}
          hasPeers={peers.length > 0}
          refreshing={snapshot.busy}
          loading={directory.loading && !rows.length}
          notices={
            <>
              {snapshot.error && (
                <p className={roomClass('cwim-error')} role="status">
                  {t('refreshFailed', { reason: t(`error.${snapshot.error}`) })}
                </p>
              )}
              {directory.failed && (
                <p className={roomClass('cwim-error')} role="status">
                  {t('rooms.err.unreachable')}
                </p>
              )}
              {roomDmPreview.error && (
                <p className={roomClass('cwim-muted')} role="status">
                  {t('rooms.dm.loadFailed')}
                </p>
              )}
              {preview.error && (
                <p className={roomClass('cwim-muted')} role="status">
                  {t('conversations.previewFailed')}
                </p>
              )}
            </>
          }
          onRefresh={refreshAll}
        />
        <MasterDetailPane className={roomClass('cwi-main')} data-cw-im-detail="">
          <div className={roomClass('cwi-mobile-bar')}>
            <Button
              ref={backRef}
              variant="ghost"
              size="sm"
              className={roomClass('cwi-back')}

              onClick={() => {
                returningToList.current = true
                setMobileView('list')
              }}
            >
              <span aria-hidden="true">← </span>
              {t('conversations.back')}
            </Button>
          </div>
          <div className={roomClass('cwi-main-scroll')} hidden={Boolean(pane)}>
            {selected && !isRoomConversation(selected) ? (
              <section className={roomClass('cwi-direct')} aria-label={selected.title}>
                <header className={roomClass('cwi-chat-header cwi-direct-header')}>
                  <div className={roomClass('cwi-chat-heading')}>
                    <ConversationAvatar
                      kind={selected.kind}
                      title={selected.title}
                      id={selected.key}
                      size={36}
                    />
                    <div className={roomClass('cwi-chat-identity')}>
                      <h2 ref={directHeadingRef} tabIndex={-1}>
                        <bdi>{selected.title}</bdi>
                      </h2>
                      <p className={roomClass('cwim-muted')}>
                        {t(
                          selected.kind === 'room-dm' ? 'rooms.dm.detail' : 'conversations.direct',
                        )}
                        {(selected.kind === 'room-dm' || selected.subtitle !== selected.title) && (
                          <>
                            {' '}
                            ·{' '}
                            {selected.kind === 'room-dm' ? (
                              <button
                                type="button"
                                className={roomClass('cwi-action cwi-room-dm-source')}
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
                <Fragment key={selected.key}>
                  {renderConversationSource({
                    nodeId:
                      selected.kind === 'room-dm'
                        ? selected.scope.peerNodeId
                        : selected.peer.nodeId,
                    actor: selected.kind === 'room-dm' ? selected.scope.actorId : selected.actor,
                    authorName: selected.kind === 'room-dm' ? selected.title : undefined,
                    recipientName: selected.title,
                    privateScope: selected.kind === 'room-dm' ? selected.scope : undefined,
                    ...(selected.kind === 'direct'
                      ? {
                          peerHealthError: selectedPeer?.health?.lastError,
                          onOpenNodeSettings: () => openSecondary('pairing'),
                          uploadAttachment: uploadDmAttachment,
                          renderAttachments: renderDmAttachments
                            ? ({ messageId, attachments }) =>
                                renderDmAttachments({
                                  peerNodeId: selected.peer.nodeId,
                                  actorId: selected.actor,
                                  messageId,
                                  attachments,
                                })
                            : undefined,
                          ...(selectedPeer?.enabled === false
                            ? {
                                peerDisabled: true,
                                onEnablePeer: () => enablePeer(selected.peer.nodeId),
                              }
                            : {}),
                        }
                      : {}),
                    draft: drafts.get(selected.key) ?? emptyComposerDocument(),
                    setDraft: updateDirectDraft,
                    sending: sendState?.sending ?? false,
                    sendError: sendState?.error,
                    readVisible: !pane,
                    onRead: (id: string) => readMessage(selected.key, id),
                    onReceived: receiveDms,
                    send: (text: string, attachmentIds?: readonly string[]) =>
                      send(
                        text,
                        selected.kind === 'room-dm' ? selected.scope : undefined,
                        attachmentIds,
                      ),
                    refresh,
                    t,
                    locale,
                  })}
                </Fragment>
              </section>
            ) : (
              !selected &&
              (directory.loading || privateChatUnavailable || selection ? (
                <div
                  className={roomClass('cwi-placeholder cwim-muted')}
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
                <section
                  className={roomClass('cwi-placeholder cwi-empty-state')}
                  aria-labelledby={emptyTitle}
                >
                  <svg
                    className={roomClass('cwi-empty-mark')}
                    viewBox="0 0 48 48"
                    fill="none"
                    aria-hidden="true"
                  >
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
                  <nav
                    className={roomClass('cwi-empty-actions')}
                    aria-label={t('conversations.tools')}
                  >
                    <Button variant="primary" onClick={() => openFromEmpty('create')}>
                      {t('rooms.create')}
                    </Button>
                    <Button variant="ghost" onClick={() => openFromEmpty('pairing')}>
                      {t('nav.pairing')}
                    </Button>
                  </nav>
                </section>
              ))
            )}
            {renderedRooms.map(
              (row) =>
                isRoomConversation(row) && (
                  <div
                    className={roomClass(
                      row.kind === 'group' || row.kind === 'channel' ? 'cwr cwr-chat-frame' : 'cwr',
                    )}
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
                      newRoomId={newRoomId}
                      room={row.room}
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
                      drafts={drafts}
                      setDraft={updateDraft}
                      trackSend={(sending) => trackRoomSend(row.key, sending)}
                      readVisible={!pane && row.key === selectedKey}
                      onRead={(id) => readMessage(row.key, id)}
                      openDirect={({ nodeId, actor }) => {
                        const key = dmKey(nodeId, actor)
                        focusSpaceForRow(rows.find((entry) => entry.key === key))
                        openConversation(key, true)
                      }}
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
          {pane && pane !== 'pairing' && (
            <div
              className={roomClass('cwi-main-scroll')}
              key={pane}
              ref={secondarySurface}
              tabIndex={-1}
            >
              {pane === 'inbox' ? (
                <Inbox
                  entries={inboxProjection.entries}
                  activeInvites={inboxProjection.activeInvites}
                  pairRequests={pairRequests}
                  acknowledge={acknowledgeInbox}
                  {...{ t, format, locale, setAlias }}
                  call={api.invoke}
                  reload={directory.refresh}
                  onPeerChanged={reloadPeers}
                  open={openRoom}
                  migrate={(key) => {
                    openRoom(key)
                    setRoomShortcut({ key: roomKey(key), pane: 'manage' })
                  }}
                  aliasOf={(room) => aliases[`${room.host_node_id}/${room.room_id}`] ?? ''}
                  selected={auditTicket}
                  onSelect={setAuditTicket}
                  localNodeId={identity.nodeId}
                />
              ) : (
                <div className={roomClass('cwr cwr-stack')}>
                  <CreateRoom
                    key={createIntent.version}
                    {...roomProps}
                    newRoomId={newRoomId}
                    initialKind={createIntent.preset?.kind}
                    parentSpace={createIntent.preset?.parentSpace}
                    open={openRoom}
                    reload={directory.refresh}
                    done={() => setSecondary('chat')}
                  />
                </div>
              )}
            </div>
          )}
        </MasterDetailPane>
        {pane === 'inbox' && (
          <MasterDetailPane as="aside" className={roomClass('cwi-audit-pane')}>
            <InboxAudit
              selection={auditTicket}
              t={t}
              format={format}
              onClose={() => setAuditTicket(undefined)}
            />
          </MasterDetailPane>
        )}
        {infoRoom && (
          <MasterDetailPane
            as="aside"
            className={roomClass('cwi-info-pane')}
            aria-label={t('rooms.info.title')}
          >
            {/* Keyed per room: a failed leave in one room must not leak its
                feedback or the fallback button into the next room's drawer. */}
            <RoomInfoPanel
              key={keyOf(infoRoom)}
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
      </MasterDetailLayout>
    </>
  )
}

export interface ImPageProps {
  api: WorkspaceApi
  t: Translate
  locale: string
  initialPane?: SecondaryPane | 'chat' | undefined
  initialSection?: GovernanceSection | undefined
  navigationRequest?: number
  openSpace?: () => void
  errorOf: (failure: unknown) => string
  storage: Storage | undefined
  newRoomId: () => string
  uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']>
  uploadDmAttachment?: ImWorkspaceProps['uploadDmAttachment']
  components: WorkspaceComponents
}

export function ImPage({
  api,
  t,
  locale,
  initialPane,
  initialSection,
  navigationRequest,
  openSpace,
  errorOf,
  storage,
  newRoomId,
  uploadRoomAttachment,
  uploadDmAttachment,
  components,
}: ImPageProps) {
  const [refresh, setRefresh] = useState(0)
  const [secondary, setSecondary] = useState<SecondaryPane | 'chat' | undefined>(initialPane)
  useEffect(() => {
    if (navigationRequest && initialPane) setSecondary(initialPane)
  }, [navigationRequest, initialPane])
  const snapshot = useWorkspaceRead(api.snapshot, refresh, { poll: true }, errorOf)
  const reloadPeers = () => setRefresh((version) => version + 1)
  const { IdentityBackupPanel } = components
  return (
    <>
      {snapshot.data ? (
        <ImWorkspace
          key={snapshot.data.local.nodeId}
          api={api}
          t={t}
          locale={locale}
          identity={snapshot.data.local}
          peers={snapshot.data.peers}
          refresh={refresh}
          snapshot={snapshot}
          reloadPeers={reloadPeers}
          secondary={secondary}
          setSecondary={setSecondary}
          initialSection={initialSection}
          navigationRequest={navigationRequest}
          openSpace={openSpace}
          errorOf={errorOf}
          storage={storage}
          newRoomId={newRoomId}
          uploadRoomAttachment={uploadRoomAttachment}
          uploadDmAttachment={uploadDmAttachment}
          components={components}
        />
      ) : (
        <section className={roomClass('cwim')} aria-label={t('title')}>
          <div className={roomClass('cwim-page')}>
            <header className={roomClass('cwim-topbar')}>
              <h1>{t('conversations.title')}</h1>
              <div className={roomClass('cwi-actions')} aria-label={t('conversations.tools')}>
                <Button disabled={snapshot.busy} onClick={reloadPeers}>
                  {t('refresh')}
                </Button>
              </div>
            </header>
            {snapshot.error ? (
              <>
                <p className={roomClass('cwim-error')} role="alert">
                  {t('refreshFailed', { reason: t(`error.${snapshot.error}`) })}
                </p>
                <IdentityBackupPanel api={api} t={t} restore onRestored={reloadPeers} />
              </>
            ) : (
              <p className={roomClass('cwim-muted')} role="status">
                {t('loading')}
              </p>
            )}
          </div>
        </section>
      )}
    </>
  )
}
