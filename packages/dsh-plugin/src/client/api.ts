import type {
  HumanImIdentity,
  HumanImMessage,
  HumanImPeer,
  HumanPairInvite,
  HumanPairInviteCreated,
  HumanPairRequest,
  PeerProbeResult,
} from '../host/im/runtime.js'
import { IM_CHANNEL, IM_ENDPOINT } from '../wire.js'
import {
  sameRoomDmScope,
  type RoomDmMessage,
  type RoomDmPreviews,
  type RoomDmScope,
} from '@coworker/ui/im'

export type {
  HumanImIdentity,
  HumanImMessage,
  HumanImPeer,
  HumanPairInvite,
  HumanPairInviteCreated,
  HumanPairRequest,
  PeerProbeResult,
}

export type WireResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } }

export interface ConnectionRpc {
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<WireResult>
}

export const errorCodes = [
  'invalid_pairing',
  'invalid_message',
  'unknown_peer',
  'unknown_actor',
  'outbox_full',
  'forbidden',
  'dm_not_allowed',
  'operation_pending',
  'upstream_unreachable',
  'unavailable',
  'peer_mismatch',
  'peer_disabled',
  'invalid_endpoint',
  'invalid_display_name',
  'invalid_request',
  'invite_limit_reached',
  'invite_expired',
  'invite_rejected',
  'pair_request_not_found',
  'pair_request_expired',
  'pair_queue_full',
  'invalid_note',
  'port_unavailable',
  'managed_by_env',
] as const

export type ErrorCode = (typeof errorCodes)[number]

class ImRpcError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function errorCode(error: unknown): ErrorCode {
  const code = error instanceof ImRpcError ? error.code : ''
  return errorCodes.find((known) => known === code) ?? 'unavailable'
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function identity(value: unknown): value is HumanImIdentity {
  return (
    record(value) &&
    typeof value.nodeId === 'string' &&
    typeof value.actorId === 'string' &&
    typeof value.endpoint === 'string' &&
    typeof value.pairingCode === 'string' &&
    optional(value.listenPort, (port) => Number.isInteger(port)) &&
    optional(value.publicEndpoint, (ep) => ep === null || typeof ep === 'string') &&
    optional(
      value.inboundMode,
      (mode) => mode === 'auto' || mode === 'direct_https' || mode === 'outbound_only',
    ) &&
    optional(
      value.scope,
      (scope) => scope === 'loopback_only' || scope === 'direct_https' || scope === 'outbound_only',
    ) &&
    optional(value.managedByEnv, (managed) => record(managed)) &&
    (value.capabilities === undefined || capabilities(value.capabilities))
  )
}

function capabilities(value: unknown): boolean {
  return (
    record(value) &&
    (value.host === undefined || typeof value.host === 'boolean') &&
    (value.roomDm === undefined || typeof value.roomDm === 'boolean') &&
    (value.relay === undefined || typeof value.relay === 'boolean')
  )
}

function optional(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === undefined || check(value)
}

const deliveryErrors = ['unreachable', 'unauthorized', 'relay_error', 'rejected']
const healthStatuses = ['disabled', 'online', 'degraded', 'unknown']

function peerTransport(value: unknown): boolean {
  return (
    record(value) &&
    (value.mode === 'direct' || value.mode === 'relay' || value.mode === 'multi_hop') &&
    optional(value.relayUrl, (url) => url === null || typeof url === 'string') &&
    optional(value.relayInvalid, (flag) => typeof flag === 'boolean') &&
    optional(value.reverseConnected, (flag) => typeof flag === 'boolean') &&
    optional(value.nextHopNodeId, (id) => typeof id === 'string') &&
    optional(value.relatedRouteCount, (count) => Number.isInteger(count))
  )
}

function peerHealth(value: unknown): boolean {
  return (
    record(value) &&
    healthStatuses.includes(String(value.status)) &&
    optional(value.lastVerifiedAt, (stamp) => typeof stamp === 'string') &&
    optional(value.lastError, (code) => deliveryErrors.includes(String(code))) &&
    optional(value.lastErrorAt, (stamp) => typeof stamp === 'string')
  )
}

function peerOutbox(value: unknown): boolean {
  return (
    record(value) &&
    ['dmQueued', 'dmFailed', 'roomPending', 'relayQueued'].every((field) =>
      Number.isInteger(value[field]),
    )
  )
}

function peerRooms(value: unknown): boolean {
  return (
    record(value) &&
    ['hostedMemberRooms', 'hostedOwnerRooms', 'remoteHostedRooms', 'remoteOwnedRooms'].every(
      (field) => Number.isInteger(value[field]),
    )
  )
}

function peer(value: unknown): value is HumanImPeer {
  return (
    record(value) &&
    typeof value.nodeId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.endpoint === 'string' &&
    Array.isArray(value.actors) &&
    value.actors.every((actor) => typeof actor === 'string') &&
    optional(value.originalName, (name) => typeof name === 'string') &&
    optional(value.customName, (name) => typeof name === 'string') &&
    optional(value.enabled, (enabled) => typeof enabled === 'boolean') &&
    optional(value.canHost, (canHost) => typeof canHost === 'boolean') &&
    optional(value.roomDm, (roomDm) => typeof roomDm === 'boolean') &&
    optional(value.publicKey, (key) => typeof key === 'string') &&
    optional(value.encKeyEpoch, (epoch) => Number.isInteger(epoch)) &&
    optional(value.pairingState, (state) => state === 'paired' || state === 'pending_outbound') &&
    optional(value.pendingExpiresAt, (stamp) => typeof stamp === 'string') &&
    optional(
      value.pairStatus,
      (status) =>
        status === 'static' ||
        status === 'paired' ||
        status === 'pending' ||
        status === 'unreachable',
    ) &&
    optional(value.pairedAt, (stamp) => typeof stamp === 'string') &&
    optional(value.updatedAt, (stamp) => typeof stamp === 'string') &&
    optional(value.capabilities, (entry) => record(entry)) &&
    optional(value.transport, peerTransport) &&
    optional(value.health, peerHealth) &&
    optional(value.outbox, peerOutbox) &&
    optional(value.rooms, peerRooms)
  )
}

function attachmentRef(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.attachmentId === 'string' &&
    typeof value.filename === 'string' &&
    typeof value.size === 'number' &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    typeof value.mime === 'string'
  )
}

