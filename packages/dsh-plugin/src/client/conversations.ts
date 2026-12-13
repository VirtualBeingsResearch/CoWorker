import {
  composerDocumentToText,
  deserializeComposerDocument,
  isComposerDocumentEmpty,
  serializeComposerDocument,
  type ComposerDocument,
} from '@coworker/ui/patterns/composerDocument'
import type { HumanImMessage, HumanImPeer } from './api.js'
import type { ConversationPreferences } from './conversationPreferences.js'
import { followRoom, migrationRoutes } from './inboxProjection.js'
import { hasUnreadDm, type LocalRead } from './localRead.js'
import { canOpenRoomDm, roomDmKey, type RoomDmMessage, type RoomDmScope } from './roomDm.js'
import { rosterNames } from './rooms/memberProfile.js'
import { keyOf, type InboxRow, type RoomKind, type RoomView } from './rooms/types.js'

type Translate = (key: string, args?: Record<string, string | number>) => string

export type ConversationKind = 'direct' | 'room-dm' | RoomKind
export type ConversationRow = {
  key: string
  kind: ConversationKind
  title: string
  subtitle: string
  preview: string
  time?: number
  state?: string
  unread?: boolean
  roomNotice?: boolean
  pinned: boolean
  muted: boolean
} & (
  | { kind: 'direct'; peer: HumanImPeer; actor: string }
  | { kind: 'room-dm'; room: RoomView; scope: RoomDmScope }
  | { kind: RoomKind; room: RoomView }
)

export function isRoomConversation(
  row: ConversationRow,
): row is Extract<ConversationRow, { kind: RoomKind }> {
  return row.kind !== 'direct' && row.kind !== 'room-dm'
}

export const dmKey = (nodeId: string, actor: string) => JSON.stringify(['dm', nodeId, actor])
export const roomKey = (key: string) => JSON.stringify(['room', key])
export const threadKey = (key: string, threadId: string) =>
  JSON.stringify(['thread', key, threadId])
export type RoomDrafts = {
  drafts: ReadonlyMap<string, ComposerDocument>
  setDraft: (key: string, value: ComposerDocument) => void
}

const PLUGIN_DRAFTS_KEY = 'coworker-dsh-im-drafts'
const MAX_PLUGIN_DRAFTS = 80

/** Reading `localStorage` throws in an opaque origin (a document with no
    readable storage), so drafts fall back to this session's memory there. */
function draftStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function loadPluginDrafts(
  storage: Pick<Storage, 'getItem'> | undefined = draftStorage(),
): Map<string, ComposerDocument> {
  const result = new Map<string, ComposerDocument>()
  if (!storage) return result
  try {
    const raw = storage.getItem(PLUGIN_DRAFTS_KEY)
    if (!raw) return result
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') continue
      const doc = deserializeComposerDocument(value)
      if (!isComposerDocumentEmpty(doc)) result.set(key, doc)
    }
  } catch {
    return result
  }
  return result
}

