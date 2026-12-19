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
} from 'react'
import { Button, useToast } from '../primitives/index.js'
import { MasterDetailLayout, MasterDetailPane } from '../patterns/MasterDetailLayout.js'
import {
  composerDocumentsEqual,
  emptyComposerDocument,
  isComposerDocumentEmpty,
  type ComposerDocument,
} from '../patterns/composerDocument.js'
import { conversationRows, resolveConversation } from './conversationRows.js'
import {
  dmKey,
  isRoomConversation,
  roomKey,
  type ConversationRow,
  type HumanImIdentity,
  type HumanImPeer,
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
  type FormatDate,
  keyOf,
  type HumanImMessage,
  type MigrationAttempt,
  type RoomAction,
  type RoomCall,
  type RoomOutcome,
  type RoomsPanelProps,
  type RoomView,
} from './rooms/types.js'
import { useRoomNoticeExposure, type AcknowledgeInbox } from './rooms/noticeExposure.js'
import { useRoomDateFormat } from './rooms/dateFormat.js'
import { useRoomDirectory } from './rooms/directory.js'
import { CreateRoom, DirectConversation, Inbox, RoomDetail } from './rooms/index.js'
import { RoomInfoPanel } from './rooms/infoPanel.js'
import { SpaceAccessBanner } from './rooms/inbox.js'
import { roomClass, roomSelector } from './rooms/classes.js'
import { ConversationAvatar, ConversationList, type SecondaryPane } from './conversationList.js'
import { type ConversationActions, type RoomShortcut } from './conversationActions.js'
import { loadPluginDrafts, savePluginDrafts } from './drafts.js'
import { useRoomAliases } from './useRoomAliases.js'
import { useConversationPreferences } from './useConversationPreferences.js'
import { useLocalRead } from './useLocalRead.js'
import { hasUnreadDm } from './localRead.js'
import { answeredRoom, askedRoom, subscribeToRoom } from './roomRequest.js'

const WORKSPACE_POLL_MS = 5_000

type WorkspaceAdminApi = Pick<WorkspaceApi, 'invoke' | 'pair'>

export interface GovernanceSettingsProps {
  nodeId: string
  actorId: string
  endpoint: string
  t: Translate
  identity: ReactNode
  hosted: ReactNode
  relay: ReactNode
  security: ReactNode
}

export interface HostedRoomsPanelProps {
  call: RoomCall
  format: FormatDate
  t: Translate
}

export interface IdentityBackupPanelProps {
  api: WorkspaceAdminApi
  t: Translate
  restore: boolean
  onRestored: () => void
}

export interface PairingProps {
  local: HumanImIdentity
  api: WorkspaceAdminApi
  t: Translate
  onPaired: (peer: HumanImPeer) => void
  onOpenChat: (peer: HumanImPeer) => void
}

export interface PeerRoutesProps {
  api: WorkspaceAdminApi
  local: HumanImIdentity
  peers: readonly HumanImPeer[]
  t: Translate
}

export interface RelayPanelProps {
  api: WorkspaceAdminApi
  peers: readonly HumanImPeer[]
  t: Translate
}

export interface VoiceCallBarProps {
  roomTitle: string
  canSpeak: boolean
  openRoom: () => void
}

export interface VoiceRosterProps {
  roomId: string
  hostNodeId: string
}

type VoiceRoomSlotProps = Parameters<NonNullable<RoomsPanelProps['renderVoice']>>[0]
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
  Pairing: ComponentType<PairingProps>
  PeerRoutes: ComponentType<PeerRoutesProps>
  RelayPanel: ComponentType<RelayPanelProps>
  renderVoiceCallBar: (props: VoiceCallBarProps) => ReactNode
  renderVoiceRoster: (props: VoiceRosterProps) => ReactNode
  renderVoiceRoom: (
    props: VoiceRoomSlotProps,
    onCallFailure: (message: string) => void,
  ) => ReactNode
  renderRoomAttachments: (props: RoomAttachmentSlotProps) => ReactNode
  renderWorkbench: () => ReactNode
  renderConversationSource: (props: ConversationSourceSlotProps) => ReactNode
}

export interface WorkspaceVoiceSession {
  memberId: string
  call: {
    roomId: string
    hostNodeId: string
    setSpeakPermission(allowed: boolean): void
  }
}

export interface WorkspaceVoiceSessions {
  getActive(): WorkspaceVoiceSession | undefined
  subscribe(listener: () => void): () => void
  leave(session?: WorkspaceVoiceSession): void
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
  pair(code: string, signal: AbortSignal): Promise<HumanImPeer>
  snapshot(signal: AbortSignal): Promise<WorkspaceSnapshot>
  chatPreviews(
    signal: AbortSignal,
  ): Promise<{ latest: HumanImMessage[]; inbound: HumanImMessage[] }>
  roomDmPreviews(signal: AbortSignal): Promise<RoomDmPreviews>
  send(
    recipient: { peerNodeId: string; actorId: string },
    text: string,
    signal: AbortSignal,
  ): Promise<HumanImMessage>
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
  pendingReviews: number
  sessions: WorkspaceVoiceSessions
  openSpace: () => void
  errorOf: (failure: unknown) => string
  storage: Storage | undefined
  newRoomId: () => string
  uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']>
  components: WorkspaceComponents
}

