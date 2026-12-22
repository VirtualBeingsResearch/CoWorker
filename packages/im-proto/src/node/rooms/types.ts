/** Room service options and shared state types. */

import type { JsonKeyValueStore } from '../../storage/types.js'
import type {
  ImNodeIdentity,
  ImNodeIdentityPublic,
  PeerEventType,
  RelayPriority,
  SignedInviteTicket,
  SpacePolicyRemoval,
} from '../../wire/index.js'
import type { RoomData } from '../roomState.js'
import type { NodeEvent, NodeEventBus } from '../types.js'

export type PolicyRemovals = { parent: SpacePolicyRemoval; memberIds: Set<string> }

export type ManagedPolicyAck = {
  target: string
  child: string
  binding: string
  version: number
  expires: number
  actionId: string
  acknowledged: boolean
}

/** A pending cross-host unbind sent because the Space itself was deleted. */
export type ManagedRevoke = {
  spaceId: string
  linkKey: string
  target: string
  child: string
  binding: string
  actionId: string
  sentAt: number
}

export type StoredSpaceState<T> = T & { pending_space_access_notices?: NodeEvent[] }

export interface RoomServiceOptions {
  identity: ImNodeIdentity
  storage: JsonKeyValueStore
  sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority?: RelayPriority,
  ): Promise<{ event_id: string; status: string }>
  sendTransient?(targets: string[], type: PeerEventType, payload: unknown): Promise<unknown>
  events?: NodeEventBus
  actors?: () => string[]
  now?: () => number
  canAutoJoin?(inviter: string, actor: string): boolean | Promise<boolean>
  resolvePeer?(id: string): Promise<ImNodeIdentityPublic | undefined>
  rememberPeer?(identity: ImNodeIdentityPublic, viaNodeId?: string): Promise<void>
  /** Read-only notifications for an embedding that derives its own state from a hosted Space. */
  lifecycle?: SpaceLifecycleHooks
}

/**
 * Observes a persisted change of a hosted Space (`RoomRecord(kind = 'space')`). A hook only
 * learns what changed after the write is durable: it cannot alter the Space, and a hook that
 * fails never fails the room write it describes.
 */
export interface SpaceLifecycleHooks {
  onSpaceStateChanged?(spaceId: string, roomStateVersion: number): void | Promise<void>
  onSpaceTagDeleted?(spaceId: string, tagId: string): void | Promise<void>
  onSpaceMemberRemoved?(spaceId: string, member_id: string): void | Promise<void>
}

export interface RoomInvite {
  ticket: SignedInviteTicket
  actor: string
  inviter_note?: string
  status: 'pending' | 'pending_join' | 'joined' | 'declined' | 'expired' | 'revoked' | 'rejected'
  autoJoined: boolean
}

export interface Operation {
  id: string
  type:
    'peer.room.post' | 'peer.room.action' | 'peer.room.invite_response' | 'peer.room.sync_request'
  host: string
  room: string
  actor: string
  payload: RoomData
  expires: number
  next: number
  readonly: boolean
  async: boolean
}
