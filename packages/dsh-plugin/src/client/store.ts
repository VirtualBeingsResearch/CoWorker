import type {
  ActiveView,
  ChannelNotificationLevel,
  ChannelView,
  ClientContext,
  CoworkerCredentials,
  CoworkerDetail,
  CoworkerUiState,
  CoworkerView,
  DshConversationSummary,
  DshModelProvider,
  DshModelsCatalog,
  RoomMemberInput,
  RoomUpdatePatch,
  RoomView,
  ToastView,
  UiAttachment,
  UiMessage,
} from './types.js'

const EMPTY_STATE: CoworkerUiState = {
  ready: false,
  loading: false,
  error: null,
  config: null,
  coworkers: [],
  details: {},
  capabilities: { presets: [], subagents: [] },
  dshModels: { defaultModel: null, providers: [] },
  activeCoworkerId: null,
  activeChannelId: 'main',
  view: 'chat',
  panelVisible: false,
  messages: {},
  unread: {},
  totalUnread: 0,
  onlineCount: 0,
  toasts: [],
  roomCursors: {},
  settingsSaved: false,
  pendingSends: 0,
  userProfile: { name: '', prompted: false },
  notificationLevels: {},
  silentMentionAll: {},
  channelAliases: {},
  mentionedChannels: {},
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function messageKey(coworkerId: string, channelId: string): string {
  return `${coworkerId}::${channelId}`
}

const MENTION_ALL_TOKENS = new Set(['all', 'everyone', '所有人'])

/**
 * Extract Unicode mention tokens from a draft.
 *
 * Text such as `@长庚` or `@所有人` is a single token even without whitespace,
 * and sentence punctuation directly after the name is not part of the token.
 */
export function extractMentions(value: string): string[] {
  const out: string[] = []
  for (const match of value.matchAll(/@([^\s@]+)/g)) {
    const raw = (match[1] ?? '').replace(/[,，。！？!?;:)）]+$/g, '')
    if (!raw) continue
    const normalized = MENTION_ALL_TOKENS.has(raw.toLowerCase()) ? 'all' : raw
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}

function asUserProfile(raw: unknown): { name: string; prompted: boolean } {
  const profile = record(raw)
  return {
    name: text(profile['name']).trim(),
    prompted: profile['prompted'] === true,
  }
}

function notificationLevelsOf(raw: unknown): Record<string, ChannelNotificationLevel> {
  const out: Record<string, ChannelNotificationLevel> = {}
  for (const [key, value] of Object.entries(record(raw))) {
    const normalizedKey = key.trim()
    if (!normalizedKey) continue
    if (value === 'all' || value === 'mentions' || value === 'off') out[normalizedKey] = value
  }
  return out
}

function silentMentionAllOf(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const key of array(raw)) {
    const value = String(key).trim()
    if (value) out[value] = true
  }
  return out
}

function channelAliasesOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record(raw))) {
    const normalizedKey = key.trim()
    const alias = text(value).trim()
    if (normalizedKey && alias) out[normalizedKey] = alias
  }
  return out
}

function asMessage(raw: unknown, coworkerId: string, channelId: string): UiMessage | null {
  const item = record(raw)
  const id = text(item['id']) || text(item['message_id'])
  if (!id) return null
  return {
    id,
    coworkerId,
    channelId,
    actor: text(item['actor'], 'main'),
    ...(text(item['actorName'] ?? item['actor_name'])
      ? { actorName: text(item['actorName'] ?? item['actor_name']) }
      : {}),
    text: text(item['text'] ?? item['content']),
    timestamp: text(item['timestamp'] ?? item['created_at']) || new Date().toISOString(),
    fromUser: item['fromUser'] === true || item['from_user'] === true,
    attachments: Array.isArray(item['attachments']) ? item['attachments'] : [],
    ...(Array.isArray(item['mentions']) ? { mentions: item['mentions'].map(String) } : {}),
    ...(item['pending'] === true ? { pending: true } : {}),
    ...(item['failed'] === true ? { failed: true } : {}),
    ...(text(item['error']) ? { error: text(item['error']) } : {}),
  }
}

/** Millisecond value of a message timestamp; an unusable stamp sorts first. */
function timestampOf(message: UiMessage): number {
  const value = Date.parse(message.timestamp)
  return Number.isFinite(value) ? value : 0
}

function asChannel(raw: unknown): ChannelView | null {
  const item = record(raw)
  const id = text(item['id'])
  if (!id) return null
  const kindRaw = text(item['kind'], 'dm')
  const kind: ChannelView['kind'] =
    kindRaw === 'main' || kindRaw === 'sprite' || kindRaw === 'room' ? kindRaw : 'dm'
  return {
    id,
    kind,
    label: text(item['label'], id),
    ...(text(item['status']) ? { status: text(item['status']) } : {}),
    ...(item['thinking'] === true ? { thinking: true } : {}),
    ...(Array.isArray(item['members'])
      ? {
          members: item['members'].filter(
            (member) => member && typeof member === 'object',
          ) as Array<Record<string, unknown>>,
        }
      : {}),
    ...(text(item['defaultUnmentionedPolicy'] ?? item['default_unmentioned_policy'])
      ? {
          defaultUnmentionedPolicy: text(
            item['defaultUnmentionedPolicy'] ?? item['default_unmentioned_policy'],
          ),
        }
      : {}),
    ...(typeof item['defaultLabel'] === 'string' ? { defaultLabel: item['defaultLabel'] } : {}),
    ...(text(item['alias']) ? { alias: text(item['alias']) } : {}),
    ...(text(item['model']) ? { model: text(item['model']) } : {}),
    ...(text(item['identityName']) ? { identityName: text(item['identityName']) } : {}),
  }
}