export function savePluginDrafts(
  drafts: ReadonlyMap<string, ComposerDocument>,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = draftStorage(),
): void {
  if (!storage) return
  const entries = [...drafts.entries()]
    .filter(([, doc]) => !isComposerDocumentEmpty(doc))
    .slice(-MAX_PLUGIN_DRAFTS)
  try {
    if (entries.length === 0) {
      storage.removeItem(PLUGIN_DRAFTS_KEY)
      return
    }
    const payload: Record<string, string> = {}
    for (const [key, doc] of entries) {
      payload[key] = serializeComposerDocument(doc)
    }
    storage.setItem(PLUGIN_DRAFTS_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota errors.
  }
}

function draftText(draft: ComposerDocument | undefined): string {
  return draft ? composerDocumentToText(draft).trim() : ''
}

function dmPreview(
  message: HumanImMessage | undefined,
  draft: string | undefined,
  localRead: LocalRead,
  key: string,
  t: Translate,
) {
  return {
    preview: draft || message?.text || t('conversations.noMessages'),
    time: message && Date.parse(message.timestamp),
    state: draft
      ? t('conversations.draft')
      : message?.status === 'queued' || message?.status === 'failed'
        ? t(`status.${message.status}`)
        : undefined,
    unread: hasUnreadDm(localRead, key, message),
  }
}

export function conversationRows({
  peers,
  rooms,
  previews,
  aliases,
  preferences,
  drafts,
  localRead = new Map(),
  unreadPrivateRooms = new Set(),
  roomDmMessages,
  openedRoomDms = [],
  roomNoticeIds = new Map(),
  nodeId,
  t,
  locale,
}: {
  peers: readonly HumanImPeer[]
  rooms: readonly RoomView[]
  previews: readonly HumanImMessage[]
  aliases: Record<string, string>
  preferences?: ConversationPreferences
  drafts: ReadonlyMap<string, ComposerDocument>
  localRead?: LocalRead
  unreadPrivateRooms?: ReadonlySet<string>
  roomDmMessages?: ReadonlyMap<string, readonly RoomDmMessage[]>
  openedRoomDms?: readonly RoomDmScope[]
  roomNoticeIds?: ReadonlyMap<string, readonly string[]>
  nodeId: string
  t: Translate
  locale: string
}): ConversationRow[] {
  const latest = new Map(
    previews.map((message) => [dmKey(message.peerNodeId, message.actorId), message]),
  )
  const direct = peers.flatMap((peer) =>
    peer.actors.map((actor): ConversationRow => {
      const key = dmKey(peer.nodeId, actor)
      const preference = preferences?.get(key)
      const message = latest.get(key)
      const draft = draftText(drafts.get(key))
      return {
        key,
        kind: 'direct',
        title: preference?.alias || (peer.actors.length > 1 ? actor : peer.name || actor),
        pinned: preference?.pinned ?? false,
        muted: preference?.muted ?? false,
        subtitle: peer.actors.length > 1 ? peer.name || peer.nodeId : actor,
        ...dmPreview(message, draft, localRead, key, t),
        peer,
        actor,
      }
    }),
  )
  const groups = rooms.map((room): ConversationRow => {
    const key = roomKey(keyOf(room))
    const preference = preferences?.get(key)
    const message = room.messages.at(-1)
    const draft = draftText(drafts.get(key))
    const seen = new Set(localRead.get(key)?.seen)
    const unread =
      unreadPrivateRooms.has(keyOf(room)) ||
      room.messages.some(
        (row) =>
          !row.recalled_at &&
          !seen.has(row.message_id) &&
          (row.speaker_node_id !== nodeId || row.speaker_actor !== room.actor),
      )
    return {
      key,
      kind: room.kind,
      title: aliases[keyOf(room)] || room.name,
      pinned: preference?.pinned ?? false,
      muted: preference?.muted ?? false,
      subtitle: room.name,
      preview:
        draft ||
        (message?.recalled_at ? t('rooms.chat.recalled') : message?.content) ||
        (message?.attachments.length
          ? t('conversations.attachment')
          : room.description || t('conversations.noMessages')),
      time: message ? Date.parse(message.created_at) : undefined,
      state: draft
        ? t('conversations.draft')
        : !room.reachable
          ? t('conversations.offline')
          : undefined,
      unread,
      roomNotice: roomNoticeIds.has(keyOf(room)),
      room,
    }
  })
  const scopesByRoom = new Map<string, RoomDmScope[]>()
  for (const scope of openedRoomDms) {
    const roomKey = `${scope.hostNodeId}/${scope.roomId}`
    const scopes = scopesByRoom.get(roomKey) ?? []
    scopes.push(scope)
    scopesByRoom.set(roomKey, scopes)
  }
  const scoped = rooms.flatMap((room): ConversationRow[] => {
    const roomId = keyOf(room)
    const ownId = `${room.actor}@${nodeId}`
    const conversations = new Map<string, { scope: RoomDmScope; message?: RoomDmMessage }>()
    for (const scope of scopesByRoom.get(roomId) ?? []) {
      if (canOpenRoomDm(room, scope, ownId)) conversations.set(roomDmKey(scope), { scope })
    }
    for (const message of roomDmMessages?.get(roomId) ?? []) {
      if (!canOpenRoomDm(room, message, ownId)) continue
      const { hostNodeId, roomId, peerNodeId, actorId } = message
      const scope = { hostNodeId, roomId, peerNodeId, actorId }
      const key = roomDmKey(scope)
      const previous = conversations.get(key)?.message
      if (!previous || Date.parse(message.timestamp) > Date.parse(previous.timestamp)) {
        conversations.set(key, { scope, message })
      }
    }
    if (!conversations.size) return []
    const names = rosterNames(room)
    return Array.from(conversations, ([key, { scope, message }]) => {
      const preference = preferences?.get(key)
      return {
        key,
        kind: 'room-dm',
        title:
          preference?.alias || names.get(`${scope.actorId}@${scope.peerNodeId}`) || scope.actorId,
        subtitle: aliases[roomId] || room.name,
        pinned: preference?.pinned ?? false,
        muted: preference?.muted ?? false,
        ...dmPreview(message, draftText(drafts.get(key)), localRead, key, t),
        room,
        scope,
      }
    })
  })
  let collator: Intl.Collator
  try {
    collator = new Intl.Collator(locale)
  } catch {
    collator = new Intl.Collator()
  }
  return [...direct, ...groups, ...scoped].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (b.time || 0) - (a.time || 0) ||
      collator.compare(a.title, b.title),
  )
}

