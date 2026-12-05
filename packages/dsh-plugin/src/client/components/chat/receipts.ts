import type { RoomReadReceiptsView, RoomView, UiMessage } from '../../types.js'

export interface MessageReaders {
  readonly read: string[]
  readonly unread: string[]
  readonly all: boolean
}

/**
 * Who has read one of the human's messages.
 *
 * Receipts are only meaningful when the room enables them, the message was
 * authored by the user, and it carries a sequence number. The human seat is
 * excluded from the rollup; a message is "all read" when every other active
 * member's cursor reached its sequence.
 */
export function readersOfMessage(input: {
  readonly room: RoomView | null
  readonly receipts: RoomReadReceiptsView | null
  readonly message: UiMessage
  readonly displayName: (member: Record<string, unknown>) => string
}): MessageReaders | null {
  const { room, receipts, message } = input
  if (!room?.read_receipts_enabled || !message.fromUser || !message.seq) return null
  if (!receipts || !receipts.enabled) return null
  const activeMembers = room.members.filter((member) => {
    if (member['kind'] === 'user') return false
    const status = member['status']
    return status === undefined || status === 'active'
  })
  if (activeMembers.length === 0) return null
  const read: string[] = []
  const unread: string[] = []
  for (const member of activeMembers) {
    const id = (typeof member['id'] === 'string' && member['id']) || ''
    if (!id) continue
    const cursor = receipts.cursors.find((entry) => entry.member_id === id || entry.owner_id === id)
    const name = input.displayName(member)
    if (cursor && cursor.last_read_seq >= message.seq) read.push(name)
    else unread.push(name)
  }
  if (read.length === 0 && unread.length === 0) return null
  return { read, unread, all: unread.length === 0 }
}