function asRoom(raw: unknown): RoomView | null {
  const item = record(raw)
  const id = text(item['id'])
  if (!id) return null
  return {
    id,
    name: text(item['name'], id),
    description: text(item['description']),
    members: Array.isArray(item['members'])
      ? (item['members'].filter((member) => member && typeof member === 'object') as Array<
          Record<string, unknown>
        >)
      : [],
    ...(text(item['default_unmentioned_policy'] ?? item['defaultUnmentionedPolicy'])
      ? {
          default_unmentioned_policy: text(
            item['default_unmentioned_policy'] ?? item['defaultUnmentionedPolicy'],
          ),
        }
      : {}),
    ...(typeof item['max_auto_hops'] === 'number'
      ? { max_auto_hops: item['max_auto_hops'] }
      : typeof item['maxAutoHops'] === 'number'
        ? { maxAutoHops: item['maxAutoHops'] }
        : {}),
    ...(text(item['updated_at']) ? { updated_at: text(item['updated_at']) } : {}),
  }
}

function asDshModels(raw: unknown): DshModelsCatalog {
  const item = record(raw)
  const providers: DshModelProvider[] = array(item['providers'])
    .map((entry) => record(entry))
    .map((provider) => {
      const id = text(provider['id'] ?? provider['name']).trim()
      if (!id) return null
      return {
        id,
        name: text(provider['name'], id),
        models: array(provider['models'])
          .map((model) => record(model))
          .map((model) => {
            const modelId = text(model['id']).trim()
            return modelId ? { id: modelId, name: text(model['name'], modelId) } : null
          })
          .filter((model): model is { id: string; name: string } => model !== null),
      }
    })
    .filter((provider): provider is DshModelProvider => provider !== null)
  const rawDefault = record(item['defaultModel'])
  const provider = text(rawDefault['provider']).trim()
  const model = text(rawDefault['model']).trim()
  return {
    defaultModel: provider && model ? { provider, model } : null,
    providers,
  }
}

function asCoworker(raw: unknown): CoworkerView | null {
  const item = record(raw)
  const id = text(item['id'])
  if (!id) return null
  const statusRaw = text(item['status'], 'offline')
  const status: CoworkerView['status'] =
    statusRaw === 'online' || statusRaw === 'connecting' || statusRaw === 'error'
      ? statusRaw
      : 'offline'
  const modeRaw = text(item['mode'], 'direct')
  return {
    id,
    displayName: text(item['displayName'], id),
    mode: modeRaw === 'relay' || modeRaw === 'local' ? modeRaw : 'direct',
    baseUrl: text(item['baseUrl']),
    enabled: item['enabled'] !== false,
    online: item['online'] === true,
    status,
    participantId: text(item['participantId']) || null,
    latencyMs: typeof item['latencyMs'] === 'number' ? item['latencyMs'] : null,
    detail: text(item['detail']) || null,
    permissionsMode:
      text(item['permissionsMode']) === 'deny' || text(item['permissionsMode']) === 'delegate'
        ? (text(item['permissionsMode']) as CoworkerView['permissionsMode'])
        : 'user',
    approvalsReviewer:
      text(item['approvalsReviewer']) === 'coworker' || text(item['approvalsReviewer']) === 'none'
        ? (text(item['approvalsReviewer']) as CoworkerView['approvalsReviewer'])
        : 'user',
    actorId: text(item['actorId'], 'standard'),
    tokenConfigured: item['tokenConfigured'] === true,
    adminTokenConfigured: item['adminTokenConfigured'] === true,
    local:
      item['local'] && typeof item['local'] === 'object'
        ? (item['local'] as CoworkerView['local'])
        : null,
  }
}

export interface CoworkerStoreOptions {
  readonly notify?: (toast: ToastView) => void
}

/** Observable UI store shared by every slot. */
export class CoworkerStore {
  private state: CoworkerUiState = EMPTY_STATE
  private readonly listeners = new Set<() => void>()
  private readonly ctx: ClientContext
  private readonly options: CoworkerStoreOptions
  private disposed = false
  private hostRouteGone = false
  /** `coworkerId::channelId` rooms with a history request in flight. */
  private readonly historyLoads = new Set<string>()

  constructor(ctx: ClientContext, options: CoworkerStoreOptions = {}) {
    this.ctx = ctx
    this.options = options
  }

  getSnapshot = (): CoworkerUiState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<CoworkerUiState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private async call<T>(endpoint: string, payload: unknown = {}): Promise<T> {
    const result = await this.ctx.connection.rpc.call('/coworker', endpoint, payload)
    if (!result.ok) throw new Error(result.error.message)
    return result.value as T
  }

  /**
   * Global sidebar badge total.
   *
   * `off` channels stay out of the total entirely; `mentions` channels only
   * count once they explicitly mention the user.
   */
  private totalUnreadOf(
    unread: Record<string, Record<string, number>>,
    levels: Record<string, ChannelNotificationLevel> = this.state.notificationLevels,
    mentioned: Record<string, boolean> = this.state.mentionedChannels,
  ): number {
    let total = 0
    for (const [coworkerId, channels] of Object.entries(unread)) {
      for (const [channelId, count] of Object.entries(channels)) {
        const value = Number(count)
        if (!Number.isFinite(value) || value <= 0) continue
        const key = messageKey(coworkerId, channelId)
        const level = levels[key] ?? 'all'
        if (level === 'off') continue
        if (level === 'mentions' && mentioned[key] !== true) continue
        total += value
      }
    }
    return total
  }

  private onlineCountOf(coworkers: CoworkerView[]): number {
    return coworkers.filter((coworker) => coworker.online).length
  }

  /** True when the last failed baseline was specifically a missing Host route. */
  get hostUnavailable(): boolean {
    return this.hostRouteGone
  }

