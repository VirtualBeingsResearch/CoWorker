import { useEffect, useRef } from 'react'

export type Translate = (key: string, args?: Record<string, string | number>) => string

/** Failure categories persisted for a peer's passive connectivity health. */
export type PeerDeliveryErrorCode = 'unreachable' | 'unauthorized' | 'relay_error' | 'rejected'

export type PeerHealthStatus = 'disabled' | 'online' | 'degraded' | 'unknown'

export interface PeerProbeResult {
  nodeId: string
  ok: boolean
  status: PeerHealthStatus
  error?: PeerDeliveryErrorCode
  checkedAt: string
  transportMode?: 'direct' | 'relay' | 'multi_hop'
  nextHopNodeId?: string
  viaHop?: boolean
}

const PROBE_STATUSES: ReadonlySet<string> = new Set(['disabled', 'online', 'degraded', 'unknown'])
const PROBE_ERRORS: ReadonlySet<string> = new Set([
  'unreachable',
  'unauthorized',
  'relay_error',
  'rejected',
])

export function isPeerProbeResult(value: unknown): value is PeerProbeResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.nodeId === 'string' &&
    typeof record.ok === 'boolean' &&
    typeof record.status === 'string' &&
    PROBE_STATUSES.has(record.status) &&
    typeof record.checkedAt === 'string' &&
    (record.error === undefined ||
      (typeof record.error === 'string' && PROBE_ERRORS.has(record.error)))
  )
}

export type HumanInboundMode = 'auto' | 'direct_https' | 'outbound_only'
export type HumanReachabilityScope = 'loopback_only' | 'direct_https' | 'outbound_only'

export interface HumanEndpointCandidate {
  kind: 'tailscale'
  label: string
  url: string
}

export interface HumanNetworkConfig {
  mode: HumanInboundMode
  listenHost: string
  listenPort: number
  publicEndpoint: string | null
  advertisedEndpoint: string
  scope: HumanReachabilityScope
  managedByEnv: { endpoint: boolean; port: boolean }
  candidates: HumanEndpointCandidate[]
}

export interface HumanSelfProbeResult {
  ok: boolean
  endpoint: string
  checkedAt: string
  error?: 'invalid_endpoint' | 'unreachable' | 'mismatch' | 'rejected'
}

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
  listenPort?: number
  publicEndpoint?: string | null
  inboundMode?: HumanInboundMode
  scope?: HumanReachabilityScope
  managedByEnv?: { endpoint: boolean; port: boolean }
  /** Local capability labels; omitted by older hosts. */
  capabilities?: { host?: boolean; roomDm?: boolean; relay?: boolean }
}

export type PeerPairingState = 'paired' | 'pending_outbound'

export interface HumanPairInvite {
  tokenId: string
  label?: string
  mode: 'confirm' | 'auto_accept'
  maxUses: number
  usedCount: number
  pendingCount: number
  status: 'active' | 'claimed' | 'consumed' | 'revoked' | 'expired'
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

export interface HumanPairInviteCreated {
  invite: HumanPairInvite
  inviteCode: string
}

export interface HumanPairRequest {
  requestId: string
  tokenId: string
  inviteLabel?: string
  requesterNodeId: string
  requesterName: string
  requesterPublicKey: string
  requesterEndpoint?: string
  requesterReachability?: 'direct' | 'outbound_only'
  requesterActors: string[]
  requesterCapabilities: { participant: boolean; relay: boolean; host: boolean }
  requesterRoomDm?: boolean
  note?: string
  loopbackWarning?: boolean
  existingDisabled?: boolean
  createdAt: string
  expiresAt: string
  status: 'pending' | 'accepted' | 'declined' | 'expired'
}

export interface HumanImPeer {
  nodeId: string
  /** Effective display name: `stored.displayName || stored.name`. */
  name: string
  /** Original name from the pairing bundle, kept for "restore original name". */
  originalName?: string
  /** Local custom display name, when one is set. */
  customName?: string
  endpoint: string
  actors: string[]
  canHost?: boolean
  /** Missing means enabled, for compatibility with older hosts and fixtures. */
  enabled?: boolean
  capabilities?: { participant: boolean; relay: boolean; host: boolean }
  roomDm?: boolean
  /** Ed25519 public key only; private keys never leave the host. */
  publicKey?: string
  encKeyEpoch?: number
  pairingState?: PeerPairingState
  pendingExpiresAt?: string
  pairStatus?: 'static' | 'paired' | 'pending' | 'unreachable'
  pairedAt?: string
  updatedAt?: string
  transport?: {
    mode: 'direct' | 'relay' | 'multi_hop'
    relayUrl?: string | null
    relayInvalid?: boolean
    reverseConnected?: boolean
    nextHopNodeId?: string
    relatedRouteCount?: number
  }
  health?: {
    status: PeerHealthStatus
    lastVerifiedAt?: string
    lastError?: PeerDeliveryErrorCode
    lastErrorAt?: string
  }
  outbox?: {
    dmQueued: number
    dmFailed: number
    roomPending: number
    relayQueued: number
  }
  /** What unbinding this peer would do to rooms on both sides. */
  rooms?: {
    hostedMemberRooms: number
    hostedOwnerRooms: number
    remoteHostedRooms: number
    remoteOwnedRooms: number
  }
}

export interface OutboxSummaryPeer {
  nodeId: string
  name?: string
  dmQueued: number
  dmFailed: number
  roomPending: number
  relayQueued: number
  nextAttemptAt?: string
  lastError?: PeerDeliveryErrorCode
}

export interface OutboxSummary {
  totals: { dmQueued: number; dmFailed: number; roomPending: number; relayQueued: number }
  byPeer: OutboxSummaryPeer[]
}

export const PEER_DISPLAY_NAME_MAX = 160

/** Mirrors the host validation: empty clears the note, non-empty is trimmed and length-capped. */
export function peerDisplayName(value: string): { displayName: string | null; tooLong: boolean } {
  const trimmed = value.trim()
  return {
    displayName: trimmed || null,
    tooLong: trimmed.length > PEER_DISPLAY_NAME_MAX,
  }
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
  pair(code: string, signal: AbortSignal, note?: string): Promise<HumanImPeer>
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
}

export function hostedRoomState(room: HostedRoom) {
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
