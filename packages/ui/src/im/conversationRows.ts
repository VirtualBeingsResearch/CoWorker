import { composerDocumentToText, type ComposerDocument } from '../patterns/composerDocument.js'
import type { ConversationPreference, ConversationPreferences } from './conversationPreferences.js'
import { hasUnreadDm, type LocalRead } from './localRead.js'
import { canOpenRoomDm, roomDmKey, type RoomDmMessage, type RoomDmScope } from './rooms/roomDm.js'
import { rosterNames } from './rooms/memberProfile.js'
import { keyOf, type HumanImMessage, type RoomView } from './rooms/types.js'
import { dmKey, roomKey, type ConversationRow, type HumanImPeer, type Translate } from './model.js'

function draftText(draft: ComposerDocument | undefined): string {
  return draft ? composerDocumentToText(draft).trim() : ''
}

function isChatHidden(
  preference: ConversationPreference | undefined,
  message: { id: string } | undefined,
) {
  return (
    preference?.hiddenMessageId !== undefined &&
    (!message || message.id === preference.hiddenMessageId)
  )
}

/** A room-private chat only raises an unread reminder while its own reminders are on. */
export function hasUnreadRoomDmReminder(
  localRead: LocalRead,
  preferences: ConversationPreferences | undefined,
  message: RoomDmMessage,
) {
  const key = roomDmKey(message)
  return !preferences?.get(key)?.muted && hasUnreadDm(localRead, key, message)
}

function dmPreview(
  message: HumanImMessage | undefined,
  draft: string | undefined,
  localRead: LocalRead,
  key: string,
  t: Translate,
  peerDisabled = false,
) {
  return {
    preview:
      draft ||
      message?.text ||
      (message?.attachments?.length
        ? t('conversations.attachment')
        : t('conversations.noMessages')),
    time: message && Date.parse(message.timestamp),
    state: draft
      ? t('conversations.draft')
      : peerDisabled
        ? t('peers.status.disabled')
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
    peer.actors.flatMap((actor): ConversationRow[] => {
      const key = dmKey(peer.nodeId, actor)
      const preference = preferences?.get(key)
      const message = latest.get(key)
      if (isChatHidden(preference, message)) return []
      const draft = draftText(drafts.get(key))
      return [
        {
          key,
          kind: 'direct',
          title: preference?.alias || (peer.actors.length > 1 ? actor : peer.name || actor),
          pinned: preference?.pinned ?? false,
          muted: preference?.muted ?? false,
          subtitle: peer.actors.length > 1 ? peer.name || peer.nodeId : actor,
          ...dmPreview(message, draft, localRead, key, t, peer.enabled === false),
          peer,
          actor,
        },
      ]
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
    return Array.from(conversations).flatMap(([key, { scope, message }]): ConversationRow[] => {
      const preference = preferences?.get(key)
      if (isChatHidden(preference, message)) return []
      return [
        {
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
        },
      ]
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

export function resolveConversation(rows: readonly ConversationRow[], selected: string) {
  return selected ? rows.find((row) => row.key === selected) : undefined
}
