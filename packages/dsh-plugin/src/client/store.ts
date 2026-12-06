import type {
  ActiveView,
  BatchMigrationPreflightView,
  BatchMigrationResultView,
  ChannelNotificationLevel,
  ChannelView,
  ClientContext,
  CoworkerCredentials,
  CoworkerDetail,
  CoworkerPeersView,
  CoworkerUiState,
  CoworkerView,
  DshConversationSummary,
  DshModelProvider,
  DshModelsCatalog,
  EndpointAddressMappingView,
  ExposedSpritesPolicy,
  ForwardedItemView,
  HumanIdentityView,
  MessageEditView,
  MigrationMemberPreflightView,
  MigrationOwnedPairView,
  MigrationProgressStageView,
  MigrationProgressView,
  MigrationThirdPartyPeerView,
  NodeAnalyticsView,
  PeerRecordView,
  PeerSettingsView,
  PendingInviteView,
  PendingMigrationRequestView,
  RoomAnalyticsView,
  RoomBoardItemView,
  RoomFederationStatusView,
  RoomMemberInput,
  RoomMigrationPreflightView,
  RoomMigrationReceiptView,
  RoomMigrationTombstoneView,
  RoomOperationsView,
  RoomPeerLinkStatusView,
  RoomReadReceiptsView,
  RoomTypingView,
  RoomUpdatePatch,
  RoomView,
  StickerView,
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
  roomOperations: {},
  roomReadReceipts: {},
  roomTyping: {},
  threadMessages: {},
  stickers: [],
  cacheStats: { fileCount: 0, totalBytes: 0 },
  humanIdentity: null,
  peersByCoworker: {},
  roomFederation: {},
  pendingInvites: [],
  pendingMigrationRequests: [],
  migrationProgress: null,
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

function roomStateKey(coworkerId: string, roomId: string): string {
  return `${coworkerId}::room:${roomId}`
}

function threadStateKey(coworkerId: string, roomId: string, threadRootId: string): string {
  return `${roomStateKey(coworkerId, roomId)}::${threadRootId}`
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

function asUserProfile(raw: unknown): {
  name: string
  prompted: boolean
  checklistDismissed?: boolean
} {
  const profile = record(raw)
  const checklistDismissed =
    profile['checklistDismissed'] === true || profile['checklist_dismissed'] === true
  return {
    name: text(profile['name']).trim(),
    prompted: profile['prompted'] === true,
    ...(checklistDismissed ? { checklistDismissed: true } : {}),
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
  const editHistory = array(item['editHistory'] ?? item['edit_history'])
    .map((entry) => record(entry))
    .map<MessageEditView>((entry) => ({
      version: Number(entry['version'] ?? 0) || 0,
      content: text(entry['content']),
      edited_at: text(entry['edited_at'] ?? entry['editedAt']),
      edited_by: text(entry['edited_by'] ?? entry['editedBy']),
    }))
    .filter((entry) => entry.version > 0 || entry.content)
  const forwardedItems = array(item['forwardedItems'] ?? item['forwarded_items'])
    .map((entry) => record(entry))
    .map<ForwardedItemView>((entry) => ({
      speaker_name: text(entry['speaker_name'] ?? entry['speakerName']),
      content: text(entry['content']),
      timestamp: text(entry['timestamp']),
      ...(text(entry['source_channel'] ?? entry['sourceChannel'])
        ? { source_channel: text(entry['source_channel'] ?? entry['sourceChannel']) }
        : {}),
      ...(text(entry['source_message_id'] ?? entry['sourceMessageId'])
        ? { source_message_id: text(entry['source_message_id'] ?? entry['sourceMessageId']) }
        : {}),
    }))
    .filter((entry) => entry.content || entry.speaker_name)
  const reactions: Record<string, string[]> = {}
  for (const [emoji, actors] of Object.entries(record(item['reactions']))) {
    if (Array.isArray(actors)) reactions[emoji] = actors.map(String)
  }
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
    ...(Number.isFinite(Number(item['seq'])) ? { seq: Number(item['seq']) } : {}),
    ...(item['replyToId'] !== undefined || item['reply_to_id'] !== undefined
      ? { replyToId: text(item['replyToId'] ?? item['reply_to_id']) || null }
      : {}),
    ...(item['threadRootId'] !== undefined || item['thread_root_id'] !== undefined
      ? { threadRootId: text(item['threadRootId'] ?? item['thread_root_id']) || null }
      : {}),
    ...(item['editedAt'] !== undefined || item['edited_at'] !== undefined
      ? { editedAt: text(item['editedAt'] ?? item['edited_at']) || null }
      : {}),
    ...(Number.isFinite(Number(item['editVersion'] ?? item['edit_version']))
      ? { editVersion: Number(item['editVersion'] ?? item['edit_version']) }
      : {}),
    ...(editHistory.length > 0 ? { editHistory } : {}),
    ...(item['recalledAt'] !== undefined || item['recalled_at'] !== undefined
      ? { recalledAt: text(item['recalledAt'] ?? item['recalled_at']) || null }
      : {}),
    ...(item['recalledBy'] !== undefined || item['recalled_by'] !== undefined
      ? { recalledBy: text(item['recalledBy'] ?? item['recalled_by']) || null }
      : {}),
    ...(forwardedItems.length > 0 ? { forwardedItems } : {}),
    ...(Object.keys(reactions).length > 0 ? { reactions } : {}),
    ...(Number(item['threadReplyCount'] ?? item['thread_reply_count'] ?? 0) > 0
      ? { threadReplyCount: Number(item['threadReplyCount'] ?? item['thread_reply_count']) }
      : {}),
    ...(item['threadLatestAt'] !== undefined || item['thread_latest_at'] !== undefined
      ? { threadLatestAt: text(item['threadLatestAt'] ?? item['thread_latest_at']) || null }
      : {}),
    ...(item['threadLatestSpeaker'] !== undefined || item['thread_latest_speaker'] !== undefined
      ? {
          threadLatestSpeaker:
            text(item['threadLatestSpeaker'] ?? item['thread_latest_speaker']) || null,
        }
      : {}),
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
  const kindRaw = text(item['kind'], 'group')
  const kind: RoomView['kind'] = kindRaw === 'channel' || kindRaw === 'space' ? kindRaw : 'group'
  const archivedRaw = text(item['archivedReason'] ?? item['archived_reason'])
  const announcementRaw = record(item['announcement'])
  const board = array(item['board'])
    .map((entry) => record(entry))
    .map<RoomBoardItemView>((entry) => {
      const statusRaw = entry['status']
      return {
        id: text(entry['id']),
        title: text(entry['title']),
        ...(text(entry['content']) ? { content: text(entry['content']) } : {}),
        status:
          statusRaw === 'todo' || statusRaw === 'in_progress' || statusRaw === 'done'
            ? statusRaw
            : null,
        ...(text(entry['assignee_id'] ?? entry['assigneeId'])
          ? { assignee_id: text(entry['assignee_id'] ?? entry['assigneeId']) }
          : {}),
        ...(text(entry['pinned_message_id'] ?? entry['pinnedMessageId'])
          ? { pinned_message_id: text(entry['pinned_message_id'] ?? entry['pinnedMessageId']) }
          : {}),
        ...(text(entry['created_by']) ? { created_by: text(entry['created_by']) } : {}),
        ...(text(entry['created_at']) ? { created_at: text(entry['created_at']) } : {}),
        ...(text(entry['updated_at']) ? { updated_at: text(entry['updated_at']) } : {}),
      }
    })
    .filter((entry) => entry.id && entry.title)
  const spaceId = text(item['space_id'] ?? item['spaceId'])
  const childIds = array(item['child_room_ids'] ?? item['childRoomIds']).map(String)
  const analyticsRaw = text(item['analytics_visibility'] ?? item['analyticsVisibility'])
  const postPolicyRaw = text(item['channel_post_policy'] ?? item['channelPostPolicy'])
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
    kind,
    space_id: spaceId || null,
    child_room_ids: childIds,
    announcement:
      Object.keys(announcementRaw).length > 0
        ? {
            content: text(announcementRaw['content']),
            ...(text(announcementRaw['updated_by'])
              ? { updated_by: text(announcementRaw['updated_by']) }
              : {}),
            ...(text(announcementRaw['updated_by_name'])
              ? { updated_by_name: text(announcementRaw['updated_by_name']) }
              : {}),
            ...(text(announcementRaw['updated_at'])
              ? { updated_at: text(announcementRaw['updated_at']) }
              : {}),
            ...(Number.isFinite(Number(announcementRaw['version']))
              ? { version: Number(announcementRaw['version']) }
              : {}),
          }
        : null,
    board,
    channel_post_policy: postPolicyRaw === 'admins_only' ? 'admins_only' : 'all',
    allow_comments: item['allow_comments'] !== false && item['allowComments'] !== false,
    allow_member_dm: item['allow_member_dm'] === true || item['allowMemberDm'] === true,
    read_receipts_enabled:
      item['read_receipts_enabled'] === true || item['readReceiptsEnabled'] === true,
    analytics_visibility: analyticsRaw === 'admins' ? 'admins' : 'owner_only',
    ...(Number.isFinite(Number(item['max_attachment_bytes'] ?? item['maxAttachmentBytes']))
      ? {
          max_attachment_bytes: Number(item['max_attachment_bytes'] ?? item['maxAttachmentBytes']),
        }
      : {}),
    ...(Number.isFinite(Number(item['max_room_storage_bytes'] ?? item['maxRoomStorageBytes']))
      ? {
          max_room_storage_bytes: Number(
            item['max_room_storage_bytes'] ?? item['maxRoomStorageBytes'],
          ),
        }
      : {}),
    archivedReason: archivedRaw === 'left' || archivedRaw === 'kicked' ? archivedRaw : null,
    migrated_to: asTombstone(item['migrated_to'] ?? item['migratedTo']),
  }
}

function asSticker(raw: unknown): StickerView | null {
  const item = record(raw)
  const id = text(item['id'])
  if (!id) return null
  return {
    id,
    name: text(item['name'], id),
    filename: text(item['filename']),
    mediaType: text(item['mediaType'] ?? item['media_type'], 'image/png'),
    size: Number(item['size'] ?? 0) || 0,
    createdAt: text(item['createdAt'] ?? item['created_at']),
  }
}

function asRoomOperations(raw: unknown): RoomOperationsView {
  const item = record(raw)
  const protocolVersion = Number(item['protocol_version'] ?? item['protocolVersion'] ?? 0) || 0
  return {
    protocol_version: protocolVersion,
    operations: array(item['operations'])
      .map((entry) => record(entry))
      .map((entry) => ({
        id: text(entry['id']),
        summary: text(entry['summary']),
        ...(entry['params_schema'] && typeof entry['params_schema'] === 'object'
          ? { params_schema: record(entry['params_schema']) }
          : {}),
        ...(text(entry['guide']) ? { guide: text(entry['guide']) } : {}),
      }))
      .filter((entry) => entry.id),
    ...(text(item['caller_role']) === 'owner' ||
    text(item['caller_role']) === 'admin' ||
    text(item['caller_role']) === 'member'
      ? { caller_role: text(item['caller_role']) as 'owner' | 'admin' | 'member' }
      : {}),
    ...(text(item['room_kind']) === 'channel' ||
    text(item['room_kind']) === 'space' ||
    text(item['room_kind']) === 'group'
      ? { room_kind: text(item['room_kind']) as 'group' | 'channel' | 'space' }
      : {}),
    ...(item['archived'] === true ? { archived: true } : {}),
  }
}

function asReadReceipts(raw: unknown): RoomReadReceiptsView {
  const item = record(raw)
  return {
    enabled: item['enabled'] === true,
    cursors: array(item['cursors'])
      .map((entry) => record(entry))
      .map((entry) => ({
        member_id: text(entry['member_id']),
        owner_id: text(entry['owner_id']),
        last_read_seq: Number(entry['last_read_seq'] ?? 0) || 0,
        updated_at: text(entry['updated_at']),
      }))
      .filter((entry) => entry.member_id),
  }
}

function asHumanIdentity(raw: unknown): HumanIdentityView | null {
  const item = record(raw)
  const identityId = text(item['identityId'] ?? item['identity_id']).trim()
  if (!identityId) return null
  return {
    identityId,
    publicKey: text(item['publicKey'] ?? item['public_key']),
    createdAt: text(item['createdAt'] ?? item['created_at']),
    credentialKind: 'local_key',
    storageBackend:
      text(item['storageBackend'] ?? item['storage_backend']) === 'file'
        ? 'file'
        : 'dsh_credentials',
  }
}

function asExposedSprites(raw: unknown): ExposedSpritesPolicy {
  if (raw === 'all' || raw === 'none') return raw
  if (Array.isArray(raw)) return raw.map(String)
  return 'none'
}

function asPeerSettings(raw: unknown): PeerSettingsView | null {
  const item = record(raw)
  if (Object.keys(item).length === 0) return null
  return {
    public_card_enabled: item['public_card_enabled'] === true,
    default_exposed_sprites: asExposedSprites(item['default_exposed_sprites']),
  }
}

function asPeerRecord(raw: unknown): PeerRecordView | null {
  const item = record(raw)
  const nodeId = text(item['node_id'] ?? item['nodeId']).trim()
  if (!nodeId) return null
  const card = record(item['card'])
  const endpoints = record(item['endpoints'])
  return {
    node_id: nodeId,
    kind: text(item['kind']) === 'external_a2a' ? 'external_a2a' : 'coworker',
    display_name: text(item['display_name'] ?? item['displayName'], nodeId),
    ...(text(item['public_key']) ? { public_key: text(item['public_key']) } : {}),
    ...(Object.keys(card).length > 0 ? { card } : {}),
    endpoints: {
      direct_urls: array(endpoints['direct_urls']).map(String),
      ...(text(endpoints['relay_url']) ? { relay_url: text(endpoints['relay_url']) } : {}),
    },
    ...(text(item['auth_token']) ? { auth_token: text(item['auth_token']) } : {}),
    enabled: item['enabled'] !== false,
    allow_auto_join_rooms: item['allow_auto_join_rooms'] === true,
    exposed_sprites: asExposedSprites(item['exposed_sprites']),
    ...(text(item['created_at']) ? { created_at: text(item['created_at']) } : {}),
    ...(text(item['updated_at']) ? { updated_at: text(item['updated_at']) } : {}),
  }
}

function asPendingInvite(raw: unknown): PendingInviteView | null {
  const item = record(raw)
  const inviteId = text(item['invite_id'] ?? item['inviteId']).trim()
  const roomId = text(item['room_id'] ?? item['roomId']).trim()
  if (!inviteId || !roomId) return null
  const statusRaw = text(item['status'])
  const kindRaw = text(item['room_kind'] ?? item['roomKind'])
  const snapshot = record(item['room_snapshot'] ?? item['roomSnapshot'])
  return {
    invite_id: inviteId,
    room_id: roomId,
    room_name: text(item['room_name'] ?? item['roomName'], roomId),
    room_kind:
      kindRaw === 'channel' || kindRaw === 'space' || kindRaw === 'group' ? kindRaw : 'group',
    host_node_id: text(item['host_node_id'] ?? item['hostNodeId']),
    inviter_node_id: text(item['inviter_node_id'] ?? item['inviterNodeId']),
    inviter_name: text(item['inviter_name'] ?? item['inviterName']),
    target_actor: text(item['target_actor'] ?? item['targetActor']),
    status: statusRaw === 'accepted' || statusRaw === 'declined' ? statusRaw : 'pending',
    created_at: text(item['created_at'] ?? item['createdAt']),
    updated_at: text(item['updated_at'] ?? item['updatedAt']),
    ...(Object.keys(snapshot).length > 0 ? { room_snapshot: snapshot } : {}),
  }
}

function asCoworkerPeers(raw: unknown): CoworkerPeersView | null {
  const item = record(raw)
  const coworkerId = text(item['coworkerId'] ?? item['coworker_id']).trim()
  if (!coworkerId) return null
  const settings = asPeerSettings(item['settings'])
  return {
    coworkerId,
    displayName: text(item['displayName'] ?? item['display_name'], coworkerId),
    online: item['online'] === true,
    nodeId: text(item['nodeId'] ?? item['node_id']) || null,
    supported: item['supported'] === true,
    adminAuthorized: item['adminAuthorized'] === true,
    settings,
    peers: array(item['peers'])
      .map(asPeerRecord)
      .filter((peer): peer is PeerRecordView => peer !== null),
    invites: array(item['invites'])
      .map(asPendingInvite)
      .filter((invite): invite is PendingInviteView => invite !== null),
    sprites: array(item['sprites'])
      .map((entry) => record(entry))
      .map((entry) => ({
        id: text(entry['id']),
        name: text(entry['name'], text(entry['id'])),
        ...(text(entry['role']) ? { role: text(entry['role']) } : {}),
        ...(text(entry['status']) ? { status: text(entry['status']) } : {}),
      }))
      .filter((entry) => entry.id),
  }
}

function asRoomPeerLink(raw: unknown): RoomPeerLinkStatusView | null {
  const item = record(raw)
  const nodeId = text(item['nodeId'] ?? item['node_id']).trim()
  if (!nodeId) return null
  const kindRaw = text(item['kind'])
  return {
    nodeId,
    coworkerId: text(item['coworkerId'] ?? item['coworker_id']) || null,
    displayName: text(item['displayName'] ?? item['display_name'], nodeId),
    connectedInDsh: item['connectedInDsh'] === true,
    directPaired: item['directPaired'] === true,
    kind: kindRaw === 'coworker' || kindRaw === 'external_a2a' ? kindRaw : 'unknown',
  }
}

function asRoomFederation(raw: unknown): RoomFederationStatusView | null {
  const item = record(raw)
  const hostCoworkerId = text(item['hostCoworkerId'] ?? item['host_coworker_id']).trim()
  const modeRaw = text(item['mode'])
  if (!hostCoworkerId) return null
  return {
    mode:
      modeRaw === 'direct_peer' || modeRaw === 'dsh_bridged' || modeRaw === 'mixed'
        ? modeRaw
        : 'local_only',
    hostCoworkerId,
    hostNodeId: text(item['hostNodeId'] ?? item['host_node_id']) || null,
    remoteNodes: array(item['remoteNodes'] ?? item['remote_nodes'])
      .map(asRoomPeerLink)
      .filter((node): node is RoomPeerLinkStatusView => node !== null),
    unpairedCoworkerIds: array(item['unpairedCoworkerIds'] ?? item['unpaired_coworker_ids']).map(
      String,
    ),
  }
}

function asAddressMapping(raw: unknown): EndpointAddressMappingView | null {
  const item = record(raw)
  const from = text(item['from']).trim()
  const to = text(item['to']).trim()
  return from && to ? { from, to } : null
}

function asTombstone(raw: unknown): RoomMigrationTombstoneView | null {
  const item = record(raw)
  const nodeId = text(item['new_host_node_id'] ?? item['newHostNodeId']).trim()
  const roomId = text(item['new_room_id'] ?? item['newRoomId']).trim()
  if (!nodeId || !roomId) return null
  const mappings = array(item['address_mappings'] ?? item['addressMappings'])
    .map(asAddressMapping)
    .filter((mapping): mapping is EndpointAddressMappingView => mapping !== null)
  return {
    new_host_node_id: nodeId,
    ...(text(item['new_host_name'] ?? item['newHostName'])
      ? { new_host_name: text(item['new_host_name'] ?? item['newHostName']) }
      : {}),
    new_host_endpoints: array(item['new_host_endpoints'] ?? item['newHostEndpoints']).map(String),
    new_room_id: roomId,
    ...(mappings.length > 0 ? { address_mappings: mappings } : {}),
    ...(text(item['migrated_at'] ?? item['migratedAt'])
      ? { migrated_at: text(item['migrated_at'] ?? item['migratedAt']) }
      : {}),
    ...(text(item['migrated_by'] ?? item['migratedBy'])
      ? { migrated_by: text(item['migrated_by'] ?? item['migratedBy']) }
      : {}),
    ...(text(item['reason']) ? { reason: text(item['reason']) } : {}),
  }
}

function asMigrationMember(raw: unknown): MigrationMemberPreflightView | null {
  const item = record(raw)
  const id = text(item['member_id'] ?? item['id']).trim()
  if (!id) return null
  const statusRaw = text(item['status'])
  const status: MigrationMemberPreflightView['status'] =
    statusRaw === 'reachable' || statusRaw === 'unreachable' ? statusRaw : 'missing_trust'
  return {
    member_id: text(item['member_id'], id),
    id: text(item['id'], id),
    member_name: text(item['member_name'] ?? item['display_name'], id),
    display_name: text(item['display_name'] ?? item['member_name'], id),
    member_kind: text(item['member_kind'] ?? item['kind']),
    kind: text(item['kind'] ?? item['member_kind']),
    node_id: text(item['node_id']) || null,
    ...(text(item['remote_actor']) ? { remote_actor: text(item['remote_actor']) } : {}),
    status,
    reason_code: text(item['reason_code']),
    suggested_action: text(item['suggested_action']),
    target_trusts_member: item['target_trusts_member'] === true,
    member_trusts_target: item['member_trusts_target'] === true,
    member_endpoints: array(item['member_endpoints']).map(String),
    resolved_endpoints: array(item['resolved_endpoints']).map(String),
  }
}

function asRoomPreflight(raw: unknown): RoomMigrationPreflightView | null {
  const item = record(raw)
  const roomId = text(item['roomId'] ?? item['room_id']).trim()
  if (!roomId) return null
  const statusRaw = text(item['status'])
  const counts = record(item['counts'])
  return {
    roomId,
    roomName: text(item['roomName'] ?? item['room_name'], roomId),
    status: statusRaw === 'red' || statusRaw === 'yellow' ? statusRaw : 'green',
    counts: {
      reachable: Number(counts['reachable'] ?? 0) || 0,
      missing_trust: Number(counts['missing_trust'] ?? 0) || 0,
      unreachable: Number(counts['unreachable'] ?? 0) || 0,
    },
    targetEndpoints: array(item['targetEndpoints'] ?? item['target_endpoints']).map(String),
    resolvedEndpoints: array(item['resolvedEndpoints'] ?? item['resolved_endpoints']).map(String),
    participants: array(item['participants'] ?? item['members'])
      .map(asMigrationMember)
      .filter((member): member is MigrationMemberPreflightView => member !== null),
    messageCount: Number(item['messageCount'] ?? item['message_count'] ?? 0) || 0,
    attachmentCount: Number(item['attachmentCount'] ?? item['attachment_count'] ?? 0) || 0,
    attachmentBytes: Number(item['attachmentBytes'] ?? item['attachment_bytes'] ?? 0) || 0,
  }
}

function asMigrationPreflight(raw: unknown): BatchMigrationPreflightView | null {
  const item = record(raw)
  const sourceCoworkerId = text(item['sourceCoworkerId'] ?? item['source_coworker_id']).trim()
  const targetCoworkerId = text(item['targetCoworkerId'] ?? item['target_coworker_id']).trim()
  if (!sourceCoworkerId || !targetCoworkerId) return null
  const statusRaw = text(item['overallStatus'] ?? item['overall_status'])
  return {
    sourceCoworkerId,
    targetCoworkerId,
    targetNodeId: text(item['targetNodeId'] ?? item['target_node_id']),
    targetEndpoints: array(item['targetEndpoints'] ?? item['target_endpoints']).map(String),
    resolvedEndpoints: array(item['resolvedEndpoints'] ?? item['resolved_endpoints']).map(String),
    overallStatus: statusRaw === 'red' || statusRaw === 'yellow' ? statusRaw : 'green',
    rooms: array(item['rooms'])
      .map(asRoomPreflight)
      .filter((room): room is RoomMigrationPreflightView => room !== null),
    totalMessages: Number(item['totalMessages'] ?? item['total_messages'] ?? 0) || 0,
    totalAttachments: Number(item['totalAttachments'] ?? item['total_attachments'] ?? 0) || 0,
    totalAttachmentBytes:
      Number(item['totalAttachmentBytes'] ?? item['total_attachment_bytes'] ?? 0) || 0,
    ownedPairsToTrust: array(item['ownedPairsToTrust'] ?? item['owned_pairs_to_trust'])
      .map((entry) => {
        const pair = record(entry)
        const coworkerAId = text(pair['coworkerAId'] ?? pair['coworker_a_id']).trim()
        const coworkerBId = text(pair['coworkerBId'] ?? pair['coworker_b_id']).trim()
        if (!coworkerAId || !coworkerBId) return null
        return {
          coworkerAId,
          coworkerBId,
          labelA: text(pair['labelA'] ?? pair['label_a'], coworkerAId),
          labelB: text(pair['labelB'] ?? pair['label_b'], coworkerBId),
        }
      })
      .filter((pair): pair is MigrationOwnedPairView => pair !== null),
    thirdPartyPeersToRequest: array(
      item['thirdPartyPeersToRequest'] ?? item['third_party_peers_to_request'],
    )
      .map((entry) => {
        const peer = record(entry)
        const peerNodeId = text(peer['peerNodeId'] ?? peer['peer_node_id']).trim()
        if (!peerNodeId) return null
        return {
          peerNodeId,
          displayName: text(peer['displayName'] ?? peer['display_name'], peerNodeId),
          roomIds: array(peer['roomIds'] ?? peer['room_ids']).map(String),
        }
      })
      .filter((peer): peer is MigrationThirdPartyPeerView => peer !== null),
  }
}

function asMigrationReceipt(raw: unknown): RoomMigrationReceiptView | null {
  const item = record(raw)
  const roomId = text(item['roomId'] ?? item['room_id']).trim()
  if (!roomId) return null
  return {
    roomId,
    roomName: text(item['roomName'] ?? item['room_name'], roomId),
    newRoomId: text(item['newRoomId'] ?? item['new_room_id'], roomId),
    ok: item['ok'] === true,
    ...(text(item['error']) ? { error: text(item['error']) } : {}),
    importedMessages: Number(item['importedMessages'] ?? item['imported_messages'] ?? 0) || 0,
    importedCursors: Number(item['importedCursors'] ?? item['imported_cursors'] ?? 0) || 0,
    totalAttachments: Number(item['totalAttachments'] ?? item['total_attachments'] ?? 0) || 0,
    transferredAttachments:
      Number(item['transferredAttachments'] ?? item['transferred_attachments'] ?? 0) || 0,
    failedAttachments: array(item['failedAttachments'] ?? item['failed_attachments']).map(
      (entry) => {
        const failure = record(entry)
        return {
          attachmentId: text(failure['attachmentId'] ?? failure['attachment_id']),
          filename: text(failure['filename']),
          error: text(failure['error']),
        }
      },
    ),
    tombstone: asTombstone(item['tombstone']),
  }
}

function asMigrationResult(raw: unknown): BatchMigrationResultView | null {
  const item = record(raw)
  const batchId = text(item['batchId'] ?? item['batch_id']).trim()
  const sourceCoworkerId = text(item['sourceCoworkerId'] ?? item['source_coworker_id']).trim()
  const targetCoworkerId = text(item['targetCoworkerId'] ?? item['target_coworker_id']).trim()
  if (!batchId || !sourceCoworkerId || !targetCoworkerId) return null
  return {
    batchId,
    sourceCoworkerId,
    targetCoworkerId,
    targetNodeId: text(item['targetNodeId'] ?? item['target_node_id']),
    targetEndpoints: array(item['targetEndpoints'] ?? item['target_endpoints']).map(String),
    receipts: array(item['receipts'])
      .map(asMigrationReceipt)
      .filter((receipt): receipt is RoomMigrationReceiptView => receipt !== null),
  }
}

function asMigrationProgress(raw: unknown): MigrationProgressView | null {
  const item = record(raw)
  const stageRaw = text(item['stage'])
  const stages: readonly MigrationProgressStageView[] = [
    'exporting',
    'importing',
    'attachments',
    'marking',
    'done',
    'failed',
  ]
  if (!stages.includes(stageRaw as MigrationProgressStageView)) return null
  const stage = stageRaw as MigrationProgressStageView
  const numeric = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === '') return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return {
    stage,
    ...(text(item['batchId'] ?? item['batch_id'])
      ? { batchId: text(item['batchId'] ?? item['batch_id']) }
      : {}),
    ...(text(item['sourceCoworkerId'] ?? item['source_coworker_id'])
      ? { sourceCoworkerId: text(item['sourceCoworkerId'] ?? item['source_coworker_id']) }
      : {}),
    ...(text(item['targetCoworkerId'] ?? item['target_coworker_id'])
      ? { targetCoworkerId: text(item['targetCoworkerId'] ?? item['target_coworker_id']) }
      : {}),
    ...(text(item['targetNodeId'] ?? item['target_node_id'])
      ? { targetNodeId: text(item['targetNodeId'] ?? item['target_node_id']) }
      : {}),
    ...(text(item['roomId'] ?? item['room_id'])
      ? { roomId: text(item['roomId'] ?? item['room_id']) }
      : {}),
    ...(text(item['roomName'] ?? item['room_name'])
      ? { roomName: text(item['roomName'] ?? item['room_name']) }
      : {}),
    ...(numeric(item['roomIndex'] ?? item['room_index']) !== undefined
      ? { roomIndex: numeric(item['roomIndex'] ?? item['room_index']) }
      : {}),
    ...(numeric(item['totalRooms'] ?? item['total_rooms']) !== undefined
      ? { totalRooms: numeric(item['totalRooms'] ?? item['total_rooms']) }
      : {}),
    ...(text(item['targetRoomId'] ?? item['target_room_id'])
      ? { targetRoomId: text(item['targetRoomId'] ?? item['target_room_id']) }
      : {}),
    ...(numeric(item['transferredAttachments'] ?? item['transferred_attachments']) !== undefined
      ? {
          transferredAttachments: numeric(
            item['transferredAttachments'] ?? item['transferred_attachments'],
          ),
        }
      : {}),
    ...(numeric(item['totalAttachments'] ?? item['total_attachments']) !== undefined
      ? { totalAttachments: numeric(item['totalAttachments'] ?? item['total_attachments']) }
      : {}),
    ...(text(item['error']) ? { error: text(item['error']) } : {}),
  }
}

function asPendingMigrationRequest(raw: unknown): PendingMigrationRequestView | null {
  const item = record(raw)
  const requestId = text(item['request_id'] ?? item['requestId']).trim()
  const roomId = text(item['room_id'] ?? item['roomId']).trim()
  if (!requestId || !roomId) return null
  const statusRaw = text(item['status'])
  return {
    request_id: requestId,
    room_id: roomId,
    room_name: text(item['room_name'] ?? item['roomName'], roomId),
    old_host_node_id: text(item['old_host_node_id'] ?? item['oldHostNodeId']),
    new_host_node_id: text(item['new_host_node_id'] ?? item['newHostNodeId']),
    new_host_name: text(item['new_host_name'] ?? item['newHostName']),
    new_host_card_bundle: text(item['new_host_card_bundle'] ?? item['newHostCardBundle']),
    new_host_endpoints: array(item['new_host_endpoints'] ?? item['newHostEndpoints']).map(String),
    ...(array(item['address_mappings'] ?? item['addressMappings']).length > 0
      ? {
          address_mappings: array(item['address_mappings'] ?? item['addressMappings'])
            .map(asAddressMapping)
            .filter((mapping): mapping is EndpointAddressMappingView => mapping !== null),
        }
      : {}),
    requester_name: text(item['requester_name'] ?? item['requesterName']),
    status: statusRaw === 'accepted' || statusRaw === 'declined' ? statusRaw : 'pending',
    created_at: text(item['created_at'] ?? item['createdAt']),
    updated_at: text(item['updated_at'] ?? item['updatedAt']),
  }
}

interface BrowserFileReader {
  result: string | ArrayBuffer | null
  error: unknown
  onerror: (() => void) | null
  onload: (() => void) | null
  readAsDataURL(blob: Blob): void
}

type BrowserFileReaderCtor = new () => BrowserFileReader

/**
 * Read a Blob as raw base64 without referencing the DOM `FileReader` type.
 * The Client bundle runs in the browser, while the repository's Node test
 * tsconfig compiles this module without DOM lib; the constructor is resolved
 * at runtime and a missing one rejects cleanly.
 */
function readAsBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const Ctor = (globalThis as unknown as { FileReader?: BrowserFileReaderCtor }).FileReader
    if (!Ctor) {
      reject(new Error('FileReader is unavailable'))
      return
    }
    const reader = new Ctor()
    reader.onerror = () =>
      reject(reader.error instanceof Error ? reader.error : new Error('failed to read file'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })
}

