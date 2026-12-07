import type { HumanRoomView, ImCall } from './imViews.js'

export type { HumanRoomView, ImCall }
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

export interface HumanImNodeView {
  node_id: string
  publicIdentity?: Record<string, unknown>
  settings: {
    capabilities?: { participant?: boolean; relay?: boolean; host?: boolean }
    allow_auto_join_rooms?: boolean
    allow_relay?: boolean
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface HumanImPeerView {
  node_id: string
  name?: string
  enabled?: boolean
  allow_relay?: boolean
  paired?: boolean
  liveness?: string
  last_verified_at?: string
  capabilities?: { participant?: boolean; relay?: boolean; host?: boolean }
  [key: string]: unknown
}

export interface SystemInboxItem {
  id: string
  kind: string
  title?: string
  body?: string
  room_id?: string
  host_node_id?: string
  created_at?: string
  expires_at?: string
  actionable?: boolean
  important?: boolean
  resolved?: boolean
  local_alias?: string
  [key: string]: unknown
}
export interface CoworkerView {
  mode: 'direct' | 'relay' | 'local'
  id: string
  displayName: string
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
  /** F2F node id reported by `/api/peer/card`, when the teammate supports it. */
  nodeId?: string | null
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

export type ActiveView = 'chat' | 'settings' | 'guide'

export interface CoworkerDetail {
  attention: Record<string, unknown> | null
}
export interface DmMessage {
  id: string
  text: string
  outgoing: boolean
  time: string
}
export interface CoworkerUiState {
  ready: boolean
  loading: boolean
  error: string | null
  config: Record<string, unknown> | null
  coworkers: CoworkerView[]
  details: Record<string, CoworkerDetail>
  capabilities: { presets: Record<string, unknown>[]; subagents: string[] }
  dshModels: DshModelsCatalog
  activeCoworkerId: string | null
  view: ActiveView
  totalUnread: number
  onlineCount: number
  settingsSaved: boolean
  userProfile: { name: string; prompted: boolean; checklistDismissed?: boolean }
  imNode: HumanImNodeView | null
  imPeers: HumanImPeerView[]
  imRooms: HumanRoomView[]
  inbox: SystemInboxItem[]
  inboxUnread: number
  activeImRoom: string | null
  activeSpace: string | null
  shellRail: 'home' | 'dm' | 'rooms' | 'inbox' | 'settings'
  activePeer: string | null
  /** Room scope of the current member DM; empty for direct peer DMs. */
  activePeerRoomId: string | null
  dms: Record<string, DmMessage[]>
}
