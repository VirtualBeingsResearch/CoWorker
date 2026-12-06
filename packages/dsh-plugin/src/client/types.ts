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
  kind?: 'group' | 'channel' | 'space'
  space_id?: string | null
  child_room_ids?: string[]
  announcement?: RoomAnnouncementView | null
  board?: RoomBoardItemView[]
  channel_post_policy?: 'all' | 'admins_only'
  allow_comments?: boolean
  allow_member_dm?: boolean
  read_receipts_enabled?: boolean
  analytics_visibility?: 'owner_only' | 'admins'
  max_attachment_bytes?: number
  max_room_storage_bytes?: number
  archivedReason?: 'left' | 'kicked' | null
  /** Present only after the room host moved to another node. */
  migrated_to?: RoomMigrationTombstoneView | null
}

/** One source→target endpoint rewrite used when a room host moves. */
export interface EndpointAddressMappingView {
  from: string
  to: string
}

/** Read-only redirect installed on the old host after a host migration. */
export interface RoomMigrationTombstoneView {
  new_host_node_id: string
  new_host_name?: string
  new_host_endpoints: string[]
  new_room_id: string
  address_mappings?: EndpointAddressMappingView[]
  migrated_at?: string
  migrated_by?: string
  reason?: string
}

export type MigrationMemberStatusView = 'reachable' | 'missing_trust' | 'unreachable'

/** One participant evaluated for reachability and mutual trust. */
export interface MigrationMemberPreflightView {
  member_id: string
  id: string
  member_name: string
  display_name: string
  member_kind: string
  kind: string
  node_id: string | null
  remote_actor?: string
  status: MigrationMemberStatusView
  reason_code: string
  suggested_action: string
  target_trusts_member: boolean
  member_trusts_target: boolean
  member_endpoints: string[]
  resolved_endpoints: string[]
}

/** One room's preflight report inside a batch. */
export interface RoomMigrationPreflightView {
  roomId: string
  roomName: string
  status: 'green' | 'yellow' | 'red'
  counts: { reachable: number; missing_trust: number; unreachable: number }
  targetEndpoints: string[]
  resolvedEndpoints: string[]
  participants: MigrationMemberPreflightView[]
  messageCount: number
  attachmentCount: number
  attachmentBytes: number
}

/** One owned CoWorker pair resolvable with a single trust action. */
export interface MigrationOwnedPairView {
  coworkerAId: string
  coworkerBId: string
  labelA: string
  labelB: string
}

/** One third-party peer that must explicitly accept the new host. */
export interface MigrationThirdPartyPeerView {
  peerNodeId: string
  displayName: string
  roomIds: string[]
}

/** Aggregated preflight status of a batch migration. */
export interface BatchMigrationPreflightView {
  sourceCoworkerId: string
  targetCoworkerId: string
  targetNodeId: string
  targetEndpoints: string[]
  resolvedEndpoints: string[]
  overallStatus: 'green' | 'yellow' | 'red'
  rooms: RoomMigrationPreflightView[]
  totalMessages: number
  totalAttachments: number
  totalAttachmentBytes: number
  ownedPairsToTrust: MigrationOwnedPairView[]
  thirdPartyPeersToRequest: MigrationThirdPartyPeerView[]
}

export interface MigrationFailedAttachmentView {
  attachmentId: string
  filename: string
  error: string
}

/** One room's outcome after an executed migration. */
export interface RoomMigrationReceiptView {
  roomId: string
  roomName: string
  newRoomId: string
  ok: boolean
  error?: string
  importedMessages: number
  importedCursors: number
  totalAttachments: number
  transferredAttachments: number
  failedAttachments: MigrationFailedAttachmentView[]
  tombstone?: RoomMigrationTombstoneView | null
}

/** Completed batch migration returned to the wizard. */
export interface BatchMigrationResultView {
  batchId: string
  sourceCoworkerId: string
  targetCoworkerId: string
  targetNodeId: string
  targetEndpoints: string[]
  receipts: RoomMigrationReceiptView[]
}

export type MigrationProgressStageView =
  'exporting' | 'importing' | 'attachments' | 'marking' | 'done' | 'failed'

/** Live progress of the batch currently running on the Host. */
export interface MigrationProgressView {
  stage: MigrationProgressStageView
  batchId?: string
  sourceCoworkerId?: string
  targetCoworkerId?: string
  targetNodeId?: string
  roomId?: string
  roomName?: string
  roomIndex?: number
  totalRooms?: number
  targetRoomId?: string
  transferredAttachments?: number
  totalAttachments?: number
  error?: string
}