/** Read a browser File as raw base64 (no data-URL prefix). */
function readFileBase64(file: File): Promise<string> {
  return readAsBase64(file)
}

/** Fetch a Host sticker binary and return it as base64 for legacy DM sends. */
async function fetchStickerBase64(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { credentials: 'same-origin' })
    if (!response.ok) return null
    return await readAsBase64(await response.blob())
  } catch {
    return null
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
    nodeId: text(item['nodeId'] ?? item['node_id']) || null,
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
      const stickers = array(value['stickers'])
        .map(asSticker)
        .filter((item): item is StickerView => item !== null)
      const rawCache = record(value['cacheStats'])
      const cacheStats = {
        fileCount: Number(rawCache['fileCount'] ?? rawCache['file_count'] ?? 0) || 0,
        totalBytes: Number(rawCache['totalBytes'] ?? rawCache['total_bytes'] ?? 0) || 0,
      }
      const humanIdentity = asHumanIdentity(value['humanIdentity'])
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
        stickers,
        cacheStats,
        humanIdentity,
        activeCoworkerId: active,
        activeChannelId,
        messages,
        unread,
        totalUnread: this.totalUnreadOf(unread, notificationLevels, this.state.mentionedChannels),
        onlineCount: this.onlineCountOf(coworkers),
      })
      this.hostRouteGone = false
      // A restored selection still needs its full transcript: `baseline`
      // carries the newest page, and the Host answers the rest from its cache.
      if (active && activeChannelId) {
        void this.loadChannelHistory(active, activeChannelId)
      }
      // Peer rosters and room federation are a separate, non-blocking RPC so a
      // legacy Host without the peer surface still loads the chat baseline.
      void this.refreshPeersOverview()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.hostRouteGone =
        /\bHTTP\s+404\b/i.test(message) || /\/coworker\/baseline\b.*\b404\b/i.test(message)
      this.set({ loading: false, error: message })
      return false
    }
  }

  /** Apply one `peers.overview` payload to the three federation slices. */
  private applyPeersOverview(value: Record<string, unknown>): void {
    const peersByCoworker: Record<string, CoworkerPeersView> = {}
    for (const raw of array(value['coworkers'])) {
      const entry = asCoworkerPeers(raw)
      if (entry) peersByCoworker[entry.coworkerId] = entry
    }
    const roomFederation: Record<string, RoomFederationStatusView> = {}
    for (const [key, raw] of Object.entries(record(value['roomFederation']))) {
      const federation = asRoomFederation(raw)
      if (federation) roomFederation[key] = federation
    }
    const pendingInvites: CoworkerUiState['pendingInvites'] = []
    for (const raw of array(value['pendingInvites'])) {
      const item = record(raw)
      const coworkerId = text(item['coworkerId'] ?? item['coworker_id']).trim()
      const invite = asPendingInvite(item['invite'])
      if (!coworkerId || !invite) continue
      pendingInvites.push({
        coworkerId,
        coworkerName: text(
          item['coworkerName'] ?? item['coworker_name'],
          peersByCoworker[coworkerId]?.displayName ?? coworkerId,
        ),
        invite,
      })
    }
    const pendingMigrationRequests: CoworkerUiState['pendingMigrationRequests'] = []
    for (const raw of array(
      value['pendingMigrationRequests'] ?? value['pending_migration_requests'],
    )) {
      const item = record(raw)
      const coworkerId = text(item['coworkerId'] ?? item['coworker_id']).trim()
      const request = asPendingMigrationRequest(item['request'])
      if (!coworkerId || !request || request.status !== 'pending') continue
      pendingMigrationRequests.push({
        coworkerId,
        coworkerName: text(
          item['coworkerName'] ?? item['coworker_name'],
          peersByCoworker[coworkerId]?.displayName ?? coworkerId,
        ),
        request,
      })
    }
    this.set({
      peersByCoworker,
      roomFederation,
      pendingInvites,
      pendingMigrationRequests,
    })
  }

  /**
   * Non-blocking peer overview refresh.
   *
   * A Host that predates Phase 2-2 answers `unknown endpoint`; this must stay a
   * quiet capability gap instead of a page-level error.
   */
  async refreshPeersOverview(): Promise<void> {
    if (this.disposed) return
    try {
      const value = await this.call<Record<string, unknown>>('peers.overview')
      this.applyPeersOverview(record(value))
    } catch {
      // Legacy Host or a temporary transport failure: keep the last snapshot.
    }
  }

  async refreshIdentity(): Promise<HumanIdentityView | null> {
    try {
      const value = await this.call<Record<string, unknown>>('identity.info')
      const identity = asHumanIdentity(value)
      if (identity) this.set({ humanIdentity: identity })
      return identity
    } catch (error) {
      throw this.failure(error)
    }
  }

  async exportHumanIdentity(passphrase: string): Promise<{
    bundle: string
    identityId: string
    publicKey: string
  }> {
    try {
      const value = await this.call<Record<string, unknown>>('identity.export', { passphrase })
      return {
        bundle: text(value['bundle']),
        identityId: text(value['identityId'] ?? value['identity_id']),
        publicKey: text(value['publicKey'] ?? value['public_key']),
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  async importHumanIdentity(bundle: string, passphrase: string): Promise<HumanIdentityView | null> {
    try {
      const value = await this.call<Record<string, unknown>>('identity.import', {
        bundle,
        passphrase,
      })
      const identity = asHumanIdentity(value)
      if (identity) this.set({ humanIdentity: identity })
      void this.refreshPeersOverview()
      return identity
    } catch (error) {
      throw this.failure(error)
    }
  }

  async getPeerBundle(coworkerId: string): Promise<{
    bundle: string
    nodeId: string | null
    card: Record<string, unknown> | null
  }> {
    try {
      const value = await this.call<Record<string, unknown>>('peers.card', { coworkerId })
      const card = record(value['card'])
      return {
        bundle: text(value['bundle']),
        nodeId: text(value['nodeId'] ?? value['node_id']) || null,
        card: Object.keys(card).length > 0 ? card : null,
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  async pairCoworkers(coworkerAId: string, coworkerBId: string): Promise<void> {
    try {
      const value = await this.call<Record<string, unknown>>('peers.pairCoworkers', {
        coworkerAId,
        coworkerBId,
      })
      this.applyPeersOverview(record(value))
    } catch (error) {
      throw this.failure(error)
    }
  }

  async unpairCoworkers(coworkerAId: string, coworkerBId: string): Promise<void> {
    try {
      const value = await this.call<Record<string, unknown>>('peers.unpairCoworkers', {
        coworkerAId,
        coworkerBId,
      })
      this.applyPeersOverview(record(value))
    } catch (error) {
      throw this.failure(error)
    }
  }

  async addPeer(
    coworkerId: string,
    input: {
      cardOrBundle: string | Record<string, unknown>
      displayName?: string
      authToken?: string
      exposedSprites?: ExposedSpritesPolicy
      allowAutoJoinRooms?: boolean
    },
  ): Promise<void> {
    try {
      await this.call<Record<string, unknown>>('peers.add', {
        coworkerId,
        cardOrBundle: input.cardOrBundle,
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.authToken ? { authToken: input.authToken } : {}),
        ...(input.exposedSprites !== undefined ? { exposedSprites: input.exposedSprites } : {}),
        ...(input.allowAutoJoinRooms !== undefined
          ? { allowAutoJoinRooms: input.allowAutoJoinRooms }
          : {}),
      })
      await this.refreshPeersOverview()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async updatePeer(
    coworkerId: string,
    peerNodeId: string,
    patch: {
      enabled?: boolean
      displayName?: string
      exposedSprites?: ExposedSpritesPolicy
      allowAutoJoinRooms?: boolean
      authToken?: string | null
    },
  ): Promise<void> {
    try {
      await this.call<Record<string, unknown>>('peers.update', {
        coworkerId,
        peerNodeId,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.exposedSprites !== undefined ? { exposedSprites: patch.exposedSprites } : {}),
        ...(patch.allowAutoJoinRooms !== undefined
          ? { allowAutoJoinRooms: patch.allowAutoJoinRooms }
          : {}),
        ...(patch.authToken !== undefined ? { authToken: patch.authToken } : {}),
      })
      await this.refreshPeersOverview()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async removePeer(coworkerId: string, peerNodeId: string): Promise<void> {
    try {
      await this.call<Record<string, unknown>>('peers.remove', { coworkerId, peerNodeId })
      await this.refreshPeersOverview()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async updatePeerSettings(
    coworkerId: string,
    patch: {
      publicCardEnabled?: boolean
      defaultExposedSprites?: ExposedSpritesPolicy
    },
  ): Promise<PeerSettingsView | null> {
    try {
      const value = await this.call<Record<string, unknown>>('peers.updateSettings', {
        coworkerId,
        ...(patch.publicCardEnabled !== undefined
          ? { publicCardEnabled: patch.publicCardEnabled }
          : {}),
        ...(patch.defaultExposedSprites !== undefined
          ? { defaultExposedSprites: patch.defaultExposedSprites }
          : {}),
      })
      await this.refreshPeersOverview()
      return asPeerSettings(value['settings'])
    } catch (error) {
      throw this.failure(error)
    }
  }

  async acceptInvite(coworkerId: string, inviteId: string): Promise<PendingInviteView | null> {
    try {
      const value = await this.call<Record<string, unknown>>('invites.accept', {
        coworkerId,
        inviteId,
      })
      await this.refreshCoworker(coworkerId).catch(() => undefined)
      await this.refreshPeersOverview()
      return asPendingInvite(value['invite'])
    } catch (error) {
      throw this.failure(error)
    }
  }

  async declineInvite(coworkerId: string, inviteId: string): Promise<PendingInviteView | null> {
    try {
      const value = await this.call<Record<string, unknown>>('invites.decline', {
        coworkerId,
        inviteId,
      })
      await this.refreshPeersOverview()
      return asPendingInvite(value['invite'])
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Run the Host's reachability/trust preflight for a room batch. */
  async preflightRoomMigration(input: {
    sourceCoworkerId: string
    targetCoworkerId: string
    roomIds: readonly string[]
    addressMappings?: readonly EndpointAddressMappingView[]
    probeReachability?: boolean
  }): Promise<BatchMigrationPreflightView> {
    try {
      const value = await this.call<Record<string, unknown>>('migration.preflight', {
        sourceCoworkerId: input.sourceCoworkerId,
        targetCoworkerId: input.targetCoworkerId,
        roomIds: [...input.roomIds],
        ...(input.addressMappings && input.addressMappings.length > 0
          ? { addressMappings: input.addressMappings.map((mapping) => ({ ...mapping })) }
          : {}),
        ...(input.probeReachability !== undefined
          ? { probeReachability: input.probeReachability }
          : {}),
      })
      const preflight = asMigrationPreflight(value)
      if (!preflight) throw new Error('invalid migration preflight response')
      return preflight
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Execute a batch migration, then refresh the affected rooms and peer state. */
  async executeRoomMigration(input: {
    sourceCoworkerId: string
    targetCoworkerId: string
    roomIds: readonly string[]
    addressMappings?: readonly EndpointAddressMappingView[]
    newRoomIds?: Readonly<Record<string, string>>
    reason?: string
  }): Promise<BatchMigrationResultView> {
    this.set({ migrationProgress: null })
    try {
      const value = await this.call<Record<string, unknown>>('migration.execute', {
        sourceCoworkerId: input.sourceCoworkerId,
        targetCoworkerId: input.targetCoworkerId,
        roomIds: [...input.roomIds],
        ...(input.addressMappings && input.addressMappings.length > 0
          ? { addressMappings: input.addressMappings.map((mapping) => ({ ...mapping })) }
          : {}),
        ...(input.newRoomIds ? { newRoomIds: { ...input.newRoomIds } } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      })
      const result = asMigrationResult(value)
      if (!result) throw new Error('invalid migration result response')
      return result
    } catch (error) {
      throw this.failure(error)
    } finally {
      await Promise.allSettled([
        this.refreshCoworker(input.sourceCoworkerId),
        this.refreshCoworker(input.targetCoworkerId),
      ])
      await this.refreshPeersOverview()
      this.set({ migrationProgress: null })
    }
  }

  /** One-click mutual pairing for owned CoWorkers missing target trust. */
  async pairOwnedForMigration(
    targetCoworkerId: string,
    coworkerIds: readonly string[],
  ): Promise<Record<string, unknown>> {
    try {
      const value = await this.call<Record<string, unknown>>('migration.pairOwned', {
        targetCoworkerId,
        coworkerIds: [...coworkerIds],
      })
      await this.refreshPeersOverview()
      return value
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Ask third-party peers to explicitly consent to the new room host. */
  async requestPeerMigrationTrust(input: {
    sourceCoworkerId: string
    targetCoworkerId: string
    roomId: string
    peerNodeIds: readonly string[]
    addressMappings?: readonly EndpointAddressMappingView[]
    requesterName?: string
  }): Promise<Record<string, unknown>> {
    try {
      return await this.call<Record<string, unknown>>('migration.requestPeerTrust', {
        sourceCoworkerId: input.sourceCoworkerId,
        targetCoworkerId: input.targetCoworkerId,
        roomId: input.roomId,
        peerNodeIds: [...input.peerNodeIds],
        ...(input.addressMappings && input.addressMappings.length > 0
          ? { addressMappings: input.addressMappings.map((mapping) => ({ ...mapping })) }
          : {}),
        ...(input.requesterName ? { requesterName: input.requesterName } : {}),
      })
    } catch (error) {
      throw this.failure(error)
    }
  }

  private dropPendingMigrationRequest(coworkerId: string, requestId: string): void {
    this.set({
      pendingMigrationRequests: this.state.pendingMigrationRequests.filter(
        (entry) => !(entry.coworkerId === coworkerId && entry.request.request_id === requestId),
      ),
    })
  }

  /** Accept a third-party migration request only after explicit human consent. */
  async acceptMigrationRequest(
    coworkerId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    try {
      const value = await this.call<Record<string, unknown>>('migration.requests.accept', {
        coworkerId,
        requestId,
      })
      this.dropPendingMigrationRequest(coworkerId, requestId)
      await this.refreshCoworker(coworkerId).catch(() => undefined)
      await this.refreshPeersOverview()
      return value
    } catch (error) {
      throw this.failure(error)
    }
  }

  async declineMigrationRequest(
    coworkerId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    try {
      const value = await this.call<Record<string, unknown>>('migration.requests.decline', {
        coworkerId,
        requestId,
      })
      this.dropPendingMigrationRequest(coworkerId, requestId)
      await this.refreshPeersOverview()
      return value
    } catch (error) {
      throw this.failure(error)
    }
  }

  /**
   * Open the migrated room on the coworker that now hosts it.
   *
   * Returns `false` when the new host is not connected to this DSH, so the
   * tombstone banner can explain how to add it instead of navigating nowhere.
   */
  async jumpToMigratedRoom(tombstone: RoomMigrationTombstoneView): Promise<boolean> {
    const targetNodeId = text(tombstone.new_host_node_id).trim()
    const roomId = text(tombstone.new_room_id).trim()
    if (!targetNodeId || !roomId) return false
    const coworker = this.state.coworkers.find(
      (entry) =>
        entry.online &&
        (entry.nodeId === targetNodeId ||
          this.state.peersByCoworker[entry.id]?.nodeId === targetNodeId),
    )
    if (!coworker) return false
    const loaded =
      this.state.details[coworker.id]?.rooms.some((room) => room.id === roomId) === true
    if (!loaded) {
      await this.refreshCoworker(coworker.id)
    }
    let room = this.state.details[coworker.id]?.rooms.find((entry) => entry.id === roomId)
    if (!room) {
      await this.loadBaseline()
      room = this.state.details[coworker.id]?.rooms.find((entry) => entry.id === roomId)
    }
    if (!room) return false
    this.selectConversation(coworker.id, `room:${roomId}`)
    return true
  }

  async sendRoomMemberDm(
    coworkerId: string,
    roomId: string,
    targetMemberId: string,
    content: string,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.call<Record<string, unknown>>('rooms.memberDm', {
        coworkerId,
        roomId,
        targetMemberId,
        content,
      })
    } catch (error) {
      throw this.failure(error)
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
    // page (rooms) or the full local history (direct chats) so reopening or
    // restarting does not blank the conversation.
    void this.loadChannelHistory(coworkerId, channelId)
    // Phase 1B capabilities, receipts, and the local read cursor are loaded
    // when a room is opened; a legacy server reports protocol_version 0 and the
    // unsupported controls stay hidden.
    if (channelId.startsWith('room:')) {
      const roomId = channelId.slice('room:'.length)
      void this.loadRoomOperations(coworkerId, roomId)
      void this.loadRoomReadReceipts(coworkerId, roomId)
      void this.markRoomReadSeq(coworkerId, roomId)
      this.clearTyping(coworkerId, roomId)
    }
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
   * Backfill one conversation from the Host's durable cache.
   *
   * A room merges the teammate's persisted page; a direct chat has no remote
   * history route and the Host returns its whole local transcript, so scrolling
   * up reaches the first line this DSH installation still retains. The call is
   * best-effort: an offline teammate or an older Host must never replace the
   * live transcript with an error.
   */
  async loadChannelHistory(coworkerId: string, channelId: string, limit = 300): Promise<void> {
    if (this.disposed) return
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
    mentions?: readonly string[]
    attachments?: readonly UiAttachment[]
    quote?: string
    replyToId?: string | null
    threadRootId?: string | null
    forwardedItems?: readonly ForwardedItemView[]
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
      ...(input.replyToId ? { replyToId: input.replyToId } : {}),
      ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
      ...(input.forwardedItems && input.forwardedItems.length > 0
        ? { forwardedItems: [...input.forwardedItems] }
        : {}),
    }
    this.appendMessage(coworkerId, channelId, local)
    if (input.threadRootId && channelId.startsWith('room:')) {
      this.appendThreadMessage(
        coworkerId,
        channelId.slice('room:'.length),
        input.threadRootId,
        local,
      )
    }
    this.set({ pendingSends: this.state.pendingSends + 1 })
    try {
      if (channelId.startsWith('room:')) {
        const roomId = channelId.slice('room:'.length)
        const mentions =
          input.mentions && input.mentions.length > 0
            ? [...input.mentions]
            : this.mentionsFrom(input.text)
        const result = await this.call<Record<string, unknown>>('rooms.send', {
          coworkerId,
          roomId,
          text: input.text,
          ...(input.attachments && input.attachments.length > 0
            ? { attachments: input.attachments }
            : {}),
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(input.replyToId ? { replyToId: input.replyToId } : {}),
          ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
          ...(input.forwardedItems && input.forwardedItems.length > 0
            ? { forwardedItems: input.forwardedItems }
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
            seq: rawMessage['seq'],
            replyToId: rawMessage['reply_to_id'] ?? input.replyToId ?? null,
            threadRootId: rawMessage['thread_root_id'] ?? input.threadRootId ?? null,
          },
          coworkerId,
          channelId,
        )
        this.replaceMessage(coworkerId, channelId, localId, message)
        if (message && input.threadRootId) {
          this.replaceThreadMessage(coworkerId, roomId, input.threadRootId, localId, message)
        }
        if (room) this.upsertRoom(coworkerId, room)
      } else {
        const result = await this.call<Record<string, unknown>>('messages.send', {
          coworkerId,
          channelId,
          text: input.text,
          ...(input.attachments && input.attachments.length > 0
            ? {
                attachments: input.attachments.filter(
                  (attachment) => typeof attachment.data === 'string' && attachment.data,
                ),
              }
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
      if (input.threadRootId && channelId.startsWith('room:')) {
        this.markThreadMessageFailed(
          coworkerId,
          channelId.slice('room:'.length),
          input.threadRootId,
          localId,
          errorText,
        )
      }
      this.set({
        pendingSends: Math.max(0, this.state.pendingSends - 1),
        error: errorText,
      })
    }
  }

  private mentionsFrom(textValue: string): string[] {
    return extractMentions(textValue)
  }

  private roomOf(coworkerId: string, roomId: string): RoomView | null {
    return this.state.details[coworkerId]?.rooms.find((room) => room.id === roomId) ?? null
  }

  private appendThreadMessage(
    coworkerId: string,
    roomId: string,
    threadRootId: string,
    message: UiMessage,
  ): void {
    const key = threadStateKey(coworkerId, roomId, threadRootId)
    const list = this.state.threadMessages[key] ?? []
    const index = list.findIndex((item) => item.id === message.id)
    const next =
      index >= 0
        ? list.map((item) => (item.id === message.id ? message : item))
        : [...list, message]
    this.set({ threadMessages: { ...this.state.threadMessages, [key]: next } })
  }

  private replaceThreadMessage(
    coworkerId: string,
    roomId: string,
    threadRootId: string,
    localId: string,
    message: UiMessage | null,
    failed = false,
    error?: string,
  ): void {
    const key = threadStateKey(coworkerId, roomId, threadRootId)
    const list = this.state.threadMessages[key] ?? []
    if (failed) {
      this.set({
        threadMessages: {
          ...this.state.threadMessages,
          [key]: list.map((item) =>
            item.id === localId
              ? { ...item, pending: false, failed: true, ...(error ? { error } : {}) }
              : item,
          ),
        },
      })
      return
    }
    if (!message) {
      this.set({
        threadMessages: {
          ...this.state.threadMessages,
          [key]: list.filter((item) => item.id !== localId),
        },
      })
      return
    }
    const next = list.filter((item) => item.id !== localId && item.id !== message.id)
    next.push(message)
    this.set({ threadMessages: { ...this.state.threadMessages, [key]: next } })
  }

  private markThreadMessageFailed(
    coworkerId: string,
    roomId: string,
    threadRootId: string,
    localId: string,
    error: string,
  ): void {
    const key = threadStateKey(coworkerId, roomId, threadRootId)
    const list = this.state.threadMessages[key] ?? []
    this.set({
      threadMessages: {
        ...this.state.threadMessages,
        [key]: list.map((item) =>
          item.id === localId ? { ...item, pending: false, failed: true, error } : item,
        ),
      },
    })
  }

  /** Replace one message in the transcript and any open thread copy. */
  private replaceMessageEverywhere(message: UiMessage): void {
    const key = messageKey(message.coworkerId, message.channelId)
    const list = this.state.messages[key] ?? []
    const index = list.findIndex((item) => item.id === message.id)
    const messages =
      index >= 0
        ? {
            ...this.state.messages,
            [key]: list.map((item) => (item.id === message.id ? message : item)),
          }
        : this.state.messages
    const threadMessages = { ...this.state.threadMessages }
    if (message.channelId.startsWith('room:') && message.threadRootId) {
      const roomId = message.channelId.slice('room:'.length)
      const threadKey = threadStateKey(message.coworkerId, roomId, message.threadRootId)
      const thread = threadMessages[threadKey]
      if (thread) {
        threadMessages[threadKey] = thread.map((item) => (item.id === message.id ? message : item))
      }
    }
    this.set({ messages, threadMessages })
  }

  async loadRoomOperations(coworkerId: string, roomId: string): Promise<RoomOperationsView | null> {
    try {
      const result = await this.call<Record<string, unknown>>('rooms.operations', {
        coworkerId,
        roomId,
      })
      const operations = asRoomOperations(result)
      this.set({
        roomOperations: {
          ...this.state.roomOperations,
          [roomStateKey(coworkerId, roomId)]: operations,
        },
      })
      return operations
    } catch {
      // A legacy teammate reports this route as unavailable; hiding the
      // Phase 1B controls is the correct degraded state.
      const fallback: RoomOperationsView = { protocol_version: 0, operations: [] }
      this.set({
        roomOperations: {
          ...this.state.roomOperations,
          [roomStateKey(coworkerId, roomId)]: fallback,
        },
      })
      return fallback
    }
  }

  async loadRoomReadReceipts(
    coworkerId: string,
    roomId: string,
  ): Promise<RoomReadReceiptsView | null> {
    const room = this.roomOf(coworkerId, roomId)
    if (room && room.read_receipts_enabled !== true) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.readReceipts', {
        coworkerId,
        roomId,
      })
      const receipts = asReadReceipts(result)
      this.set({
        roomReadReceipts: {
          ...this.state.roomReadReceipts,
          [roomStateKey(coworkerId, roomId)]:
            receipts.enabled || room?.read_receipts_enabled === true
              ? { ...receipts, enabled: true }
              : receipts,
        },
      })
      return receipts
    } catch {
      return null
    }
  }

  /** Send the local read cursor to the teammate when receipts are enabled. */
  async markRoomReadSeq(coworkerId: string, roomId: string, upToSeq?: number): Promise<void> {
    const room = this.roomOf(coworkerId, roomId)
    if (!room || room.read_receipts_enabled !== true) return
    const seq =
      upToSeq ??
      (this.state.messages[messageKey(coworkerId, `room:${roomId}`)] ?? []).reduce(
        (max, message) => Math.max(max, message.seq ?? 0),
        0,
      )
    if (seq <= 0) return
    await this.call('rooms.markReadSeq', { coworkerId, roomId, upToSeq: seq }).catch(
      () => undefined,
    )
  }

  /** Throttled typing signal; the caller keeps the 3s cadence. */
  async sendRoomTyping(coworkerId: string, roomId: string, active = true): Promise<void> {
    const room = this.roomOf(coworkerId, roomId)
    if (!room || room.archivedReason) return
    await this.call('rooms.typing', { coworkerId, roomId, active }).catch(() => undefined)
  }

  /** Drop a member from `roomTyping` once their indicator expires. */
  pruneTyping(now = Date.now()): void {
    let changed = false
    const roomTyping: Record<string, RoomTypingView[]> = {}
    for (const [key, list] of Object.entries(this.state.roomTyping)) {
      const alive = list.filter((entry) => entry.expiresAt > now)
      if (alive.length !== list.length) changed = true
      if (alive.length > 0) roomTyping[key] = alive
    }
    if (changed) this.set({ roomTyping })
  }

  clearTyping(coworkerId: string, roomId: string): void {
    const key = roomStateKey(coworkerId, roomId)
    if (!this.state.roomTyping[key]) return
    const roomTyping = { ...this.state.roomTyping }
    delete roomTyping[key]
    this.set({ roomTyping })
  }

  async editRoomMessage(message: UiMessage, content: string): Promise<void> {
    const roomId = message.channelId.startsWith('room:')
      ? message.channelId.slice('room:'.length)
      : ''
    if (!roomId) throw new Error('editing is only available in rooms')
    try {
      const result = await this.call<Record<string, unknown>>('rooms.messages.edit', {
        coworkerId: message.coworkerId,
        roomId,
        messageId: message.id,
        content,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(message.coworkerId, room)
      const updated = asMessage(
        { ...record(result['message']), id: message.id },
        message.coworkerId,
        message.channelId,
      )
      if (updated) this.replaceMessageEverywhere(updated)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async recallRoomMessage(message: UiMessage): Promise<void> {
    const roomId = message.channelId.startsWith('room:')
      ? message.channelId.slice('room:'.length)
      : ''
    if (!roomId) throw new Error('recalling is only available in rooms')
    try {
      const result = await this.call<Record<string, unknown>>('rooms.messages.recall', {
        coworkerId: message.coworkerId,
        roomId,
        messageId: message.id,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(message.coworkerId, room)
      const updated = asMessage(
        { ...record(result['message']), id: message.id, text: '', attachments: [] },
        message.coworkerId,
        message.channelId,
      )
      if (updated) this.replaceMessageEverywhere(updated)
    } catch (error) {
      throw this.failure(error)
    }
  }

  /**
   * Recall one message in whatever conversation it belongs to.
   *
   * A room recalls through the teammate and keeps a server-side tombstone; a
   * direct chat has no server-side transcript, so the Host retracts only its
   * local cache and tells every open tab.
   */
  async recallMessage(message: UiMessage): Promise<void> {
    if (message.channelId.startsWith('room:')) {
      return this.recallRoomMessage(message)
    }
    try {
      const result = await this.call<Record<string, unknown>>('messages.recall', {
        coworkerId: message.coworkerId,
        channelId: message.channelId,
        messageId: message.id,
      })
      const updated = asMessage(
        {
          ...record(result['message']),
          id: message.id,
          text: '',
          attachments: [],
          fromUser: message.fromUser,
        },
        message.coworkerId,
        message.channelId,
      )
      if (updated) this.replaceMessageEverywhere(updated)
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Toggle one emoji reaction with an optimistic transcript update. */
  async reactToMessage(message: UiMessage, emoji: string): Promise<void> {
    const roomId = message.channelId.startsWith('room:')
      ? message.channelId.slice('room:'.length)
      : ''
    if (!roomId) return
    const previous = message.reactions ?? {}
    const actors = new Set(previous[emoji] ?? [])
    const has = actors.has('user')
    if (has) actors.delete('user')
    else actors.add('user')
    const optimistic: Record<string, string[]> = { ...previous }
    if (actors.size > 0) optimistic[emoji] = [...actors]
    else delete optimistic[emoji]
    this.replaceMessageEverywhere({ ...message, reactions: optimistic })
    try {
      const result = await this.call<Record<string, unknown>>('rooms.messages.react', {
        coworkerId: message.coworkerId,
        roomId,
        messageId: message.id,
        emoji,
        mode: has ? 'remove' : 'add',
      })
      const updated = asMessage(
        { ...record(result['message']), id: message.id },
        message.coworkerId,
        message.channelId,
      )
      if (updated) this.replaceMessageEverywhere(updated)
    } catch (error) {
      this.replaceMessageEverywhere(message)
      throw this.failure(error)
    }
  }

  /** Forward one or more messages into another room on the same teammate. */
  async forwardMessages(
    target: { coworkerId: string; roomId: string },
    messages: readonly UiMessage[],
    note?: string,
  ): Promise<void> {
    if (messages.length === 0) return
    const source = messages[0]!
    const sourceRoomId = source.channelId.startsWith('room:')
      ? source.channelId.slice('room:'.length)
      : ''
    if (!sourceRoomId) throw new Error('only room messages can be forwarded')
    try {
      await this.call<Record<string, unknown>>('rooms.messages.forward', {
        coworkerId: target.coworkerId,
        roomId: target.roomId,
        sourceRoomId,
        messageIds: messages.map((message) => message.id),
        ...(note ? { note } : {}),
      })
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Search one conversation: rooms merge the remote index, direct chats are local-only. */
  async searchMessages(
    coworkerId: string,
    channelId: string,
    query: { q?: string; hasAttachments?: boolean; speakerId?: string; limit?: number },
  ): Promise<UiMessage[]> {
    try {
      const result = await this.call<Record<string, unknown>>('messages.search', {
        coworkerId,
        channelId,
        ...query,
      })
      return array(result['messages'])
        .map((item) => asMessage(item, coworkerId, channelId))
        .filter((item): item is UiMessage => item !== null)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async searchRoomMessages(
    coworkerId: string,
    roomId: string,
    query: { q?: string; hasAttachments?: boolean; speakerId?: string; limit?: number },
  ): Promise<UiMessage[]> {
    return this.searchMessages(coworkerId, `room:${roomId}`, query)
  }

  async loadThreadMessages(
    coworkerId: string,
    roomId: string,
    threadRootId: string,
    limit = 100,
  ): Promise<UiMessage[]> {
    try {
      const result = await this.call<Record<string, unknown>>('rooms.messages.thread', {
        coworkerId,
        roomId,
        threadRootId,
        limit,
      })
      const list = array(result['messages'])
        .map((item) => asMessage(item, coworkerId, `room:${roomId}`))
        .filter((item): item is UiMessage => item !== null)
      this.set({
        threadMessages: {
          ...this.state.threadMessages,
          [threadStateKey(coworkerId, roomId, threadRootId)]: list,
        },
      })
      return list
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Send one thread reply, keeping the main transcript's rollup in sync. */
  async sendThreadReply(root: UiMessage, body: string): Promise<void> {
    const roomId = root.channelId.startsWith('room:') ? root.channelId.slice('room:'.length) : ''
    const trimmed = body.trim()
    if (!roomId || !trimmed) return
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const local: UiMessage = {
      id: localId,
      coworkerId: root.coworkerId,
      channelId: root.channelId,
      actor: 'user',
      actorName: '',
      text: trimmed,
      timestamp: new Date().toISOString(),
      fromUser: true,
      pending: true,
      threadRootId: root.threadRootId ?? root.id,
      replyToId: root.id,
    }
    this.appendMessage(root.coworkerId, root.channelId, local)
    this.appendThreadMessage(root.coworkerId, roomId, root.id, local)
    try {
      const result = await this.call<Record<string, unknown>>('rooms.send', {
        coworkerId: root.coworkerId,
        roomId,
        text: trimmed,
        threadRootId: root.id,
        replyToId: root.id,
      })
      const rawMessage = record(result['message'])
      const message = asMessage(
        {
          id: text(rawMessage['message_id']) || `${Date.now()}`,
          actor: 'user',
          actorName: '',
          text: text(rawMessage['content']),
          timestamp: text(rawMessage['created_at']),
          fromUser: true,
          seq: rawMessage['seq'],
          threadRootId: root.id,
          replyToId: root.id,
        },
        root.coworkerId,
        root.channelId,
      )
      this.replaceMessage(root.coworkerId, root.channelId, localId, message)
      this.replaceThreadMessage(root.coworkerId, roomId, root.id, localId, message)
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(root.coworkerId, room)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.replaceMessage(root.coworkerId, root.channelId, localId, null, true, message)
      this.markThreadMessageFailed(root.coworkerId, roomId, root.id, localId, message)
      this.set({ error: message })
    }
  }

  async setRoomAnnouncement(
    roomId: string,
    content: string,
    mentionAll = false,
  ): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.announcement.set', {
        coworkerId,
        roomId,
        content,
        mentionAll,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  async clearRoomAnnouncement(roomId: string): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.announcement.clear', {
        coworkerId,
        roomId,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  async saveBoardItem(
    roomId: string,
    item: {
      id?: string
      title: string
      content?: string
      status?: 'todo' | 'in_progress' | 'done' | null
      assigneeId?: string
      pinnedMessageId?: string
    },
  ): Promise<RoomBoardItemView[]> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return []
    try {
      const result = await this.call<Record<string, unknown>>('rooms.board.upsert', {
        coworkerId,
        roomId,
        item,
      })
      const board = array(result['board'])
        .map((entry) => asRoom({ board: [entry], id: '__board__' })?.board?.[0])
        .filter((entry): entry is RoomBoardItemView => entry !== undefined)
      const room = this.roomOf(coworkerId, roomId)
      if (room) this.upsertRoom(coworkerId, { ...room, board })
      return board
    } catch (error) {
      throw this.failure(error)
    }
  }

  async deleteBoardItem(roomId: string, itemId: string): Promise<RoomBoardItemView[]> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return []
    try {
      const result = await this.call<Record<string, unknown>>('rooms.board.delete', {
        coworkerId,
        roomId,
        itemId,
      })
      const board = array(result['board'])
        .map((entry) => asRoom({ board: [entry], id: '__board__' })?.board?.[0])
        .filter((entry): entry is RoomBoardItemView => entry !== undefined)
      const room = this.roomOf(coworkerId, roomId)
      if (room) this.upsertRoom(coworkerId, { ...room, board })
      return board
    } catch (error) {
      throw this.failure(error)
    }
  }

  async inviteMember(
    roomId: string,
    member: RoomMemberInput,
    historyMode: 'since_joined' | 'recent_20' | 'all' = 'since_joined',
  ): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.invite', {
        coworkerId,
        roomId,
        member,
        historyMode,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  async kickMember(roomId: string, memberId: string): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.kick', {
        coworkerId,
        roomId,
        memberId,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  async setMemberRole(
    roomId: string,
    memberId: string,
    role: 'admin' | 'member',
  ): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.setRole', {
        coworkerId,
        roomId,
        memberId,
        role,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  async transferOwner(roomId: string, targetMemberId: string): Promise<RoomView | null> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.transferOwner', {
        coworkerId,
        roomId,
        targetMemberId,
      })
      const room = asRoom(result['room'])
      if (room) this.upsertRoom(coworkerId, room)
      return room
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Leave a room; its cached transcript becomes a read-only local archive. */
  async leaveRoom(roomId: string): Promise<boolean> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return false
    try {
      await this.call<Record<string, unknown>>('rooms.leave', { coworkerId, roomId })
      const room = this.roomOf(coworkerId, roomId)
      if (room) {
        this.upsertRoom(coworkerId, { ...room, archivedReason: 'left' })
      }
      return true
    } catch (error) {
      this.failure(error)
      return false
    }
  }

  async loadRoomAnalytics(
    coworkerId: string,
    roomId: string,
    days = 14,
  ): Promise<RoomAnalyticsView | null> {
    try {
      const result = await this.call<Record<string, unknown>>('rooms.analytics', {
        coworkerId,
        roomId,
        days,
      })
      const analytics = record(result['analytics'])
      return Object.keys(analytics).length > 0 ? (analytics as RoomAnalyticsView) : null
    } catch (error) {
      throw this.failure(error)
    }
  }

  async loadNodeAnalytics(coworkerId: string, days = 14): Promise<NodeAnalyticsView | null> {
    try {
      const result = await this.call<Record<string, unknown>>('analytics.nodeSummary', {
        coworkerId,
        days,
      })
      const analytics = record(result['analytics'])
      return Object.keys(analytics).length > 0 ? (analytics as NodeAnalyticsView) : null
    } catch {
      return null
    }
  }

  /**
   * Upload one file through the room's chunked attachment store.
   *
   * `null` means the teammate answered `supported: false` (a server that
   * predates the attachment routes), so the caller may fall back to inline
   * base64. A real failure throws: posting an inline copy instead would hide
   * the problem and quietly turn a large file into a message payload.
   */
  async uploadRoomAttachment(file: File): Promise<UiAttachment | null> {
    const coworkerId = this.state.activeCoworkerId
    const channelId = this.state.activeChannelId
    if (!coworkerId || !channelId.startsWith('room:')) return null
    const roomId = channelId.slice('room:'.length)
    const base64 = await readFileBase64(file)
    try {
      const result = await this.call<Record<string, unknown>>('rooms.attachments.upload', {
        coworkerId,
        roomId,
        filename: file.name || 'attachment',
        mediaType: file.type || 'application/octet-stream',
        dataBase64: base64,
        kind: file.type.startsWith('image/')
          ? 'image'
          : file.type.startsWith('video/')
            ? 'video'
            : file.type.startsWith('audio/')
              ? 'audio'
              : 'file',
      })
      if (result['supported'] !== true) return null
      const attachment = record(result['attachment'])
      const attachmentId = text(attachment['attachment_id'])
      if (!attachmentId) {
        throw new Error(text(result['reason'], 'the teammate did not store the file'))
      }
      return {
        filename: text(attachment['filename'], file.name || 'attachment'),
        media_type: text(attachment['media_type'], file.type || 'application/octet-stream'),
        attachment_id: attachmentId,
        size: Number(attachment['size'] ?? file.size) || file.size,
        kind: text(attachment['kind'], file.type.startsWith('image/') ? 'image' : 'file'),
        url: `/coworker/media/${encodeURIComponent(coworkerId)}/${encodeURIComponent(
          roomId,
        )}/${encodeURIComponent(attachmentId)}`,
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Download (and cache) one attachment, returning the Host media URL. */
  async downloadAttachment(
    message: UiMessage,
    attachment: Record<string, unknown>,
  ): Promise<{ url: string; size: number; filename: string; mediaType: string } | null> {
    const roomId = message.channelId.startsWith('room:')
      ? message.channelId.slice('room:'.length)
      : ''
    const attachmentId = text(
      attachment['attachment_id'] ?? attachment['attachmentId'] ?? attachment['id'],
    )
    if (!roomId || !attachmentId) return null
    try {
      const result = await this.call<Record<string, unknown>>('rooms.attachments.download', {
        coworkerId: message.coworkerId,
        roomId,
        attachmentId,
      })
      return {
        url: text(result['url']),
        size: Number(result['size'] ?? 0) || 0,
        filename: text(result['filename'], text(attachment['filename'])),
        mediaType: text(result['mediaType'] ?? result['media_type'], 'application/octet-stream'),
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  async pruneRoomAttachments(
    roomId: string,
    options: { maxBytes?: number; olderThanIso?: string } = {},
  ): Promise<Record<string, unknown>> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return { supported: false }
    try {
      return await this.call<Record<string, unknown>>('rooms.attachments.prune', {
        coworkerId,
        roomId,
        ...options,
      })
    } catch (error) {
      throw this.failure(error)
    }
  }

  async loadStickers(): Promise<StickerView[]> {
    try {
      const result = await this.call<Record<string, unknown>>('stickers.list')
      const stickers = array(result['stickers'])
        .map(asSticker)
        .filter((item): item is StickerView => item !== null)
      this.set({ stickers })
      return stickers
    } catch {
      return this.state.stickers
    }
  }

  async addSticker(file: File): Promise<StickerView | null> {
    try {
      const dataBase64 = await readFileBase64(file)
      const result = await this.call<Record<string, unknown>>('stickers.add', {
        name: file.name.replace(/\.[A-Za-z0-9]+$/, '') || 'sticker',
        filename: file.name || 'sticker',
        mediaType: file.type || 'image/png',
        dataBase64,
      })
      const stickers = array(result['stickers'])
        .map(asSticker)
        .filter((item): item is StickerView => item !== null)
      this.set({ stickers })
      return asSticker(result['sticker'])
    } catch (error) {
      throw this.failure(error)
    }
  }

  async removeSticker(stickerId: string): Promise<void> {
    try {
      const result = await this.call<Record<string, unknown>>('stickers.remove', {
        id: stickerId,
      })
      const stickers = array(result['stickers'])
        .map(asSticker)
        .filter((item): item is StickerView => item !== null)
      this.set({ stickers })
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Send one sticker as a structured attachment (base64 fallback for DMs). */
  async sendSticker(sticker: StickerView): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    const channelId = this.state.activeChannelId
    if (!coworkerId) return
    const url = `/coworker/stickers/${encodeURIComponent(sticker.id)}`
    if (!channelId.startsWith('room:')) {
      const data = await fetchStickerBase64(url)
      if (!data) return
      await this.sendMessage({
        text: '',
        attachments: [
          {
            filename: sticker.filename || sticker.name,
            media_type: sticker.mediaType,
            data,
          },
        ],
      })
      return
    }
    await this.sendMessage({
      text: '',
      attachments: [
        {
          filename: sticker.filename || sticker.name,
          media_type: sticker.mediaType,
          kind: 'sticker',
          sticker_id: sticker.id,
          size: sticker.size,
          url,
        },
      ],
    })
  }

  async pruneCache(options: { maxBytes?: number; olderThanMs?: number } = {}): Promise<void> {
    try {
      const result = await this.call<Record<string, unknown>>('cache.prune', options)
      const stats = record(result['stats'])
      this.set({
        cacheStats: {
          fileCount: Number(stats['fileCount'] ?? 0) || 0,
          totalBytes: Number(stats['totalBytes'] ?? 0) || 0,
        },
      })
      await this.loadBaseline().catch(() => false)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async refreshCacheStats(): Promise<{ fileCount: number; totalBytes: number }> {
    try {
      const result = await this.call<Record<string, unknown>>('cache.stats')
      const stats = record(result['stats'])
      const cacheStats = {
        fileCount: Number(stats['fileCount'] ?? 0) || 0,
        totalBytes: Number(stats['totalBytes'] ?? 0) || 0,
      }
      this.set({ cacheStats })
      return cacheStats
    } catch {
      return this.state.cacheStats
    }
  }

  private upsertRoom(coworkerId: string, incoming: RoomView): void {
    const detail = this.state.details[coworkerId]
    if (!detail) return
    const previous = detail.rooms.find((item) => item.id === incoming.id)
    // A live room update must never silently clear a local left/kicked archive.
    const room: RoomView =
      incoming.archivedReason || !previous?.archivedReason
        ? incoming
        : { ...incoming, archivedReason: previous.archivedReason }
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
    kind?: 'group' | 'channel' | 'space'
    spaceId?: string | null
    channelPostPolicy?: 'all' | 'admins_only'
    allowComments?: boolean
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
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
      ...(input.channelPostPolicy ? { channelPostPolicy: input.channelPostPolicy } : {}),
      ...(input.allowComments !== undefined ? { allowComments: input.allowComments } : {}),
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
  async setUserProfileName(
    name: string,
    prompted = true,
    checklistDismissed?: boolean,
  ): Promise<void> {
    const previous = this.state.userProfile
    const previousConfig = this.state.config
    const nextName = name.trim()
    const nextDismissed =
      checklistDismissed === undefined ? previous.checklistDismissed === true : checklistDismissed
    const optimistic = {
      name: nextName,
      prompted,
      ...(nextDismissed ? { checklistDismissed: true } : {}),
    }
    this.set({
      userProfile: optimistic,
      config: { ...record(this.state.config), userProfile: optimistic },
    })
    try {
      const result = await this.call<Record<string, unknown>>('profile.setUserName', {
        name: nextName,
        prompted,
        ...(checklistDismissed !== undefined ? { checklistDismissed } : {}),
      })
      const userProfile = asUserProfile(result['userProfile'] ?? optimistic)
      this.set({
        userProfile,
        config: { ...record(this.state.config), userProfile },
      })
    } catch (error) {
      this.set({ userProfile: previous, config: previousConfig })
      throw this.failure(error)
    }
  }

  /** Skip or restore the getting-started checklist without touching the user's name. */
  async setChecklistDismissed(dismissed: boolean): Promise<void> {
    await this.setUserProfileName(
      this.state.userProfile.name,
      this.state.userProfile.prompted,
      dismissed,
    )
  }

  /** Re-open the first-run walkthrough and restore the getting-started checklist. */
  async restartGuide(): Promise<void> {
    await this.setUserProfileName(this.state.userProfile.name, false, false)
    this.set({ view: 'chat' })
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
      if (room) {
        this.upsertRoom(coworkerId, room)
        if (room.read_receipts_enabled === true) {
          void this.loadRoomReadReceipts(coworkerId, room.id)
          void this.markRoomReadSeq(coworkerId, room.id)
        }
      }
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
    const roomOperations = { ...this.state.roomOperations }
    delete roomOperations[roomStateKey(coworkerId, roomId)]
    const roomReadReceipts = { ...this.state.roomReadReceipts }
    delete roomReadReceipts[roomStateKey(coworkerId, roomId)]
    const roomTyping = { ...this.state.roomTyping }
    delete roomTyping[roomStateKey(coworkerId, roomId)]
    const threadMessages = { ...this.state.threadMessages }
    for (const key of Object.keys(threadMessages)) {
      if (key.startsWith(`${roomStateKey(coworkerId, roomId)}::`)) delete threadMessages[key]
    }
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
      roomOperations,
      roomReadReceipts,
      roomTyping,
      threadMessages,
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
    if (type === 'coworker.peers.updated') {
      void this.refreshPeersOverview()
      return
    }
    if (type === 'coworker.peer.invite') {
      const coworkerId = text(data['coworkerId'])
      const invite = asPendingInvite(data['invite'])
      if (!coworkerId || !invite) return
      const key = `${coworkerId}::${invite.invite_id}`
      const existing = this.state.pendingInvites.filter(
        (entry) => `${entry.coworkerId}::${entry.invite.invite_id}` !== key,
      )
      const coworkerName =
        this.state.peersByCoworker[coworkerId]?.displayName ||
        this.state.coworkers.find((item) => item.id === coworkerId)?.displayName ||
        coworkerId
      this.set({ pendingInvites: [{ coworkerId, coworkerName, invite }, ...existing] })
      return
    }
    if (type === 'coworker.migration.request') {
      const coworkerId = text(data['coworkerId'])
      const request = asPendingMigrationRequest(data['request'])
      if (!coworkerId || !request) return
      const key = `${coworkerId}::${request.request_id}`
      const existing = this.state.pendingMigrationRequests.filter(
        (entry) => `${entry.coworkerId}::${entry.request.request_id}` !== key,
      )
      if (request.status !== 'pending') {
        this.set({ pendingMigrationRequests: existing })
        return
      }
      const coworkerName =
        this.state.peersByCoworker[coworkerId]?.displayName ||
        this.state.coworkers.find((item) => item.id === coworkerId)?.displayName ||
        coworkerId
      this.set({
        pendingMigrationRequests: [{ coworkerId, coworkerName, request }, ...existing],
      })
      return
    }
    if (type === 'coworker.migration.progress') {
      const progress = asMigrationProgress(data)
      if (progress) this.set({ migrationProgress: progress })
      return
    }
    if (type === 'coworker.room.migrated') {
      const coworkerId = text(data['coworkerId'])
      const rawRoom = record(data['room'])
      const tombstone = asTombstone(data['tombstone']) ?? asTombstone(rawRoom['migrated_to'])
      if (!coworkerId || !tombstone) return
      const room = asRoom({ ...rawRoom, migrated_to: tombstone })
      if (!room) return
      const existing = this.roomOf(coworkerId, room.id)
      this.upsertRoom(
        coworkerId,
        existing
          ? {
              ...existing,
              ...room,
              migrated_to: tombstone,
              name: 'name' in rawRoom ? room.name : existing.name,
              description: 'description' in rawRoom ? room.description : existing.description,
              members: 'members' in rawRoom ? room.members : existing.members,
            }
          : { ...room, migrated_to: tombstone },
      )
      return
    }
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
          ...rawMessage,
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
      // A thread reply updates the parent's compact rollup and any open panel.
      if (message.threadRootId) {
        const key = messageKey(coworkerId, `room:${room.id}`)
        const parent = (this.state.messages[key] ?? []).find(
          (item) => item.id === message.threadRootId,
        )
        if (parent) {
          this.appendMessage(coworkerId, `room:${room.id}`, {
            ...parent,
            threadReplyCount: (parent.threadReplyCount ?? 0) + 1,
            threadLatestAt: message.timestamp,
            threadLatestSpeaker: message.actorName ?? message.actor,
          })
        }
        this.appendThreadMessage(coworkerId, room.id, message.threadRootId, message)
      }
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
    if (
      type === 'coworker.room.updated' ||
      type === 'coworker.room.archived' ||
      type === 'coworker.room.announcement.updated' ||
      type === 'coworker.room.board.updated' ||
      type === 'coworker.room.member.changed'
    ) {
      const coworkerId = text(data['coworkerId'])
      const rawRoom = record(data['room'])
      if (!coworkerId) return
      const archivedReason = text(data['reason'])
      const room = asRoom(
        type === 'coworker.room.archived' &&
          archivedReason !== 'left' &&
          archivedReason !== 'kicked'
          ? rawRoom
          : type === 'coworker.room.archived'
            ? { ...rawRoom, archivedReason }
            : rawRoom,
      )
      if (!room) return
      // Broadcast snapshots normally carry the full record, but a partial
      // event (member change, legacy server) must not erase cached metadata.
      const existing = this.roomOf(coworkerId, room.id)
      const merged: RoomView = existing
        ? {
            ...existing,
            ...room,
            name: 'name' in rawRoom ? room.name : existing.name,
            description: 'description' in rawRoom ? room.description : existing.description,
            members: 'members' in rawRoom ? room.members : existing.members,
            announcement: 'announcement' in rawRoom ? room.announcement : existing.announcement,
            board: 'board' in rawRoom ? room.board : existing.board,
            kind: 'kind' in rawRoom ? room.kind : existing.kind,
            space_id:
              'space_id' in rawRoom || 'spaceId' in rawRoom ? room.space_id : existing.space_id,
            child_room_ids:
              'child_room_ids' in rawRoom || 'childRoomIds' in rawRoom
                ? room.child_room_ids
                : existing.child_room_ids,
            archivedReason:
              type === 'coworker.room.archived'
                ? room.archivedReason
                : 'archived_reason' in rawRoom || 'archivedReason' in rawRoom
                  ? room.archivedReason
                  : existing.archivedReason,
          }
        : room
      if (type === 'coworker.room.announcement.updated') {
        const announcement = record(data['announcement'])
        this.upsertRoom(coworkerId, {
          ...merged,
          announcement:
            Object.keys(announcement).length > 0
              ? (asRoom({ id: merged.id, announcement })?.announcement ?? null)
              : null,
        })
        return
      }
      if (type === 'coworker.room.board.updated') {
        const board = array(data['board'])
          .map((entry) => asRoom({ id: merged.id, board: [entry] })?.board?.[0])
          .filter((entry): entry is NonNullable<RoomView['board']>[number] => entry !== undefined)
        this.upsertRoom(coworkerId, { ...merged, board })
        return
      }
      this.upsertRoom(coworkerId, merged)
      if (type === 'coworker.room.updated') {
        // A member add/remove changes which remote nodes federate this room.
        void this.refreshPeersOverview()
      }
      return
    }
    if (type === 'coworker.message.recalled') {
      const coworkerId = text(data['coworkerId'])
      const channelId = text(data['channelId'] ?? data['channel_id'])
      const messageId = text(data['messageId'] ?? data['message_id'])
      if (!coworkerId || !channelId || !messageId) return
      const existing = (this.state.messages[messageKey(coworkerId, channelId)] ?? []).find(
        (item) => item.id === messageId,
      )
      const updated: UiMessage = {
        ...(existing ?? {
          id: messageId,
          coworkerId,
          channelId,
          actor: 'user',
          text: '',
          timestamp: new Date().toISOString(),
          fromUser: true,
        }),
        text: '',
        attachments: [],
        editedAt: null,
        recalledAt: text(data['recalledAt'] ?? data['recalled_at']) || new Date().toISOString(),
        recalledBy: text(data['recalledBy'] ?? data['recalled_by']) || 'user',
      }
      this.replaceMessageEverywhere(updated)
      return
    }
    if (
      type === 'coworker.room.message.edited' ||
      type === 'coworker.room.message.recalled' ||
      type === 'coworker.room.message.reaction'
    ) {
      const coworkerId = text(data['coworkerId'])
      const room = asRoom(data['room'])
      if (!coworkerId || !room) return
      const rawRoom = record(data['room'])
      const existingRoom = this.roomOf(coworkerId, room.id)
      this.upsertRoom(
        coworkerId,
        existingRoom
          ? {
              ...existingRoom,
              ...room,
              name: 'name' in rawRoom ? room.name : existingRoom.name,
              members: 'members' in rawRoom ? room.members : existingRoom.members,
              announcement:
                'announcement' in rawRoom ? room.announcement : existingRoom.announcement,
              board: 'board' in rawRoom ? room.board : existingRoom.board,
            }
          : room,
      )
      const channelId = `room:${room.id}`
      const existing = (this.state.messages[messageKey(coworkerId, channelId)] ?? []).find(
        (item) =>
          item.id === text(record(data['message'])['id']) ||
          item.id === text(record(data['message'])['message_id']),
      )
      if (type === 'coworker.room.message.recalled') {
        const raw = record(data['message'])
        const id = text(raw['id'] ?? raw['message_id']) || existing?.id || ''
        if (!id) return
        const updated: UiMessage = {
          ...(existing ?? {
            id,
            coworkerId,
            channelId,
            actor: text(raw['actor'], 'main'),
            text: '',
            timestamp: new Date().toISOString(),
            fromUser: false,
          }),
          text: '',
          attachments: [],
          recalledAt: text(raw['recalledAt'] ?? raw['recalled_at']) || new Date().toISOString(),
          recalledBy: text(raw['recalledBy'] ?? raw['recalled_by']) || null,
          editedAt: null,
        }
        this.replaceMessageEverywhere(updated)
        return
      }
      const rawMessage = record(data['message'])
      const updated = asMessage(
        {
          ...rawMessage,
          id: existing?.id ?? text(rawMessage['id']),
        },
        coworkerId,
        channelId,
      )
      if (!updated) return
      // A reaction/edited broadcast may be partial; keep fields it did not
      // carry (a reaction must not clear the edited badge or the body).
      const merged: UiMessage = existing
        ? type === 'coworker.room.message.reaction'
          ? {
              ...existing,
              ...updated,
              text: existing.text,
              attachments: existing.attachments,
              editedAt: existing.editedAt,
              editVersion: existing.editVersion,
              editHistory: existing.editHistory,
              recalledAt: existing.recalledAt,
              recalledBy: existing.recalledBy,
              reactions: updated.reactions ?? existing.reactions,
            }
          : {
              ...existing,
              ...updated,
              attachments:
                updated.attachments && updated.attachments.length > 0
                  ? updated.attachments
                  : existing.attachments,
              reactions: updated.reactions ?? existing.reactions,
            }
        : updated
      this.replaceMessageEverywhere(merged)
      return
    }
    if (type === 'coworker.room.read_receipts') {
      const coworkerId = text(data['coworkerId'])
      const roomId = text(data['roomId'] ?? data['room_id'])
      if (!coworkerId || !roomId) return
      const receipts = asReadReceipts({ enabled: true, cursors: data['cursors'] })
      this.set({
        roomReadReceipts: {
          ...this.state.roomReadReceipts,
          [roomStateKey(coworkerId, roomId)]: receipts,
        },
      })
      return
    }
    if (type === 'coworker.room.typing') {
      const coworkerId = text(data['coworkerId'])
      const roomId = text(data['roomId'] ?? data['room_id'])
      const actorId = text(data['actorId'] ?? data['actor_id'])
      if (!coworkerId || !roomId || !actorId) return
      const key = roomStateKey(coworkerId, roomId)
      const now = Date.now()
      const current = (this.state.roomTyping[key] ?? []).filter(
        (entry) => entry.expiresAt > now && entry.actorId !== actorId,
      )
      if (data['active'] !== false) {
        current.push({
          actorId,
          actorName: text(data['actorName'] ?? data['actor_name'], actorId),
          expiresAt: now + 5_000,
        })
      }
      const roomTyping = { ...this.state.roomTyping }
      if (current.length > 0) roomTyping[key] = current
      else delete roomTyping[key]
      this.set({ roomTyping })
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
