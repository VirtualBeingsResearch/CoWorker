import type { HumanImIdentity, HumanImMessage, HumanImPeer } from '../host/im/runtime.js'
import { IM_CHANNEL, IM_ENDPOINT } from '../wire.js'
import {
  sameRoomDmScope,
  type RoomDmMessage,
  type RoomDmPreviews,
  type RoomDmScope,
} from '@coworker/ui/im'

export type { HumanImIdentity, HumanImMessage, HumanImPeer }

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
    typeof value.pairingCode === 'string'
  )
}

function peer(value: unknown): value is HumanImPeer {
  return (
    record(value) &&
    typeof value.nodeId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.endpoint === 'string' &&
    Array.isArray(value.actors) &&
    value.actors.every((actor) => typeof actor === 'string')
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
      value.status === 'failed')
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
    pair: (code: string, signal: AbortSignal) => call('addPairing', { code }, peer, signal),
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
    send: (recipient: Recipient, text: string, signal: AbortSignal) =>
      call(
        'sendDm',
        { ...recipient, text },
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