/** A third-party peer's migration-consent request awaiting a human answer. */
export interface PendingMigrationRequestView {
  request_id: string
  room_id: string
  room_name: string
  old_host_node_id: string
  new_host_node_id: string
  new_host_name: string
  new_host_card_bundle: string
  new_host_endpoints: string[]
  address_mappings?: EndpointAddressMappingView[]
  requester_name: string
  status: 'pending' | 'accepted' | 'declined'
  created_at: string
  updated_at: string
}

export interface UiAttachment {
  filename: string
  media_type: string
  data?: string
  /** CAS attachment id when the Host uploaded the file in chunks. */
  attachment_id?: string
  /** Byte size reported by the upload record. */
  size?: number
  kind?: 'file' | 'image' | 'video' | 'audio' | 'sticker' | string
  /** Host media or sticker URL when the attachment is already stored. */
  url?: string
  sticker_id?: string
  /** True once the Host confirms the file exists in the local media cache. */
  cached?: boolean
}

export interface MessageEditView {
  version: number
  content: string
  edited_at: string
  edited_by: string
}

export interface ForwardedItemView {
  speaker_name: string
  content: string
  timestamp: string
  source_channel?: string
  source_message_id?: string
}

export interface RoomAnnouncementView {
  content: string
  updated_by?: string
  updated_by_name?: string
  updated_at?: string
  version?: number
}

export interface RoomBoardItemView {
  id: string
  title: string
  content?: string
  status: 'todo' | 'in_progress' | 'done' | null
  assignee_id?: string
  pinned_message_id?: string
  created_by?: string
  created_at?: string
  updated_at?: string
}

export interface RoomOperationView {
  id: string
  summary: string
  params_schema?: Record<string, unknown>
  guide?: string
}

export interface RoomOperationsView {
  protocol_version: number
  operations: RoomOperationView[]
  caller_role?: 'owner' | 'admin' | 'member'
  room_kind?: 'group' | 'channel' | 'space'
  archived?: boolean
}

export interface RoomReadReceiptCursorView {
  member_id: string
  owner_id: string
  last_read_seq: number
  updated_at: string
}

export interface RoomReadReceiptsView {
  enabled: boolean
  cursors: RoomReadReceiptCursorView[]
}

export interface RoomTypingView {
  actorId: string
  actorName: string
  expiresAt: number
}

export interface StickerView {
  id: string
  name: string
  filename: string
  mediaType: string
  size: number
  createdAt: string
}

export interface RoomAnalyticsView {
  room_id?: string
  days?: number
  totals?: {
    message_count?: number
    thread_message_count?: number
    edit_count?: number
    reaction_count?: number
    attachment_count?: number
    attachment_bytes?: number
  }
  top_members?: Array<{ member_id: string; message_count: number; last_active_at: string }>
  storage?: {
    total_bytes?: number
    file_count?: number
    by_kind?: Record<string, { count: number; bytes: number }>
  }
}

export interface NodeAnalyticsView {
  days?: number
  since_day?: string
  token_usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    call_count?: number
  }
  by_owner?: Array<{
    owner_id: string
    prompt_tokens: number
    completion_tokens: number
    call_count: number
  }>
  by_channel?: Array<{
    channel_key: string
    prompt_tokens: number
    completion_tokens: number
    call_count: number
  }>
  attention_routes?: Array<{ route: string; count: number }>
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
  seq?: number
  replyToId?: string | null
  threadRootId?: string | null
  editedAt?: string | null
  editVersion?: number
  editHistory?: MessageEditView[]
  recalledAt?: string | null
  recalledBy?: string | null
  forwardedItems?: ForwardedItemView[]
  reactions?: Record<string, string[]>
  threadReplyCount?: number
  threadLatestAt?: string | null
  threadLatestSpeaker?: string | null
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
  kind: 'user' | 'main' | 'sprite' | 'local_agent' | 'peer'
  display_name?: string
  participant_id?: string
  /** Owning node of a remote peer member. */
  node_id?: string
  /** `main` or `sprite:<id>` on the remote node. */
  remote_actor?: string
  attention_mode?: 'immediate' | 'mention_only' | 'mention_or_badge' | 'muted' | 'digest' | 'badge'
  role?: 'owner' | 'admin' | 'member'
}