function callRoomOf(
  session: WorkspaceVoiceSession,
  rooms: readonly RoomView[],
  ownId: string,
): RoomView | undefined {
  if (session.memberId !== ownId) return undefined
  return rooms.find(
    (room) =>
      room.kind === 'voice' &&
      !room.archived &&
      room.room_id === session.call.roomId &&
      room.host_node_id === session.call.hostNodeId,
  )
}

const maySpeakIn = (room: RoomView): boolean =>
  room.voice_speak_policy === 'all' || room.role !== 'member'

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
    pendingReviews,
    sessions,
    openSpace,
    errorOf,
    storage,
    newRoomId,
    uploadRoomAttachment,
    components,
  } = props
  const {
    GovernanceSettings,
    HostedRoomsPanel,
    IdentityBackupPanel,
    Pairing,
    PeerRoutes,
    RelayPanel,
    renderVoiceCallBar,
    renderVoiceRoster,
    renderVoiceRoom,
    renderRoomAttachments,
    renderWorkbench,
    renderConversationSource,
  } = components
  const [query, setQuery] = useState('')
  const notify = useToast()
  const [selection, setSelection] = useState('')
  const [mobileView, setMobileView] = useState<'list' | 'detail'>(() =>
    secondary && secondary !== 'chat' ? 'detail' : 'list',
  )
  const [drafts, setDrafts] = useState<Map<string, ComposerDocument>>(() =>
    loadPluginDrafts(storage),
  )
  const [migrationAttempts, setMigrationAttempts] = useState(
    () => new Map<string, MigrationAttempt>(),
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
  const { aliases, setAlias } = useRoomAliases(identity.nodeId, storage)
  const {
    preferences,
    setAlias: setDirectAlias,
    setPinned,
    setMuted,
  } = useConversationPreferences(identity.nodeId, storage)
  const [roomShortcut, setRoomShortcut] = useState<{ key: string; pane: RoomShortcut }>()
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
  // The call is the plugin's, and goes on after this panel is closed: it is ended by the plugin, and here only
  // when its room is gone.
  const voiceSessions = sessions
  const activeVoice = useSyncExternalStore(voiceSessions.subscribe, voiceSessions.getActive)
  const activeRoom = activeVoice
    ? callRoomOf(activeVoice, rooms, `${identity.actorId}@${identity.nodeId}`)
    : undefined
  const voiceKey = activeRoom && roomKey(keyOf(activeRoom))
  const canSpeakInCall = Boolean(activeRoom && maySpeakIn(activeRoom))
  useEffect(() => {
    if (!activeVoice) return
    // Synchronize room membership with the live media session.
    if (voiceKey) activeVoice.call.setSpeakPermission(canSpeakInCall)
    // A call whose room is gone from the node is ended — once the node's rooms were read, and not before or
    // instead of a read that failed: a call may have been started in the other panel, and this one has read
    // nothing yet.
    else if (!directory.loading && !directory.failed) voiceSessions.leave(activeVoice)
  }, [activeVoice, voiceKey, canSpeakInCall, voiceSessions, directory.loading, directory.failed])
  const [sendingRooms, setSendingRooms] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [infoOpen, setInfoOpen] = useState(false)
  const toggleInfo = useCallback(() => setInfoOpen((open) => !open), [])
  const roomProps: RoomsPanelProps = {
    call: api.invoke,
    localActor: identity,
    peers,
    t,
    locale,
    renderVoice: (props) => renderVoiceRoom(props, (message: string) => notify({ message })),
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
      list?.querySelector<HTMLButtonElement>(
        `${roomSelector('cwi-space-toggle')}[data-current-child]`,
      ) ??
      (searchRef.current?.value.trim() ? searchRef.current : undefined) ??
      list?.querySelector<HTMLHeadingElement>(`${roomSelector('cwi-list-title')} h1`)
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

  // A chat the collaboration space's page asked for is opened as soon as this panel is up and has read the node's
  // rooms: the panel is opened for the asking, and so is mounted — or mounted again — only after it.
  const asked = useSyncExternalStore(subscribeToRoom, askedRoom, askedRoom)
  useEffect(() => {
    // Once the node's rooms were read — and not before: a room asked for before the first read is not "not kept".
    if (!asked || directory.loading || directory.failed) return
    const room = rooms.find((room) => room.room_id === asked && !room.archived)
    if (room) openConversation(roomKey(keyOf(room)), true)
    // …and a room this node does not keep is asked for no longer.
    answeredRoom()
  }, [asked, directory.loading, directory.failed, rooms])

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
    room: (given, next) => {
      const row = given as ConversationRow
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
      api
        .invoke<RoomOutcome>('roomAction', { ...target, action: name, params }, signal)
        .then((result) => {
          directory.refresh()
          return result
        })
  }
  return (
    <MasterDetailLayout
      as="section"
      className={roomClass('cwim cwi-shell')}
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
        openSpace={openSpace}
        callMembers={
          activeVoiceRow?.kind === 'voice'
            ? renderVoiceRoster({
                roomId: activeVoiceRow.room.room_id,
                hostNodeId: activeVoiceRow.room.host_node_id,
              })
            : undefined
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
                      {t(selected.kind === 'room-dm' ? 'rooms.dm.detail' : 'conversations.direct')}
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
                    selected.kind === 'room-dm' ? selected.scope.peerNodeId : selected.peer.nodeId,
                  actor: selected.kind === 'room-dm' ? selected.scope.actorId : selected.actor,
                  authorName: selected.kind === 'room-dm' ? selected.title : undefined,
                  privateScope: selected.kind === 'room-dm' ? selected.scope : undefined,
                  draft: drafts.get(selected.key) ?? emptyComposerDocument(),
                  setDraft: updateDirectDraft,
                  sending: sendState?.sending ?? false,
                  sendError: sendState?.error,
                  readVisible: !pane,
                  onRead: (id: string) => readMessage(selected.key, id),
                  onReceived: receiveDms,
                  send: (text: string) =>
                    send(text, selected.kind === 'room-dm' ? selected.scope : undefined),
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
          <div
            className={roomClass('cwi-main-scroll')}
            key={pane}
            ref={secondarySurface}
            tabIndex={-1}
          >
            {pane === 'pairing' ? (
              <div className={roomClass('cwim-page')}>
                <GovernanceSettings
                  nodeId={identity.nodeId}
                  actorId={identity.actorId}
                  endpoint={identity.endpoint}
                  t={t}
                  identity={
                    <Pairing
                      local={identity}
                      api={api}
                      t={t}
                      onOpenChat={(peer: HumanImPeer) => {
                        if (peer.actors[0])
                          openConversation(dmKey(peer.nodeId, peer.actors[0]), true)
                      }}
                      onPaired={(peer: HumanImPeer) => {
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
                  }
                  hosted={<HostedRoomsPanel call={api.invoke} {...{ t, format }} />}
                  relay={
                    <>
                      <RelayPanel api={api} peers={peers} t={t} />
                      <PeerRoutes api={api} local={identity} peers={peers} t={t} />
                    </>
                  }
                  security={
                    <IdentityBackupPanel api={api} t={t} restore={false} onRestored={reloadPeers} />
                  }
                />
              </div>
            ) : pane === 'workbench' ? (
              renderWorkbench()
            ) : (
              <div className={roomClass('cwr cwr-stack')}>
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
                    newRoomId={newRoomId}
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
        <MasterDetailPane
          as="aside"
          className={roomClass('cwi-info-pane')}
          aria-label={t('rooms.info.title')}
        >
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
        <div className={roomClass('cwi-call-bar')}>
          {renderVoiceCallBar({
            roomTitle: activeVoiceRow.title,
            canSpeak: canSpeakInCall,
            openRoom: () => openConversation(activeVoiceRow.key),
          })}
        </div>
      )}
    </MasterDetailLayout>
  )
}

export interface WorkspaceWorkbenchApi {
  reviewCount(signal: AbortSignal): Promise<number>
}

export interface ImPageProps {
  api: WorkspaceApi
  workbenchApi: WorkspaceWorkbenchApi
  t: Translate
  locale: string
  initialPane?: SecondaryPane | 'chat' | undefined
  sessions: WorkspaceVoiceSessions
  openSpace: () => void
  errorOf: (failure: unknown) => string
  storage: Storage | undefined
  newRoomId: () => string
  uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']>
  components: WorkspaceComponents
}

export function ImPage({
  api,
  workbenchApi,
  t,
  locale,
  initialPane,
  sessions,
  openSpace,
  errorOf,
  storage,
  newRoomId,
  uploadRoomAttachment,
  components,
}: ImPageProps) {
  const [refresh, setRefresh] = useState(0)
  const [secondary, setSecondary] = useState<SecondaryPane | 'chat' | undefined>(initialPane)
  const snapshot = useWorkspaceRead(api.snapshot, refresh, { poll: true }, errorOf)
  const reviewCount = useWorkspaceRead(workbenchApi.reviewCount, refresh, { poll: true }, errorOf)
  const pendingReviews = reviewCount.error ? 0 : (reviewCount.data ?? 0)
  const reloadPeers = () => setRefresh((version) => version + 1)
  const { renderWorkbench, IdentityBackupPanel } = components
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
          pendingReviews={pendingReviews}
          sessions={sessions}
          openSpace={openSpace}
          errorOf={errorOf}
          storage={storage}
          newRoomId={newRoomId}
          uploadRoomAttachment={uploadRoomAttachment}
          components={components}
        />
      ) : (
        <section className={roomClass('cwim')} aria-label={t('title')}>
          <div className={roomClass('cwim-page')}>
            <header className={roomClass('cwim-topbar')}>
              <h1>{t('conversations.title')}</h1>
              <div className={roomClass('cwi-actions')} aria-label={t('conversations.tools')}>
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
              renderWorkbench()
            ) : snapshot.error ? (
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
