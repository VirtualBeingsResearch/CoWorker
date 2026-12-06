import type { HumanRoomView } from './imViews.js'
import type { SystemInboxItem } from './types.js'

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
/** Normalize public tickets and durable system events. Resolve/expiry wins over stale flags. */
export function projectInbox(raw: unknown, now = Date.now()): SystemInboxItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((value) => {
    const item = object(value),
      ticket = object(item['ticket']),
      host = object(ticket['host'])
    const id = String(item['id'] ?? item['item_id'] ?? ticket['invite_id'] ?? '')
    if (!id) return []
    const kind = String(item['kind'] ?? (ticket['invite_id'] ? 'invite' : ''))
    const status = String(item['status'] ?? 'pending')
    const expiry = String(ticket['expires_at'] ?? item['expires_at'] ?? '')
    const expired = !!expiry && Date.parse(expiry) <= now
    const terminalInvite =
      kind === 'invite' && ['joined', 'declined', 'revoked', 'rejected', 'expired'].includes(status)
    const resolved =
      item['resolved'] === true ||
      item['autoJoined'] === true ||
      item['auto_joined'] === true ||
      (kind === 'invite' && expired) ||
      terminalInvite ||
      status === 'resolved'
    const actionable =
      !resolved && ((kind === 'invite' && status === 'pending') || item['actionable'] === true)
    const important =
      !resolved &&
      (item['important'] === true || ['eviction', 'owner_lost', 'async_failure'].includes(kind))
    return [
      {
        ...item,
        id,
        kind,
        resolved,
        actionable,
        important,
        status,
        body: String(item['body'] ?? item['inviter_note'] ?? ''),
        room_id: String(item['room_id'] ?? ticket['room_id'] ?? ''),
        host_node_id: String(item['host_node_id'] ?? host['node_id'] ?? ''),
        title: String(item['title'] ?? ticket['room_name'] ?? ''),
        expires_at: expiry,
      },
    ]
  })
}
export function roomUnread(room: HumanRoomView, nodeId: string | undefined): number {
  const me = room.members.find((m) => m.actor === room.actor && m.node_id === nodeId)
  const floor = Math.max(me?.last_read_seq ?? 0, (room.history_visible_from_seq ?? 1) - 1)
  return Math.max(0, room.latest_seq - floor)
}
export function roomLabel(room: HumanRoomView): string {
  return room.local_prefs?.local_alias?.trim() || room.name
}
