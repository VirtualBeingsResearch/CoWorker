import { useEffect, useRef } from 'react'

export type Translate = (key: string, args?: Record<string, string | number>) => string

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
}

export interface HumanImPeer {
  nodeId: string
  name: string
  endpoint: string
  actors: string[]
  canHost?: boolean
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

export function errorCode(error: unknown): ErrorCode {
  const code =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error && 'code' in error
        ? String((error as { code: unknown }).code)
        : ''
  return errorCodes.find((known) => known === code) ?? 'unavailable'
}

export interface ImAdminApi {
  invoke<T>(method: string, payload: unknown, signal: AbortSignal): Promise<T>
  pair(code: string, signal: AbortSignal): Promise<HumanImPeer>
}

export type RoomKind = 'group' | 'channel' | 'voice' | 'space'

export const KINDS = ['group', 'channel', 'voice', 'space'] as const

export type RoomCall = <T>(method: string, payload: unknown, signal: AbortSignal) => Promise<T>

export type FormatDate = (value: string | number) => string

export type HostedRoom = {
  room_id: string
  host_node_id: string
  kind: RoomKind
  name: string
  owner_member_id: string
  member_count: number
  eviction_at?: number
  archived: boolean
  migration?: { new_host_node_id: string; new_room_id: string }
}

export function hostedRoomState(room: HostedRoom) {
  if (room.migration) return 'migrated'
  if (room.archived) return 'archived'
  return room.eviction_at === undefined ? 'active' : 'retiring'
}

const MAX_PAIRING_BYTES = 16 * 1024
const encoder = new TextEncoder()

export function pairingInput(value: string) {
  const code = value.trim()
  return { code, tooLong: encoder.encode(code).length > MAX_PAIRING_BYTES }
}

/** One abort controller per mounted consumer: async work is cancelled on unmount. */
export function useOwnedSignal() {
  const scope = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => {
      scope.current = null
      controller.abort()
    }
  }, [])
  return scope
}
