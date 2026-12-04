export type RpcResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { code: string; message: string; details: object } }

export interface ClientConnection {
  readonly rpc: {
    call(
      channel: string,
      endpoint: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<RpcResult>
  }
}

export interface ClientLocale {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  getLocale(): { active: string }
  subscribe?(fn: () => void): () => void
}

export interface ClientSlotRegistration {
  [key: string]: unknown
}

export interface ClientSlots {
  inject(key: string, register: () => () => void): () => void
  register(options: Record<string, unknown>, component: (props: never) => unknown): () => void
}

export interface ClientLayout {
  selectPanel(panelId: string | null): void
  readonly panelInfo?: {
    getSnapshot(): { activePanelId: string | null }
  }
}

export interface ClientContext {
  effect(fn: () => void | (() => void), label?: string): () => void
  on(event: string, listener: (...args: never[]) => unknown): () => void
  readonly connection: ClientConnection
  readonly locale: ClientLocale
  readonly slots: ClientSlots
  readonly layout?: ClientLayout
}

export interface CoworkerView {
  id: string
  displayName: string
  mode: 'direct' | 'relay' | 'local'
  baseUrl: string
  enabled: boolean
  online: boolean
  status: 'online' | 'offline' | 'connecting' | 'error'
  participantId: string | null
  latencyMs: number | null
  detail: string | null
  permissionsMode: 'user' | 'deny' | 'delegate'
  approvalsReviewer: 'user' | 'coworker' | 'none'
  actorId: string
  tokenConfigured?: boolean
  adminTokenConfigured?: boolean
  local: LocalDiagnosis | null
}

export interface LocalDiagnosis {
  state: 'stopped' | 'starting' | 'running' | 'error'
  instanceId: string
  dataDir: string
  url: string | null
  port: number | null
  pid: number | null
  llmBridge: { state: string; url: string | null; model: string; providerName: string }
  logs: string[]
  lastError: string | null
}

export interface ChannelView {
  id: string
  kind: 'main' | 'sprite' | 'room' | 'dm'
  label: string
  status?: string
  thinking?: boolean
  members?: Array<Record<string, unknown>>
  defaultUnmentionedPolicy?: string
  /** Host-resolved label before the user's remark (empty means localize). */
  defaultLabel?: string
  /** User-defined remark for this channel. */
  alias?: string
  /** Default model reported by the teammate, when known. */
  model?: string
  /** Identity name reported by the teammate, when known. */
  identityName?: string
}

export interface RoomView {
  id: string
  name: string
  description: string
  members: Array<Record<string, unknown>>
  default_unmentioned_policy?: string
  defaultUnmentionedPolicy?: string
  max_auto_hops?: number
  maxAutoHops?: number
  updated_at?: string
}

export interface UiAttachment {
  filename: string
  media_type: string
  data: string
}

export interface UiMessage {
  id: string
  coworkerId: string
  channelId: string
  actor: string
  actorName?: string
  text: string
  timestamp: string
  fromUser: boolean
  attachments?: readonly unknown[]
  mentions?: readonly string[]
  pending?: boolean
  failed?: boolean
  /** Localized or server-provided reason a send failed. */
  error?: string
}

export interface ToastView {
  id: string
  coworkerId: string
  coworkerName: string
  channelId: string
  actor: string
  actorName?: string
  text: string
  timestamp: string
}

export interface CoworkerDetail {
  coworkerId: string
  channels: ChannelView[]
  rooms: RoomView[]
  attention: Record<string, unknown> | null
}

export interface DshModelEntry {
  id: string
  name: string
}

export interface DshModelProvider {
  id: string
  name: string
  models: DshModelEntry[]
}

/** Live DSH provider/model catalog returned by the `models.list` RPC. */
export interface DshModelsCatalog {
  defaultModel: { provider: string; model: string } | null
  providers: DshModelProvider[]
}

export interface RoomMemberInput {
  id: string
  kind: 'user' | 'main' | 'sprite' | 'local_agent'
  display_name?: string
  attention_mode?: 'immediate' | 'mention_only' | 'mention_or_badge' | 'digest' | 'badge'
  participant_id?: string
  role?: 'owner' | 'admin' | 'member'
  joined_at_seq?: number
  history_visible_from_seq?: number
}

export interface RoomUpdatePatch {
  name?: string
  description?: string
  members?: RoomMemberInput[]
  defaultUnmentionedPolicy?: 'main_only' | 'member_modes'
  maxAutoHops?: number
}

export interface DshConversationSummary {
  conversation_id: string
  title: string
  mode: string
  updated_at: string
  project_id?: string
  path?: string
  live?: boolean
}

export interface CoworkerCredentials {
  url: string | null
  adminToken: string | null
  communicationToken: string | null
}

export type ActiveView = 'chat' | 'settings'

/** How much one channel may notify the human: everything, mentions only, or nothing. */
export type ChannelNotificationLevel = 'all' | 'mentions' | 'off'

export interface CoworkerUiState {
  ready: boolean
  loading: boolean
  error: string | null
  config: Record<string, unknown> | null
  coworkers: CoworkerView[]
  details: Record<string, CoworkerDetail>
  capabilities: { presets: Array<Record<string, unknown>>; subagents: string[] }
  dshModels: DshModelsCatalog
  activeCoworkerId: string | null
  activeChannelId: string
  view: ActiveView
  /** True while the coworker panel is mounted, so on-screen channels stay quiet. */
  panelVisible: boolean
  messages: Record<string, UiMessage[]>
  unread: Record<string, Record<string, number>>
  totalUnread: number
  onlineCount: number
  toasts: ToastView[]
  roomCursors: Record<string, Record<string, unknown>>
  settingsSaved: boolean
  pendingSends: number
  userProfile: { name: string; prompted: boolean }
  /** `${coworkerId}::${channelId}` -> how much the channel may notify. */
  notificationLevels: Record<string, ChannelNotificationLevel>
  /** `${coworkerId}::${channelId}` -> `@所有人` counts as an ordinary message. */
  silentMentionAll: Record<string, boolean>
  /** `${coworkerId}::${channelId}` -> alias. */
  channelAliases: Record<string, string>
  /** `${coworkerId}::${channelId}` -> a mention arrived on an inactive channel. */
  mentionedChannels: Record<string, boolean>
}