  async loadBaseline(): Promise<boolean> {
    if (this.disposed) return false
    this.set({ loading: true, error: null })
    try {
      const value = record(await this.call<Record<string, unknown>>('baseline'))
      const configValue = record(value['config'])
      const userProfile = asUserProfile(configValue['userProfile'])
      const notificationLevels = notificationLevelsOf(configValue['channelNotifications'])
      const silentMentionAll = silentMentionAllOf(configValue['silentMentionAll'])
      const channelAliases = channelAliasesOf(configValue['channelAliases'])
      const coworkers = array(value['coworkers'])
        .map(asCoworker)
        .filter((item): item is CoworkerView => item !== null)
      const details: Record<string, CoworkerDetail> = {}
      const messages: Record<string, UiMessage[]> = { ...this.state.messages }
      const unread: Record<string, Record<string, number>> = { ...this.state.unread }
      for (const rawDetail of array(value['details'])) {
        const detail = record(rawDetail)
        const coworkerId = text(detail['coworkerId'])
        if (!coworkerId) continue
        const channels = array(detail['channels'])
          .map(asChannel)
          .filter((item): item is ChannelView => item !== null)
        const rooms = array(detail['rooms'])
          .map(asRoom)
          .filter((item): item is RoomView => item !== null)
        const attention = record(detail['attention'])
        details[coworkerId] = {
          coworkerId,
          channels: channels.length > 0 ? channels : [{ id: 'main', kind: 'main', label: '' }],
          rooms,
          attention: Object.keys(attention).length > 0 ? attention : null,
        }
        const rawMessages = record(detail['messages'])
        for (const [channelId, list] of Object.entries(rawMessages)) {
          const key = messageKey(coworkerId, channelId)
          const converted = array(list)
            .map((item) => asMessage(item, coworkerId, channelId))
            .filter((item): item is UiMessage => item !== null)
          const existing = messages[key] ?? []
          const pending = existing.filter((item) => item.pending || item.failed)
          const merged = new Map(converted.map((item) => [item.id, item]))
          for (const item of pending) merged.set(item.id, item)
          messages[key] = [...merged.values()]
        }
      }
      const hub = record(value['hub'])
      for (const rawState of array(hub['coworkers'])) {
        const state = record(rawState)
        const coworkerId = text(state['coworkerId'])
        if (!coworkerId) continue
        unread[coworkerId] = {
          ...(unread[coworkerId] ?? {}),
          ...(record(state['unread']) as Record<string, number>),
        }
      }
      const capabilities = record(value['capabilities'])
      const dshModels = asDshModels(value['models'])
      const activeExists = coworkers.some((coworker) => coworker.id === this.state.activeCoworkerId)
      const active =
        (activeExists ? this.state.activeCoworkerId : null) ??
        coworkers.find((coworker) => coworker.online)?.id ??
        coworkers[0]?.id ??
        null
      const activeDetail = active ? details[active] : undefined
      const activeChannelId =
        activeDetail?.channels.some((channel) => channel.id === this.state.activeChannelId) === true
          ? this.state.activeChannelId
          : 'main'
      this.set({
        ready: true,
        loading: false,
        error: null,
        config: configValue,
        userProfile,
        notificationLevels,
        silentMentionAll,
        channelAliases,
        coworkers,
        details,
        capabilities: {
          presets: array(capabilities['presets']).filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object' && !Array.isArray(item),
          ),
          subagents: array(capabilities['subagents']).map(String),
        },
        dshModels,
        activeCoworkerId: active,
        activeChannelId,
        messages,
        unread,
        totalUnread: this.totalUnreadOf(unread, notificationLevels, this.state.mentionedChannels),
        onlineCount: this.onlineCountOf(coworkers),
      })
      this.hostRouteGone = false
      // A restored room selection still needs its persisted transcript: the
      // Host cache only holds messages received since this process started.
      if (active && activeChannelId.startsWith('room:')) {
        void this.loadChannelHistory(active, activeChannelId)
      }
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.hostRouteGone =
        /\bHTTP\s+404\b/i.test(message) || /\/coworker\/baseline\b.*\b404\b/i.test(message)
      this.set({ loading: false, error: message })
      return false
    }
  }

  selectCoworker(coworkerId: string): void {
    const detail = this.state.details[coworkerId]
    this.selectConversation(coworkerId, detail?.channels[0]?.id ?? 'main')
  }

  selectChannel(channelId: string): void {
    if (this.state.activeCoworkerId) {
      this.selectConversation(this.state.activeCoworkerId, channelId)
      return
    }
    this.set({ activeChannelId: channelId, view: 'chat' })
  }

  /** The panel mounts/unmounts with the DSH main slot; nothing else knows. */
  setPanelVisible(visible: boolean): void {
    if (this.state.panelVisible === visible) return
    this.set({ panelVisible: visible })
  }

  /**
   * Whether an incoming notification is already in front of the user: the same
   * channel is open in the chat view of a mounted panel. Such a message needs no
   * toast — it is already in the transcript.
   */
  private isChannelOnScreen(coworkerId: string, channelId: string): boolean {
    return (
      this.state.panelVisible &&
      this.state.view === 'chat' &&
      this.state.activeCoworkerId === coworkerId &&
      this.state.activeChannelId === channelId
    )
  }

  /**
   * Atomic cross-coworker channel switch used by the aggregated sidebar.
   * It also clears a pending mention highlight and marks the channel read.
   */
  selectConversation(coworkerId: string, channelId: string): void {
    const key = messageKey(coworkerId, channelId)
    const mentionedChannels = { ...this.state.mentionedChannels }
    delete mentionedChannels[key]
    this.set({
      activeCoworkerId: coworkerId,
      activeChannelId: channelId,
      view: 'chat',
      mentionedChannels,
    })
    this.markRead(channelId, false, coworkerId)
    if (!this.state.details[coworkerId]) void this.refreshCoworker(coworkerId)
    // A room transcript is only as old as this DSH process; pull the persisted
    // page so reopening or restarting does not blank the conversation.
    void this.loadChannelHistory(coworkerId, channelId)
  }

  setView(view: ActiveView): void {
    this.set({ view })
  }

  async refreshCoworker(coworkerId: string): Promise<void> {
    try {
      const [sprites, rooms, attention] = await Promise.all([
        this.call<Record<string, unknown>>('coworkers.status', { coworkerId }),
        this.call<Record<string, unknown>>('rooms.list', { coworkerId }).catch(() => ({
          rooms: [],
        })),
        this.call<Record<string, unknown>>('attention.snapshot', { coworkerId }).catch(() => null),
      ])
      const coworker = asCoworker(sprites['coworker'] ?? sprites)
      const roomList = array(rooms['rooms'])
        .map(asRoom)
        .filter((item): item is RoomView => item !== null)
      const existing = this.state.details[coworkerId]
      const previousMain = existing?.channels.find((channel) => channel.kind === 'main')
      const channels: ChannelView[] = [
        {
          ...(previousMain ?? {}),
          id: 'main',
          kind: 'main',
          // Empty label delegates to the localized `roles.main` fallback.
          label: previousMain?.alias || previousMain?.identityName || '',
          ...(previousMain?.defaultLabel !== undefined
            ? { defaultLabel: previousMain.defaultLabel }
            : {}),
        },
        ...(existing?.channels.filter((channel) => channel.kind === 'sprite') ?? []),
        ...roomList.map((room) => {
          const channelId = `room:${room.id}`
          const previous = existing?.channels.find((channel) => channel.id === channelId)
          return {
            id: channelId,
            kind: 'room' as const,
            label: previous?.alias || room.name,
            ...(previous?.alias ? { alias: previous.alias } : {}),
            ...(previous?.defaultLabel !== undefined
              ? { defaultLabel: previous.defaultLabel }
              : {}),
            members: room.members,
            defaultUnmentionedPolicy:
              room.default_unmentioned_policy ?? room.defaultUnmentionedPolicy ?? 'main_only',
          }
        }),
        ...(existing?.channels.filter((channel) => channel.kind === 'dm') ?? []),
      ]
      this.set({
        details: {
          ...this.state.details,
          [coworkerId]: {
            coworkerId,
            channels,
            rooms: roomList,
            attention:
              attention && Object.keys(record(attention)).length > 0 ? record(attention) : null,
          },
        },
        coworkers: this.state.coworkers.map((item) =>
          item.id === coworkerId && coworker ? { ...item, ...coworker } : item,
        ),
      })
    } catch (error) {
      this.set({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Backfill one room transcript from the teammate's persisted mailbox.
   *
   * `baseline` only carries the Host's in-memory cache, so a freshly started
   * DSH would otherwise show an empty room even though the room itself and its
   * messages still exist on the teammate. Direct messages have no history
   * route and stay cache-only; non-room channels are ignored here.
   */
  async loadChannelHistory(coworkerId: string, channelId: string, limit = 300): Promise<void> {
    if (this.disposed || !channelId.startsWith('room:')) return
    const key = messageKey(coworkerId, channelId)
    if (this.historyLoads.has(key)) return
    this.historyLoads.add(key)
    try {
      const result = await this.call<Record<string, unknown>>('messages.history', {
        coworkerId,
        channelId,
        limit,
      })
      const fetched = array(result['messages'])
        .map((item) => asMessage(item, coworkerId, channelId))
        .filter((item): item is UiMessage => item !== null)
      if (fetched.length > 0) this.mergeHistory(coworkerId, channelId, fetched)
    } catch {
      // History is best-effort: an offline teammate or an older Host without
      // the route must never replace the live transcript with an error.
    } finally {
      this.historyLoads.delete(key)
    }
  }

  /**
   * Merge a persisted page into the live transcript.
   *
   * The page covers the newest window, which may be newer than what the store
   * already holds (a rolling cache, a shifted window on a second open), so the
   * union is ordered by timestamp instead of being concatenated.
   */
  private mergeHistory(coworkerId: string, channelId: string, fetched: readonly UiMessage[]): void {
    const key = messageKey(coworkerId, channelId)
    const byId = new Map<string, UiMessage>()
    for (const item of this.state.messages[key] ?? []) byId.set(item.id, item)
    for (const item of fetched) byId.set(item.id, item)
    const merged = [...byId.values()].sort((a, b) => timestampOf(a) - timestampOf(b))
    this.set({ messages: { ...this.state.messages, [key]: merged } })
  }

  markRead(channelId: string, all = false, coworkerId = this.state.activeCoworkerId): void {
    if (!coworkerId) return
    const unread = { ...this.state.unread }
    const mentionedChannels = { ...this.state.mentionedChannels }
    if (all) {
      unread[coworkerId] = {}
      for (const key of Object.keys(mentionedChannels)) {
        if (key.startsWith(`${coworkerId}::`)) delete mentionedChannels[key]
      }
    } else {
      unread[coworkerId] = { ...(unread[coworkerId] ?? {}) }
      unread[coworkerId][channelId] = 0
      delete mentionedChannels[messageKey(coworkerId, channelId)]
    }
    this.set({
      unread,
      mentionedChannels,
      totalUnread: this.totalUnreadOf(unread, this.state.notificationLevels, mentionedChannels),
    })
    void this.call('messages.markRead', { coworkerId, channelId, all }).catch(() => undefined)
  }

  private appendMessage(coworkerId: string, channelId: string, message: UiMessage): void {
    const key = messageKey(coworkerId, channelId)
    const list = this.state.messages[key] ?? []
    const index = list.findIndex((item) => item.id === message.id)
    let next: UiMessage[]
    if (index >= 0) {
      next = [...list]
      next[index] = message
    } else {
      next = [...list, message]
    }
    this.set({ messages: { ...this.state.messages, [key]: next } })
  }

  private replaceMessage(
    coworkerId: string,
    channelId: string,
    localId: string,
    message: UiMessage | null,
    failed = false,
    error?: string,
  ): void {
    const key = messageKey(coworkerId, channelId)
    const list = this.state.messages[key] ?? []
    const index = list.findIndex((item) => item.id === localId)
    if (index < 0) {
      if (message) this.appendMessage(coworkerId, channelId, message)
      return
    }
    if (failed) {
      const next = [...list]
      next[index] = {
        ...next[index]!,
        pending: false,
        failed: true,
        ...(error ? { error } : {}),
      }
      this.set({ messages: { ...this.state.messages, [key]: next } })
      return
    }
    if (!message) {
      this.set({
        messages: { ...this.state.messages, [key]: list.filter((item) => item.id !== localId) },
      })
      return
    }
    const next = list.filter((item) => item.id !== localId && item.id !== message.id)
    next.push(message)
    this.set({ messages: { ...this.state.messages, [key]: next } })
  }

  async sendMessage(input: {
    text: string
    attachments?: readonly UiAttachment[]
    quote?: string
  }): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    const channelId = this.state.activeChannelId
    if (!coworkerId || (!input.text.trim() && (input.attachments?.length ?? 0) === 0)) return
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const local: UiMessage = {
      id: localId,
      coworkerId,
      channelId,
      actor: 'user',
      // Empty author delegates to the profile name / localized `roles.user`.
      actorName: '',
      text: input.text,
      timestamp: new Date().toISOString(),
      fromUser: true,
      pending: true,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
    }
    this.appendMessage(coworkerId, channelId, local)
    this.set({ pendingSends: this.state.pendingSends + 1 })
    try {
      if (channelId.startsWith('room:')) {
        const result = await this.call<Record<string, unknown>>('rooms.send', {
          coworkerId,
          roomId: channelId.slice('room:'.length),
          text: input.text,
          ...(input.attachments && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(this.mentionsFrom(input.text).length > 0
            ? { mentions: this.mentionsFrom(input.text) }
            : {}),
        })
        const rawMessage = record(result['message'])
        const room = asRoom(result['room'])
        const message = asMessage(
          {
            id: text(rawMessage['message_id']) || `${Date.now()}`,
            actor: 'user',
            actorName: '',
            text: text(rawMessage['content']),
            timestamp: text(rawMessage['created_at']),
            fromUser: true,
            attachments: array(rawMessage['attachments']),
          },
          coworkerId,
          channelId,
        )
        this.replaceMessage(coworkerId, channelId, localId, message)
        if (room) this.upsertRoom(coworkerId, room)
      } else {
        const result = await this.call<Record<string, unknown>>('messages.send', {
          coworkerId,
          channelId,
          text: input.text,
          ...(input.attachments && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(input.quote ? { quote: input.quote } : {}),
        })
        const rawMessage = record(result['message'])
        const message = asMessage(
          {
            ...rawMessage,
            actor: 'user',
            actorName: '',
            fromUser: true,
          },
          coworkerId,
          channelId,
        )
        this.replaceMessage(coworkerId, channelId, localId, message)
      }
      this.set({ pendingSends: Math.max(0, this.state.pendingSends - 1) })
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error)
      this.replaceMessage(coworkerId, channelId, localId, null, true, errorText)
      this.set({
        pendingSends: Math.max(0, this.state.pendingSends - 1),
        error: errorText,
      })
    }
  }

  private mentionsFrom(textValue: string): string[] {
    return extractMentions(textValue)
  }

  private upsertRoom(coworkerId: string, room: RoomView): void {
    const detail = this.state.details[coworkerId]
    if (!detail) return
    const rooms = detail.rooms.some((item) => item.id === room.id)
      ? detail.rooms.map((item) => (item.id === room.id ? room : item))
      : [...detail.rooms, room]
    const channelId = `room:${room.id}`
    const channels = detail.channels.some((channel) => channel.id === channelId)
      ? detail.channels.map((channel) =>
          channel.id === channelId
            ? {
                ...channel,
                kind: 'room' as const,
                label: channel.alias || room.name,
                members: room.members,
                defaultUnmentionedPolicy:
                  room.default_unmentioned_policy ??
                  room.defaultUnmentionedPolicy ??
                  channel.defaultUnmentionedPolicy ??
                  'main_only',
              }
            : channel,
        )
      : [
          ...detail.channels,
          {
            id: channelId,
            kind: 'room' as const,
            label: room.name,
            members: room.members,
            defaultUnmentionedPolicy:
              room.default_unmentioned_policy ?? room.defaultUnmentionedPolicy ?? 'main_only',
          },
        ]
    this.set({
      details: {
        ...this.state.details,
        [coworkerId]: { ...detail, rooms, channels },
      },
    })
  }

  async createRoom(input: {
    name: string
    description?: string
    members?: RoomMemberInput[]
    defaultUnmentionedPolicy?: 'main_only' | 'member_modes'
    /** Host node selected in the aggregated sidebar. */
    coworkerId?: string
  }): Promise<RoomView | null> {
    const coworkerId = input.coworkerId?.trim() || this.state.activeCoworkerId
    if (!coworkerId) return null
    const result = await this.call<Record<string, unknown>>('rooms.create', {
      coworkerId,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      ...(input.members ? { members: input.members } : {}),
      ...(input.defaultUnmentionedPolicy
        ? { defaultUnmentionedPolicy: input.defaultUnmentionedPolicy }
        : {}),
    })
    const room = asRoom(result['room'])
    if (room) {
      this.upsertRoom(coworkerId, room)
      // The aggregated sidebar may create a room on a non-active host node.
      this.selectConversation(coworkerId, `room:${room.id}`)
    }
    return room
  }

  /** Persist the human's chat display name and update every user label. */
  async setUserProfileName(name: string, prompted = true): Promise<void> {
    const previous = this.state.userProfile
    const previousConfig = this.state.config
    const nextName = name.trim()
    const optimistic = { name: nextName, prompted }
    this.set({
      userProfile: optimistic,
      config: { ...record(this.state.config), userProfile: optimistic },
    })
    try {
      const result = await this.call<Record<string, unknown>>('profile.setUserName', {
        name: nextName,
        prompted,
      })
      const userProfile = asUserProfile(result['userProfile'] ?? { name: nextName, prompted })
      this.set({
        userProfile,
        config: { ...record(this.state.config), userProfile },
      })
    } catch (error) {
      this.set({ userProfile: previous, config: previousConfig })
      throw this.failure(error)
    }
  }

  private withChannelNotifications(
    levels: Record<string, ChannelNotificationLevel>,
    silentMentionAll: Record<string, boolean>,
  ): void {
    this.set({
      notificationLevels: levels,
      silentMentionAll,
      config: {
        ...record(this.state.config),
        channelNotifications: levels,
        silentMentionAll: Object.keys(silentMentionAll).filter((key) => silentMentionAll[key]),
      },
      totalUnread: this.totalUnreadOf(this.state.unread, levels, this.state.mentionedChannels),
    })
  }

  /**
   * Update one channel's notification level and/or `@所有人` handling with an
   * optimistic state change; the Host echoes the saved maps back.
   */
  async setChannelNotify(
    coworkerId: string,
    channelId: string,
    change: {
      level?: ChannelNotificationLevel
      silentMentionAll?: boolean
    },
  ): Promise<void> {
    const key = messageKey(coworkerId, channelId)
    const previousLevels = this.state.notificationLevels
    const previousSilent = this.state.silentMentionAll
    const levels = { ...previousLevels }
    if (change.level !== undefined) {
      if (change.level === 'all') delete levels[key]
      else levels[key] = change.level
    }
    const silent = { ...previousSilent }
    if (change.silentMentionAll !== undefined) {
      if (change.silentMentionAll) silent[key] = true
      else delete silent[key]
    }
    this.withChannelNotifications(levels, silent)
    try {
      const result = await this.call<Record<string, unknown>>('channels.setNotify', {
        coworkerId,
        channelId,
        ...(change.level !== undefined ? { level: change.level } : {}),
        ...(change.silentMentionAll !== undefined
          ? { silentMentionAll: change.silentMentionAll }
          : {}),
      })
      this.withChannelNotifications(
        notificationLevelsOf(result['channelNotifications']),
        silentMentionAllOf(result['silentMentionAll']),
      )
    } catch (error) {
      this.withChannelNotifications(previousLevels, previousSilent)
      throw this.failure(error)
    }
  }

  /** Apply an alias map to every cached channel label. */
  private applyAliasMap(channelAliases: Record<string, string>): void {
    const details: Record<string, CoworkerDetail> = {}
    for (const [coworkerId, detail] of Object.entries(this.state.details)) {
      details[coworkerId] = {
        ...detail,
        channels: detail.channels.map((channel) => {
          const alias = channelAliases[messageKey(coworkerId, channel.id)]
          const fallback =
            channel.kind === 'main'
              ? channel.identityName || channel.defaultLabel || ''
              : (channel.defaultLabel ?? channel.label)
          const next: ChannelView = { ...channel, label: alias || fallback }
          if (alias) next.alias = alias
          else delete next.alias
          return next
        }),
      }
    }
    this.set({
      details,
      channelAliases,
      config: { ...record(this.state.config), channelAliases },
    })
  }

  /** Set or clear a channel remark with an optimistic update. */
  async setChannelAlias(coworkerId: string, channelId: string, alias: string): Promise<void> {
    const key = messageKey(coworkerId, channelId)
    const previous = this.state.channelAliases
    const next = { ...previous }
    const trimmed = alias.trim()
    if (trimmed) next[key] = trimmed
    else delete next[key]
    this.applyAliasMap(next)
    try {
      const result = await this.call<Record<string, unknown>>('channels.setAlias', {
        coworkerId,
        channelId,
        alias: trimmed,
      })
      if (result['channelAliases'] && typeof result['channelAliases'] === 'object') {
        this.applyAliasMap(channelAliasesOf(result['channelAliases']))
      }
    } catch (error) {
      this.applyAliasMap(previous)
      throw this.failure(error)
    }
  }

  /** Reload the live DSH provider/model catalog (`models.list`). */
  async refreshDshModels(): Promise<DshModelsCatalog> {
    try {
      const result = await this.call<Record<string, unknown>>('models.list')
      const dshModels = asDshModels(result)
      this.set({ dshModels })
      return dshModels
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Update room metadata or membership and reflect it locally right away. */
  async updateRoom(roomId: string, patch: RoomUpdatePatch): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.update', {
        coworkerId,
        roomId,
        patch,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      void this.loadBaseline()
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Delete a room on the teammate and drop every local trace of it. */
  async deleteRoom(roomId: string): Promise<boolean> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return false
    try {
      const result = await this.call<Record<string, unknown>>('rooms.delete', {
        coworkerId,
        roomId,
      })
      if (result['deleted'] === false) throw new Error('the room was not deleted')
      this.dropRoom(coworkerId, roomId)
      return true
    } catch (error) {
      this.failure(error)
      return false
    }
  }

  /** Remove one room's channel, messages, unread badge, and cursor locally. */
  private dropRoom(coworkerId: string, roomId: string): void {
    const channelId = `room:${roomId}`
    const detail = this.state.details[coworkerId]
    const messages = { ...this.state.messages }
    delete messages[messageKey(coworkerId, channelId)]
    const unread = { ...this.state.unread }
    if (unread[coworkerId]) {
      unread[coworkerId] = { ...unread[coworkerId] }
      delete unread[coworkerId][channelId]
    }
    const mentionedChannels = { ...this.state.mentionedChannels }
    delete mentionedChannels[messageKey(coworkerId, channelId)]
    const roomCursors = { ...this.state.roomCursors }
    delete roomCursors[channelId]
    const activeCoworkerId = this.state.activeCoworkerId
    const activeChannelId = this.state.activeChannelId
    this.set({
      ...(detail
        ? {
            details: {
              ...this.state.details,
              [coworkerId]: {
                ...detail,
                rooms: detail.rooms.filter((room) => room.id !== roomId),
                channels: detail.channels.filter((channel) => channel.id !== channelId),
              },
            },
          }
        : {}),
      messages,
      unread,
      mentionedChannels,
      totalUnread: this.totalUnreadOf(unread, this.state.notificationLevels, mentionedChannels),
      roomCursors,
      ...(activeCoworkerId === coworkerId && activeChannelId === channelId
        ? { activeChannelId: 'main' }
        : {}),
    })
  }

  async refreshAttention(): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    try {
      const snapshot = await this.call<Record<string, unknown>>('attention.snapshot', {
        coworkerId,
      })
      const detail = this.state.details[coworkerId]
      if (!detail) return
      this.set({
        details: {
          ...this.state.details,
          [coworkerId]: { ...detail, attention: snapshot },
        },
      })
    } catch (error) {
      this.set({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  async setAttentionLock(input: {
    ownerId: string
    channelKey: string
    mode?: string
    reason?: string
  }): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('attention.setLock', { coworkerId, ...input })
    await this.refreshAttention()
  }

  async setAttentionPolicy(ownerId: string, patch: Record<string, unknown>): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('attention.setPolicy', { coworkerId, ownerId, patch })
    await this.refreshAttention()
  }

  async rollbackAttention(ownerId: string, version: number): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('attention.rollback', { coworkerId, ownerId, version })
    await this.refreshAttention()
  }

  private failure(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error)
    this.set({ error: message })
    return error instanceof Error ? error : new Error(message)
  }

  private assertConnected(status: Record<string, unknown>): void {
    if (text(status['status']) !== 'error') return
    throw new Error(text(status['detail'], 'the connection failed'))
  }

  async connectCoworker(id: string): Promise<void> {
    try {
      const status = await this.call<Record<string, unknown>>('coworkers.connect', {
        coworkerId: id,
      })
      await this.loadBaseline()
      this.assertConnected(status)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async disconnectCoworker(id: string): Promise<void> {
    try {
      await this.call('coworkers.disconnect', { coworkerId: id })
      await this.loadBaseline()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async startLocal(id: string): Promise<void> {
    try {
      const status = await this.call<Record<string, unknown>>('local.start', {
        coworkerId: id,
      })
      await this.loadBaseline()
      this.assertConnected(status)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async stopLocal(id: string): Promise<void> {
    try {
      await this.call('local.stop', { coworkerId: id })
      await this.loadBaseline()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async diagnoseCoworker(id: string): Promise<Record<string, unknown>> {
    try {
      return await this.call<Record<string, unknown>>('coworkers.diagnose', { coworkerId: id })
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Loopback admin URL and generated tokens of a running local teammate. */
  async localAdmin(id: string): Promise<{
    url: string
    adminToken: string
    communicationToken: string | null
  }> {
    try {
      const result = await this.call<Record<string, unknown>>('local.admin', { coworkerId: id })
      return {
        url: text(result['url']),
        adminToken: text(result['adminToken']),
        communicationToken: text(result['communicationToken']) || null,
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  /**
   * Read both credentials of a teammate on demand. Falls back to the local
   * admin endpoint for older Hosts that predate `coworkers.credentials`.
   */
  async coworkerCredentials(id: string): Promise<CoworkerCredentials> {
    try {
      const result = await this.call<Record<string, unknown>>('coworkers.credentials', {
        coworkerId: id,
      })
      return {
        url: text(result['url']) || null,
        adminToken: text(result['adminToken']) || null,
        communicationToken: text(result['communicationToken']) || null,
      }
    } catch (error) {
      try {
        const local = await this.localAdmin(id)
        return {
          url: local.url || null,
          adminToken: local.adminToken || null,
          communicationToken: local.communicationToken,
        }
      } catch {
        throw this.failure(error)
      }
    }
  }

  /** Recorded DSH coding sessions available for a fixed proactive target. */
  async listConversations(limit = 50): Promise<DshConversationSummary[]> {
    try {
      const result = await this.call<Record<string, unknown>>('agents.conversations', { limit })
      return array(result['conversations'])
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          conversation_id: text(item['conversation_id']),
          title: text(item['title'], text(item['conversation_id'])),
          mode: text(item['mode'], 'default'),
          updated_at: text(item['updated_at']),
          project_id: text(item['project_id']),
          path: text(item['path']),
          live: item['live'] === true,
        }))
        .filter((item) => item.conversation_id)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async saveSettings(config: Record<string, unknown>): Promise<boolean> {
    try {
      const result = await this.call<Record<string, unknown>>('settings.save', { config })
      const saved = record(result['config'])
      this.set({
        config: Object.keys(saved).length > 0 ? saved : config,
        settingsSaved: true,
        error: null,
      })
      // Apply the hot-updated host state to the UI before the caller starts a
      // teammate; a later refresh catches any profile-triggered reload.
      await this.loadBaseline()
      setTimeout(() => {
        void this.loadBaseline()
      }, 1_500)
      return true
    } catch (error) {
      this.failure(error)
      return false
    }
  }

  clearSettingsSaved(): void {
    this.set({ settingsSaved: false })
  }

  dismissToast(id: string): void {
    this.set({ toasts: this.state.toasts.filter((toast) => toast.id !== id) })
  }

  navigateToast(toast: ToastView): void {
    const detail = this.state.details[toast.coworkerId]
    if (detail) {
      this.set({
        activeCoworkerId: toast.coworkerId,
        activeChannelId: toast.channelId,
        view: 'chat',
      })
      this.markRead(toast.channelId)
      void this.loadChannelHistory(toast.coworkerId, toast.channelId)
    } else {
      this.selectCoworker(toast.coworkerId)
    }
    this.dismissToast(toast.id)
  }

  /**
   * Whether one incoming room message addresses the human directly, the whole
   * room, or neither. The two are separate so a room can silence `@所有人`
   * while still surfacing direct mentions.
   */
  private mentionKindOf(
    coworkerId: string,
    room: RoomView | null,
    mentions: readonly string[],
    textValue: string,
    extra: Record<string, unknown>,
  ): { direct: boolean; all: boolean } {
    const tokens = new Set<string>()
    for (const raw of mentions) {
      const token = String(raw).trim().toLowerCase().replace(/^@/, '')
      if (token) tokens.add(token)
    }
    const allAliases = new Set(['all', 'everyone', '所有人'])
    const humanTokens = new Set<string>(['user'])
    const userName = this.state.userProfile.name.trim().toLowerCase()
    if (userName) humanTokens.add(userName)
    const coworker = this.state.coworkers.find((item) => item.id === coworkerId)
    if (coworker?.participantId) humanTokens.add(coworker.participantId.toLowerCase())
    for (const member of room?.members ?? []) {
      if (member['kind'] !== 'user') continue
      for (const value of [member['id'], member['participant_id']]) {
        if (typeof value === 'string' && value.trim()) {
          humanTokens.add(value.trim().toLowerCase())
        }
      }
    }
    let all = extra['mention_all'] === true
    for (const token of tokens) {
      if (allAliases.has(token)) all = true
    }
    const lower = textValue.toLowerCase()
    if (/@(?:all|everyone|所有人)(?![a-z0-9_:-])/iu.test(textValue)) all = true
    // A `@all` broadcast mentions every member, so the human seat in `mentions`
    // says nothing about a direct call; only an `@Name` in the text still does.
    let direct = false
    if (!all) {
      for (const token of tokens) {
        if (allAliases.has(token)) continue
        if (humanTokens.has(token)) {
          direct = true
          break
        }
      }
    }
    if (!direct && userName && lower.includes(`@${userName}`)) direct = true
    return { direct, all }
  }

  applyEvent(type: string, rawData: unknown): void {
    const data = record(rawData)
    if (type === 'coworker.message') {
      const coworkerId = text(data['coworkerId'])
      const channelId = text(data['channelId'])
      if (!coworkerId || !channelId) return
      const message = asMessage({ ...data, id: data['id'] }, coworkerId, channelId)
      if (message) this.appendMessage(coworkerId, channelId, message)
      return
    }
    if (type === 'coworker.room.message') {
      const coworkerId = text(data['coworkerId'])
      const room = asRoom(data['room'])
      const rawMessage = record(data['message'])
      if (!coworkerId || !room) return
      this.upsertRoom(coworkerId, room)
      const mentions = array(rawMessage['mentions'] ?? data['mentions']).map(String)
      const extra = { ...record(data['extra']), ...record(rawMessage['extra']) }
      const message = asMessage(
        {
          id: text(rawMessage['id']) || `${Date.now()}`,
          actor: text(rawMessage['actor'], 'main'),
          actorName: text(rawMessage['actorName']),
          text: text(rawMessage['text']),
          timestamp: text(rawMessage['timestamp']),
          fromUser: rawMessage['fromUser'] === true,
          mentions,
          attachments: array(rawMessage['attachments']),
        },
        coworkerId,
        `room:${room.id}`,
      )
      if (!message) return
      this.appendMessage(coworkerId, `room:${room.id}`, message)
      const channelId = `room:${room.id}`
      const inactive =
        this.state.activeCoworkerId !== coworkerId || this.state.activeChannelId !== channelId
      const key = messageKey(coworkerId, channelId)
      const level = this.state.notificationLevels[key] ?? 'all'
      if (inactive && !message.fromUser && level === 'mentions') {
        const kind = this.mentionKindOf(coworkerId, room, mentions, message.text, extra)
        const announced = kind.direct || (kind.all && this.state.silentMentionAll[key] !== true)
        if (announced) {
          const mentionedChannels = { ...this.state.mentionedChannels, [key]: true }
          this.set({
            mentionedChannels,
            totalUnread: this.totalUnreadOf(
              this.state.unread,
              this.state.notificationLevels,
              mentionedChannels,
            ),
          })
        }
      }
      return
    }
    if (type === 'coworker.unread') {
      const coworkerId = text(data['coworkerId'])
      const channelId = text(data['channelId'])
      if (!coworkerId) return
      // A conversation already in front of the user never raises a badge: the
      // Host counts every incoming message without knowing what is on screen.
      // Acknowledge the count once so the Host agrees, then stay quiet.
      if (channelId && this.isChannelOnScreen(coworkerId, channelId)) {
        const pending =
          Number(data['unread'] ?? 0) || (this.state.unread[coworkerId]?.[channelId] ?? 0)
        if (pending > 0) this.markRead(channelId, false, coworkerId)
        return
      }
      const unread = { ...this.state.unread }
      unread[coworkerId] = { ...(unread[coworkerId] ?? {}) }
      unread[coworkerId][channelId] = Number(data['unread'] ?? 0)
      if (unread[coworkerId][channelId] === 0) delete unread[coworkerId][channelId]
      this.set({ unread, totalUnread: this.totalUnreadOf(unread) })
      return
    }
    if (type === 'coworker.status') {
      const coworkerId = text(data['coworkerId'])
      const status = text(data['status'])
      if (!coworkerId) return
      const coworkers = this.state.coworkers.map((coworker) =>
        coworker.id === coworkerId
          ? {
              ...coworker,
              status:
                status === 'online' || status === 'connecting' || status === 'error'
                  ? (status as CoworkerView['status'])
                  : ('offline' as const),
              online: status === 'online',
              ...(text(data['participantId'])
                ? { participantId: text(data['participantId']) }
                : {}),
            }
          : coworker,
      )
      this.set({ coworkers, onlineCount: this.onlineCountOf(coworkers) })
      return
    }
    if (type === 'coworker.notify') {
      const toast: ToastView = {
        id: text(data['id']) || `${Date.now()}`,
        coworkerId: text(data['coworkerId']),
        coworkerName: text(data['coworkerName'], 'Coworker'),
        channelId: text(data['channelId'], 'main'),
        actor: text(data['actor'], 'main'),
        ...(text(data['actorName']) ? { actorName: text(data['actorName']) } : {}),
        text: text(data['text']),
        timestamp: text(data['timestamp']) || new Date().toISOString(),
      }
      if (!toast.id || !toast.text) return
      // The user is already looking at this channel: the transcript is the
      // notification, so neither the toast nor the browser popup should fire.
      if (this.isChannelOnScreen(toast.coworkerId, toast.channelId)) return
      const toasts = [toast, ...this.state.toasts.filter((item) => item.id !== toast.id)].slice(
        0,
        4,
      )
      const newlyMentioned =
        data['mentioned'] === true &&
        (this.state.activeCoworkerId !== toast.coworkerId ||
          this.state.activeChannelId !== toast.channelId)
      const mentionedChannels = newlyMentioned
        ? {
            ...this.state.mentionedChannels,
            [messageKey(toast.coworkerId, toast.channelId)]: true,
          }
        : this.state.mentionedChannels
      this.set({
        toasts,
        mentionedChannels,
        ...(newlyMentioned
          ? {
              totalUnread: this.totalUnreadOf(
                this.state.unread,
                this.state.notificationLevels,
                mentionedChannels,
              ),
            }
          : {}),
      })
      this.options.notify?.(toast)
      return
    }
    if (type === 'coworker.attention.updated') {
      const coworkerId = text(data['coworkerId'])
      if (!coworkerId) return
      const detail = this.state.details[coworkerId]
      if (!detail) return
      const snapshot = { owners: [data], generated_at: new Date().toISOString() }
      this.set({
        details: {
          ...this.state.details,
          [coworkerId]: { ...detail, attention: snapshot },
        },
      })
      return
    }
    if (type === 'coworker.room.deleted') {
      const coworkerId = text(data['coworkerId'])
      const roomId = text(data['roomId'] ?? data['room_id'])
      if (!coworkerId || !roomId) return
      this.dropRoom(coworkerId, roomId)
      return
    }
    if (type === 'coworker.room.read_cursor') {
      const cursor = record(data['cursor'])
      const channelKey = text(cursor['channel_key'])
      if (!channelKey) return
      this.set({ roomCursors: { ...this.state.roomCursors, [channelKey]: cursor } })
    }
  }

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }
}