/** Follow persisted migration notices only when the selected room disappears. */
export function resolveConversation(
  rows: readonly ConversationRow[],
  selected: string,
  inbox: readonly InboxRow[],
) {
  const byKey = new Map(rows.map((row) => [row.key, row]))
  const current = byKey.get(selected)
  if (current || !selected) return current
  const rooms = new Map(
    rows.flatMap((row) => (isRoomConversation(row) ? [[keyOf(row.room), row] as const] : [])),
  )
  const routes = migrationRoutes(inbox)
  const source = [...routes.keys()].find((key) => roomKey(key) === selected)
  return followRoom(rooms, routes, source)
}

export function conversationSections(
  rows: readonly ConversationRow[],
  matches: (row: ConversationRow) => boolean,
) {
  const spaces = rows.filter(isRoomConversation).filter((row) => row.kind === 'space')
  const roomById = new Map(
    rows.flatMap((row) =>
      isRoomConversation(row) && row.kind !== 'space' ? [[keyOf(row.room), row] as const] : [],
    ),
  )
  const parentByChild = new Map<string, string>()
  // Prefer the room's own Space over an external link. For shared links, use a
  // stable key so an incoming message never moves a room between Spaces.
  for (const space of [...spaces].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    for (const link of space.room.visible_rooms ?? []) {
      const child = roomById.get(keyOf(link))
      if (!child) continue
      const parent = child.room.parent_space
      if (
        !parentByChild.has(child.key) ||
        (parent &&
          parent.host_node_id === space.room.host_node_id &&
          parent.room_id === space.room.room_id)
      ) {
        parentByChild.set(child.key, space.key)
      }
    }
  }
  return {
    direct: rows.filter((row) => !isRoomConversation(row) && matches(row)),
    rooms: rows.filter(
      (row) =>
        isRoomConversation(row) &&
        row.kind !== 'space' &&
        !parentByChild.has(row.key) &&
        matches(row),
    ),
    spaces: spaces.flatMap((space) => {
      const children = (space.room.visible_rooms ?? [])
        .map((link) => roomById.get(keyOf(link)))
        .filter(
          (row): row is NonNullable<typeof row> =>
            !!row && parentByChild.get(row.key) === space.key,
        )
        .sort((a, b) => Number(b.pinned) - Number(a.pinned))
      const ownMatch = matches(space)
      const visibleChildren = ownMatch ? children : children.filter(matches)
      return ownMatch || visibleChildren.length > 0
        ? [{ row: space, children: visibleChildren }]
        : []
    }),
  }
}

export function matchesConversation(row: ConversationRow, query: string, kindLabel: string) {
  const directNames =
    row.kind === 'direct'
      ? [row.peer.name, row.actor]
      : row.kind === 'room-dm'
        ? [row.scope.actorId, row.room.name]
        : []
  const haystack = [row.title, row.subtitle, kindLabel, row.preview, ...directNames]
    .map((text) => text.normalize('NFKC').toLowerCase())
    .join('\n')
  return query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => haystack.includes(word))
}