function message(value: unknown): value is HumanImMessage {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    typeof value.peerNodeId === 'string' &&
    typeof value.actorId === 'string' &&
    (value.direction === 'inbound' || value.direction === 'outbound') &&
    typeof value.text === 'string' &&
    typeof value.timestamp === 'string' &&
    Number.isFinite(Date.parse(value.timestamp)) &&
    (value.status === 'received' ||
      value.status === 'queued' ||
      value.status === 'sent' ||
      value.status === 'failed') &&
    optional(value.attachments, (items) => Array.isArray(items) && items.every(attachmentRef))
  )
}

function roomDmMessage(value: unknown): value is RoomDmMessage {
  return (
    record(value) &&
    typeof value.roomId === 'string' &&
    value.roomId.length > 0 &&
    typeof value.hostNodeId === 'string' &&
    value.hostNodeId.length > 0 &&
    message(value)
  )
}

export function createImApi(rpc: ConnectionRpc) {
  async function call<T>(
    method: string,
    payload: unknown,
    validate: (value: unknown) => value is T,
    signal: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const result = await rpc.call(IM_CHANNEL, IM_ENDPOINT, { method, payload }, deadline)
    if (!result.ok) throw new ImRpcError(result.error.code)
    if (!validate(result.value)) throw new ImRpcError('unavailable')
    return result.value
  }

  type Recipient = { peerNodeId: string; actorId: string }
  return {
    async invoke<T>(method: string, payload: unknown, signal: AbortSignal): Promise<T> {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
      const result = await rpc.call(IM_CHANNEL, IM_ENDPOINT, { method, payload }, deadline)
      if (!result.ok) throw new ImRpcError(result.error.code)
      return result.value as T
    },
    async snapshot(signal: AbortSignal) {
      const [local, peers] = await Promise.all([
        call('identity', {}, identity, signal),
        call(
          'listPeers',
          {},
          (value): value is HumanImPeer[] => Array.isArray(value) && value.every(peer),
          signal,
        ),
      ])
      return { local, peers }
    },
    pair: (code: string, signal: AbortSignal, note?: string) =>
      call('addPairing', { code, ...(note ? { note } : {}) }, peer, signal),
    chatPreviews: (signal: AbortSignal) =>
      call(
        'listChatPreviews',
        {},
        (value): value is { latest: HumanImMessage[]; inbound: HumanImMessage[] } =>
          record(value) &&
          Array.isArray(value.latest) &&
          value.latest.every(message) &&
          Array.isArray(value.inbound) &&
          value.inbound.every((row) => message(row) && row.direction === 'inbound'),
        signal,
      ),
    roomDmPreviews: (signal: AbortSignal) =>
      call(
        'listRoomDmPreviews',
        {},
        (value): value is RoomDmPreviews =>
          record(value) &&
          Array.isArray(value.latest) &&
          value.latest.every(roomDmMessage) &&
          Array.isArray(value.inbound) &&
          value.inbound.every((row) => roomDmMessage(row) && row.direction === 'inbound'),
        signal,
      ),
    roomDmMessages: (scope: RoomDmScope, signal: AbortSignal) =>
      call(
        'listRoomDmMessages',
        scope,
        (value): value is RoomDmMessage[] =>
          Array.isArray(value) &&
          value.every((row) => roomDmMessage(row) && sameRoomDmScope(row, scope)),
        signal,
      ),
    deleteRoomDm: (scope: RoomDmScope, signal: AbortSignal) =>
      call('deleteRoomDm', scope, (value): value is true => value === true, signal),
    sendRoomDm: (scope: RoomDmScope, text: string, signal: AbortSignal) =>
      call(
        'sendRoomDm',
        { ...scope, text },
        (value): value is RoomDmMessage =>
          roomDmMessage(value) &&
          value.direction === 'outbound' &&
          value.status === 'sent' &&
          sameRoomDmScope(value, scope),
        signal,
      ),
    messages: (recipient: Recipient, signal: AbortSignal) =>
      call(
        'listMessages',
        recipient,
        (value): value is HumanImMessage[] => {
          return (
            Array.isArray(value) &&
            value.every(
              (row) =>
                message(row) &&
                row.peerNodeId === recipient.peerNodeId &&
                row.actorId === recipient.actorId,
            )
          )
        },
        signal,
      ),
    deleteDm: (recipient: Recipient, signal: AbortSignal) =>
      call('deleteDm', recipient, (value): value is true => value === true, signal),
    send: (
      recipient: Recipient,
      text: string,
      signal: AbortSignal,
      attachmentIds?: readonly string[],
    ) =>
      call(
        'sendDm',
        {
          ...recipient,
          text,
          ...(attachmentIds?.length ? { attachmentIds } : {}),
        },
        (value): value is HumanImMessage =>
          message(value) &&
          value.direction === 'outbound' &&
          value.peerNodeId === recipient.peerNodeId &&
          value.actorId === recipient.actorId,
        signal,
      ),
  }
}

export type ImApi = ReturnType<typeof createImApi>
export type PeerSnapshot = Awaited<ReturnType<ImApi['snapshot']>>
