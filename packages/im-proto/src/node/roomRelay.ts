import { IM_NODE_ID_PATTERN, isMigrationRejection, type PeerEventType } from '../wire/index.js'

export interface RoomRelayScope {
  roomId: string
  hostNodeIds: string[]
  /** Host-signed, history-free policy projection used to re-enable routing. */
  enablesRelay?: boolean
  /** A host-signed snapshot already marks the room direct-only. */
  directOnly?: boolean
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Extract the room reference from the application's signed envelope payload. */
export function roomRelayScope(
  type: PeerEventType,
  payload: unknown,
  origin: string,
  targets: readonly string[],
): RoomRelayScope | undefined {
  const fields = object(payload)
  if (!fields) return undefined
  if (type === 'peer.room.sync_request' && fields.discover_migration === true) {
    const predecessor = object(fields.migration_from)
    const roomId = predecessor?.room_id
    const host = predecessor?.host_node_id
    if (
      typeof roomId === 'string' &&
      roomId &&
      typeof host === 'string' &&
      IM_NODE_ID_PATTERN.test(host)
    ) {
      return { roomId, hostNodeIds: [host] }
    }
  }
  const ticket = type === 'peer.room.invite_delivery' ? object(fields.ticket) : undefined
  const notice = type === 'peer.room.migrated' ? object(fields.notice) : undefined
  const result = type === 'peer.room.action_ack' ? object(fields.result) : undefined
  // Import ACKs correlate on the destination ID while the refusal concerns the source room.
  if (
    result &&
    fields.ok === false &&
    typeof result.old_room_id === 'string' &&
    result.old_room_id &&
    isMigrationRejection(result.migration_rejection) &&
    fields.room_id === result.migration_rejection.new_room_id &&
    origin === result.migration_rejection.new_host_node_id
  )
    return { roomId: result.old_room_id, hostNodeIds: [...new Set([origin, ...targets])] }
  const snapshot =
    type === 'peer.room.event'
      ? object(fields.view)
      : type === 'peer.room.invite_confirmed' || type === 'peer.room.sync_response'
        ? object(fields.room_snapshot)
        : object(result?.room_snapshot)
  const roomId =
    fields.room_id ??
    fields.space_id ??
    fields.old_room_id ??
    ticket?.room_id ??
    notice?.old_room_id
  if (typeof roomId !== 'string' || !roomId) return undefined
  const host =
    fields.host_node_id ??
    object(ticket?.host)?.node_id ??
    notice?.old_host_node_id ??
    snapshot?.host_node_id
  const verifiedHostSnapshot = snapshot?.host_node_id === origin && snapshot.room_id === roomId
  return {
    roomId,
    hostNodeIds:
      typeof host === 'string' && IM_NODE_ID_PATTERN.test(host)
        ? [host]
        : [...new Set([origin, ...targets])],
    ...(verifiedHostSnapshot && snapshot.allow_multi_hop === false ? { directOnly: true } : {}),
    ...(verifiedHostSnapshot &&
    type === 'peer.room.event' &&
    snapshot.allow_multi_hop === true &&
    Array.isArray(snapshot.messages) &&
    snapshot.messages.length === 0
      ? { enablesRelay: true }
      : {}),
  }
}

export function roomRelayScopeFromFrame(frame: {
  room_id?: string
  origin_node_id: string
  target_node_ids: string[]
}): RoomRelayScope | undefined {
  return frame.room_id
    ? {
        roomId: frame.room_id,
        hostNodeIds: [frame.origin_node_id, ...frame.target_node_ids],
      }
    : undefined
}

export function roomAllowsMultiHop(
  scope: RoomRelayScope | undefined,
  lookup: (roomId: string, hostNodeId: string) => boolean | undefined,
  accepting = false,
): boolean {
  if (!scope) return true
  if (scope.directOnly) return false
  if (accepting && scope.enablesRelay) return true
  return scope.hostNodeIds.every((host) => lookup(scope.roomId, host) !== false)
}
