import type { HumanImMessage, HumanImPeer } from './api.js'
import { hasUnreadDm, type LocalRead } from './localRead.js'
import { keyOf, type InboxRow, type RoomKind, type RoomView } from './rooms/types.js'

type Translate = (key: string, args?: Record<string, string | number>) => string

export type ConversationKind = 'direct' | RoomKind
export type ConversationRow = {
  key: string
  kind: ConversationKind
  title: string
  subtitle: string
  preview: string
  time?: number
  state?: string
  unread?: boolean
} & ({ kind: 'direct'; peer: HumanImPeer; actor: string } | { kind: RoomKind; room: RoomView })

export const dmKey = (nodeId: string, actor: string) => JSON.stringify(['dm', nodeId, actor])
export const roomKey = (key: string) => JSON.stringify(['room', key])
export const threadKey = (key: string, threadId: string) =>
  JSON.stringify(['thread', key, threadId])
export type RoomDrafts = {
  drafts: ReadonlyMap<string, string>
  setDraft: (key: string, value: string) => void
}

export function conversationRows({
  peers,
  rooms,
  previews,
  aliases,
  drafts,
  localRead = new Map(),
  nodeId,
  t,
  locale,
}: {
  peers: readonly HumanImPeer[]
  rooms: readonly RoomView[]
  previews: readonly HumanImMessage[]
  aliases: Record<string, string>
  drafts: ReadonlyMap<string, string>
  localRead?: LocalRead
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
      const message = latest.get(key)
      const draft = drafts.get(key)
      return {
        key,
        kind: 'direct',
        title: peer.actors.length > 1 ? actor : peer.name || actor,
        subtitle: peer.actors.length > 1 ? peer.name || peer.nodeId : actor,
        preview: draft || message?.text || t('conversations.noMessages'),
        time: message && Date.parse(message.timestamp),
        state: draft
          ? t('conversations.draft')
          : message?.status === 'queued' || message?.status === 'failed'
            ? t(`status.${message.status}`)
            : undefined,
        unread: hasUnreadDm(localRead, key, message),
        peer,
        actor,
      }
    }),
  )
  const groups = rooms.map((room): ConversationRow => {
    const key = roomKey(keyOf(room))
    const message = room.messages.at(-1)
    const draft = drafts.get(key)
    const seen = new Set(localRead.get(key)?.seen)
    const unread = room.messages.some(
      (row) =>
        !row.recalled_at &&
        !seen.has(row.message_id) &&
        (row.speaker_node_id !== nodeId || row.speaker_actor !== room.actor),
    )
    return {
      key,
      kind: room.kind,
      title: aliases[keyOf(room)] || room.name,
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
      room,
    }
  })
  let collator: Intl.Collator
  try {
    collator = new Intl.Collator(locale)
  } catch {
    collator = new Intl.Collator()
  }
  return [...direct, ...groups].sort(
    (a, b) => (b.time || 0) - (a.time || 0) || collator.compare(a.title, b.title),
  )
}

/** Follow persisted migration notices only when the selected room disappears. */
export function resolveConversation(
  rows: readonly ConversationRow[],
  selected: string,
  inbox: readonly InboxRow[],
) {
  const byKey = new Map(rows.map((row) => [row.key, row]))
  if (!selected || byKey.has(selected)) return byKey.get(selected)
  const transitions = new Map<string, string>()
  for (const event of inbox) {
    if (event.type !== 'room.migrated') continue
    const notice = event.details?.notice as
      | {
          old_host_node_id?: unknown
          old_room_id?: unknown
          new_host?: { node_id?: unknown }
          new_room_id?: unknown
        }
      | undefined
    if (
      typeof notice?.old_host_node_id !== 'string' ||
      typeof notice.old_room_id !== 'string' ||
      typeof notice.new_host?.node_id !== 'string' ||
      typeof notice.new_room_id !== 'string' ||
      event.room_id !== notice.old_room_id
    )
      continue
    const from = roomKey(`${notice.old_host_node_id}/${notice.old_room_id}`)
    const to = roomKey(`${notice.new_host.node_id}/${notice.new_room_id}`)
    if (!transitions.has(from)) transitions.set(from, to)
  }
  const seen = new Set<string>()
  let current: string | undefined = selected
  while (current && !seen.has(current)) {
    const row = byKey.get(current)
    if (row) return row
    seen.add(current)
    current = transitions.get(current)
  }
  return undefined
}

export function matchesConversation(row: ConversationRow, query: string, kindLabel: string) {
  const haystack = [row.title, row.subtitle, kindLabel, row.preview]
    .map((text) => text.normalize('NFKC').toLowerCase())
    .join('\n')
  return query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => haystack.includes(word))
}