export interface RoomUpdatePatch {
  name?: string
  description?: string
  members?: RoomMemberInput[]
  defaultUnmentionedPolicy?: 'main_only' | 'member_modes'
  maxAutoHops?: number
  kind?: 'group' | 'channel' | 'space'
  space_id?: string | null
  child_room_ids?: string[]
  channel_post_policy?: 'all' | 'admins_only'
  allow_comments?: boolean
  allow_member_dm?: boolean
  read_receipts_enabled?: boolean
  analytics_visibility?: 'owner_only' | 'admins'
  max_attachment_bytes?: number
  max_room_storage_bytes?: number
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

/** How much one channel may notify the human: everything, mentions only, or nothing. */
export type ChannelNotificationLevel = 'all' | 'mentions' | 'off'

/** Independent human Ed25519 identity as returned by `identity.info`. */
export interface HumanIdentityView {
  identityId: string
  publicKey: string
  createdAt: string
  credentialKind: 'local_key'
  storageBackend: 'dsh_credentials' | 'file'
}

/** `all`, `none`, or an explicit list of exposed sprite ids. */
export type ExposedSpritesPolicy = 'all' | 'none' | string[]

export interface PeerSettingsView {
  public_card_enabled: boolean
  default_exposed_sprites: ExposedSpritesPolicy
}

/** One trusted peer in a CoWorker node's roster. */
export interface PeerRecordView {
  node_id: string
  kind: 'coworker' | 'external_a2a'
  display_name: string
  public_key?: string
  card?: Record<string, unknown> | null
  endpoints?: { direct_urls?: string[]; relay_url?: string }
  /** Present only on an admin-authorized roster read. */
  auth_token?: string
  enabled: boolean
  allow_auto_join_rooms: boolean
  exposed_sprites: ExposedSpritesPolicy
  created_at?: string
  updated_at?: string
}

/** One pending F2F room invitation received by a CoWorker node. */
export interface PendingInviteView {
  invite_id: string
  room_id: string
  room_name: string
  room_kind?: 'group' | 'channel' | 'space'
  host_node_id: string
  inviter_node_id: string
  inviter_name: string
  target_actor: string
  status: 'pending' | 'accepted' | 'declined'
  created_at: string
  updated_at: string
  room_snapshot?: Record<string, unknown>
}

/** Peer directory and room federation state of one CoWorker teammate. */
export interface CoworkerPeersView {
  coworkerId: string
  displayName: string
  online: boolean
  nodeId: string | null
  supported: boolean
  adminAuthorized: boolean
  settings: PeerSettingsView | null
  peers: PeerRecordView[]
  invites: PendingInviteView[]
  sprites: Array<{ id: string; name: string; role?: string; status?: string }>
}

export interface RoomPeerLinkStatusView {
  nodeId: string
  coworkerId: string | null
  displayName: string
  connectedInDsh: boolean
  directPaired: boolean
  kind: 'coworker' | 'external_a2a' | 'unknown'
}

export interface RoomFederationStatusView {
  mode: 'local_only' | 'direct_peer' | 'dsh_bridged' | 'mixed'
  hostCoworkerId: string
  hostNodeId: string | null
  remoteNodes: RoomPeerLinkStatusView[]
  unpairedCoworkerIds: string[]
}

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
  userProfile: { name: string; prompted: boolean; checklistDismissed?: boolean }
  /** `${coworkerId}::${channelId}` -> how much the channel may notify. */
  notificationLevels: Record<string, ChannelNotificationLevel>
  /** `${coworkerId}::${channelId}` -> `@所有人` counts as an ordinary message. */
  silentMentionAll: Record<string, boolean>
  /** `${coworkerId}::${channelId}` -> alias. */
  channelAliases: Record<string, string>
  /** `${coworkerId}::${channelId}` -> a mention arrived on an inactive channel. */
  mentionedChannels: Record<string, boolean>
  /** `${coworkerId}::room:${roomId}` -> HATEOAS capability document. */
  roomOperations: Record<string, RoomOperationsView>
  /** `${coworkerId}::room:${roomId}` -> read receipt cursors. */
  roomReadReceipts: Record<string, RoomReadReceiptsView>
  /** `${coworkerId}::room:${roomId}` -> currently typing members (5s TTL). */
  roomTyping: Record<string, RoomTypingView[]>
  /** `${coworkerId}::room:${roomId}::${threadRootId}` -> thread replies. */
  threadMessages: Record<string, UiMessage[]>
  stickers: StickerView[]
  cacheStats: { fileCount: number; totalBytes: number }
  /** The human's own identity, deliberately separate from every teammate node. */
  humanIdentity: HumanIdentityView | null
  /** `coworkerId` -> peer roster / federation capability snapshot. */
  peersByCoworker: Record<string, CoworkerPeersView>
  /** `${coworkerId}::room:${roomId}` -> federation mode and remote links. */
  roomFederation: Record<string, RoomFederationStatusView>
  /** Pending F2F room invites across every online teammate. */
  pendingInvites: Array<{
    coworkerId: string
    coworkerName: string
    invite: PendingInviteView
  }>
  /** Pending third-party migration-consent requests across online teammates. */
  pendingMigrationRequests: Array<{
    coworkerId: string
    coworkerName: string
    request: PendingMigrationRequestView
  }>
  /** Live batch migration progress emitted by the Host. */
  migrationProgress: MigrationProgressView | null
}
