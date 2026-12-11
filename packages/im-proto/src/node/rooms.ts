import { randomUUID } from 'node:crypto'
import type { JsonKeyValueStore } from '../storage/types.js'
import {
  IM_NODE_ID_PATTERN,
  publicImIdentity,
  signInviteTicket,
  verifyInviteTicket,
  signMigrationNotice,
  verifyMigrationNotice,
  isMigrationRejection,
  type PeerMigrationRejection,
  validateImNodeIdentityPublic,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type PeerEnvelope,
  type PeerEventType,
  type PeerRoomActionPayload,
  type PeerRoomPostPayload,
  type PeerRoomMessagePayload,
  type PeerRoomInviteResponsePayload,
  type PeerRoomSyncRequestPayload,
  type PeerRoomSyncResponsePayload,
  type PeerMigrationNotice,
  type SignedInviteTicket,
  type SpacePolicyRemoval,
  type RelayPriority,
} from '../wire/index.js'
import { spaceAccessChange } from './spaceAccessNotice.js'
import type { NodeEvent, NodeEventBus } from './types.js'
import { isImAttachmentManifest, type ImAttachmentManifest } from './attachments.js'
import { applyGovernance, readActions, readRoom } from './roomGovernance.js'
import {
  RoomError,
  addEvent,
  addMember,
  appendMessage,
  canSeeChild,
  memberId,
  newRoom,
  requireRoom,
  requireWritable,
  roomArchived,
  roomId,
  validActor,
  viewOf,
  type ActorMember,
  type CreateActorRoom,
  type RoomData,
  type RoomMessage,
  type RoomRecord,
  type RoomView,
} from './roomState.js'
export { roomActions } from './roomGovernance.js'
export { RoomError, memberId } from './roomState.js'
export type {
  RoomView,
  RoomMessage,
  SpaceChild,
  CreateActorRoom,
  ActorMember,
  RoomRecord,
  RoomInfo,
  RoomTag,
  RoomKind,
  MemberRole,
} from './roomState.js'

const DAY = 86400000
const SPACE_LEASE_MS = 60_000
const SPACE_RENEW_MS = 20_000
const SPACE_RETRY_MS = 5_000
const SPACE_CLOCK_SKEW_MS = 5_000
const MAX_SPACE_GRANTS = 256
const SPACE_BINDING_ID = /^[a-f0-9-]{36}$/
const managedLinkKey = (host: string, id: string) => `${host}/${id}`
const SPACE_TAG_POLICY_ACTIONS = new Set([
  'space.tag.delete',
  'space.member.set_tags',
  'space.member.patch_tags',
  'space.room.set_tags',
])

type PolicyRemovals = { parent: SpacePolicyRemoval; memberIds: Set<string> }

function tagPolicyRemovals(previous: RoomRecord, next: RoomRecord): Record<string, string[]> {
  const previousMembers = new Map(previous.members.map((member) => [member.member_id, member]))
  const previousChildren = new Map(
    previous.children.map((child) => [managedLinkKey(child.host_node_id, child.room_id), child]),
  )
  const removals: Record<string, string[]> = {}
  for (const child of next.children) {
    const key = managedLinkKey(child.host_node_id, child.room_id)
    const priorChild = previousChildren.get(key)
    if (!priorChild) continue
    const affected = next.members.flatMap((member) => {
      const priorMember = previousMembers.get(member.member_id)
      return priorMember && canSeeChild(priorMember, priorChild) && !canSeeChild(member, child)
        ? [member.member_id]
        : []
    })
    if (affected.length) removals[key] = affected
  }
  return removals
}

function requireMigratableTopology(room: RoomRecord, destination: string) {
  // A single snapshot cannot relocate local children or turn external links into local attachments.
  const localAtEitherHost = (node: string | undefined) =>
    node === room.host_node_id || node === destination
  requireRoom(
    !room.space_access &&
      !localAtEitherHost(room.parent_space?.host_node_id) &&
      !room.children.some((child) => localAtEitherHost(child.host_node_id)) &&
      !Object.keys(room.managed_links ?? {}).length,
    'migration_requires_space_topology',
  )
}
type ManagedPolicyAck = {
  target: string
  child: string
  binding: string
  version: number
  expires: number
  actionId: string
  acknowledged: boolean
}
/** A pending cross-host unbind sent because the Space itself was deleted. */
type ManagedRevoke = {
  spaceId: string
  linkKey: string
  target: string
  child: string
  binding: string
  actionId: string
  sentAt: number
}
const HOST = 'rooms:v1:host:',
  VIEW = 'rooms:v1:view:',
  REMOVED = 'rooms:v1:removed:',
  INVITE = 'rooms:v1:invite:',
  PENDING = 'rooms:v1:pending:',
  MOVED = 'rooms:v1:moved:',
  EVICTION_NOTICE = 'rooms:v1:eviction-notice:',
  MIGRATION_NO_IMPORT = 'rooms:v1:migration-no-import:',
  MIGRATION_REJECTION_NOTICE = 'rooms:v1:migration-rejection-notice:',
  SPACE_ACCESS_NOTICE = 'rooms:v1:space-access-notice:'
type StoredSpaceState<T> = T & { pending_space_access_notices?: NodeEvent[] }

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
  /** Resolve explicitly paired peers for a user-selected recovery target. */
  resolveMigrationRecoveryPeer?(id: string): Promise<ImNodeIdentityPublic | undefined>
  /** The local runtime may opt in to querying its explicitly paired hosts. */
  migrationRecoveryCandidates?(): readonly string[]
  /** Align paging and recovery waits with the host transport's failover budget. */
  migrationTiming?: { pageWaitMs: number; recoveryBudgetMs: number }
  /** Resolve a hosting-capable peer explicitly paired by the current Host. */
  resolveMigrationDestination?(id: string): Promise<
    | {
        identity: ImNodeIdentityPublic
        endpoints: string[]
        relayAvailable: boolean
      }
    | undefined
  >
  rememberPeer?(identity: ImNodeIdentityPublic, viaNodeId?: string): Promise<void>
  routeViaOldHost?(id: string, via: string): Promise<boolean>
  /** Rebind imported manifests when this runtime can retrieve chunks from the signed predecessor. */
  rehomeMigrationAttachments?: boolean
  /** Allow the verified migration notice to supply a room-scoped counterpart identity. */
  enableMigrationRelayIdentity?: boolean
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
interface MigrationSync {
  notice: PeerMigrationNotice
  view?: RoomView
  through?: number
}
interface Operation {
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
  migration?: MigrationSync
  recovery?: {
    source: NonNullable<PeerRoomSyncRequestPayload['migration_from']>
    discover?: true
    notice?: PeerMigrationNotice
  }
}
function viewKey(host: string, id: string, actor: string): string {
  return `${host}/${id}/${encodeURIComponent(actor)}`
}
function resultCode(error: unknown): string {
  return error instanceof RoomError ? error.message : 'upstream_unreachable'
}
function member(room: RoomRecord, node: string, actor: string): ActorMember {
  const id = memberId(actor, node),
    m = room.members.find((m) => m.member_id === id)
  requireRoom(m, 'not_room_member')
  return m
}
function tracking(op: Operation): RoomData {
  return {
    [op.type === 'peer.room.post'
      ? 'client_msg_id'
      : op.type === 'peer.room.action'
        ? 'action_id'
        : op.type === 'peer.room.sync_request'
          ? 'sync_id'
          : 'invite_id']: op.id,
  }
}
function isMigrationTextPost(payload: PeerRoomPostPayload & { mention_all?: boolean }): boolean {
  return (
    typeof payload.content === 'string' &&
    payload.content.trim().length > 0 &&
    !payload.attachments?.length &&
    !payload.mentions?.length &&
    !payload.mention_all &&
    !payload.reply_to_id &&
    !payload.thread_root_id &&
    Object.keys(payload.extra ?? {}).every(
      (key) => key === 'auto_generated' && typeof payload.extra?.[key] === 'boolean',
    )
  )
}
function messageValid(m: RoomData): m is RoomMessage {
  return (
    typeof m.message_id === 'string' &&
    Number.isSafeInteger(m.seq) &&
    Number(m.seq) > 0 &&
    typeof m.content === 'string' &&
    typeof m.speaker_actor === 'string' &&
    typeof m.speaker_node_id === 'string' &&
    typeof m.created_at === 'string' &&
    Array.isArray(m.mentions) &&
    Array.isArray(m.reactions) &&
    Array.isArray(m.attachments)
  )
}
function mergeMessage(view: RoomView, m: RoomMessage): boolean {
  if (m.seq < view.history_visible_from_seq) return false
  const i = view.messages.findIndex((x) => x.seq === m.seq)
  const prev = view.messages[i]
  if (prev?.recalled_at || (prev && prev.edit_version > m.edit_version)) return false
  if (i < 0) view.messages.push(m)
  else view.messages[i] = m
  view.messages.sort((a, b) => a.seq - b.seq)
  view.latest_seq = Math.max(view.latest_seq, m.seq)
  while (view.messages.some((x) => x.seq === view.sync_after_seq + 1)) view.sync_after_seq++
  return i < 0
}
export class RoomService {
  private readonly views = new Map<string, RoomView>()
  private readonly removed = new Map<string, number>()
  private readonly moved = new Map<string, true | { notice: PeerMigrationNotice; actor: string }>()
  private readonly migrationSyncs = new Map<string, Promise<RoomData>>()
  private readonly migrationProbeCursors = new Map<string, string>()
  private readonly migrationImports = new Set<string>()
  private readonly migrationRoutes = new Map<
    string,
    { notice: PeerMigrationNotice; actor: string }
  >()
  private readonly hosted = new Map<string, RoomRecord>()
  private readonly invites = new Map<string, RoomInvite>()
  private readonly pending = new Map<string, Operation>()
  private readonly waiters = new Map<string, (result: RoomData) => void>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly busy = new Set<string>()
  private readonly managedPolicyAcks = new Map<string, ManagedPolicyAck>()
  private readonly managedPolicyActions = new Map<string, ManagedPolicyAck>()
  private readonly managedRevokes = new Map<string, ManagedRevoke>()
  private readonly managedRevokeActions = new Map<string, ManagedRevoke>()
  private readonly spaceAccessJournal = new Map<string, NodeEvent>()
  private readonly unstagedSpaceAccess = new Map<
    string,
    { state: RoomRecord | RoomView; events: NodeEvent[] }
  >()
  private policyRefresh?: Promise<void>
  constructor(private readonly options: RoomServiceOptions) {}
  private get node() {
    return this.options.identity.node_id
  }
  private now() {
    return this.options.now?.() ?? Date.now()
  }
  private get actors() {
    return this.options.actors?.() ?? this.options.identity.actors ?? ['default']
  }
  private actor(actor: string) {
    requireRoom(this.actors.includes(validActor(actor)), 'unknown_local_actor')
  }
  async hydrate(): Promise<void> {
    const s = this.options.storage
    for (const notice of await s.entries<NodeEvent>(SPACE_ACCESS_NOTICE))
      this.spaceAccessJournal.set(notice.key, notice.value)
    for (const e of await s.entries<StoredSpaceState<RoomRecord>>(HOST)) {
      const { pending_space_access_notices, ...room } = e.value
      this.hosted.set(room.room_id, room)
      await this.stageSpaceAccessNotices(e.key, room, pending_space_access_notices)
    }
    for (const e of await s.entries<number>(REMOVED))
      this.removed.set(e.key.slice(REMOVED.length), e.value)
    for (const e of await s.entries<true | { notice: PeerMigrationNotice; actor: string }>(MOVED))
      this.moved.set(e.key.slice(MOVED.length), e.value)
    for (const e of await s.entries<StoredSpaceState<RoomView>>(VIEW)) {
      const key = e.key.slice(VIEW.length)
      const { pending_space_access_notices, ...view } = e.value
      if (!this.moved.has(key) && view.room_state_version > (this.removed.get(key) ?? 0))
        this.views.set(key, view)
      await this.stageSpaceAccessNotices(e.key, view, pending_space_access_notices)
    }
    for (const e of await s.entries<RoomInvite>(INVITE))
      this.invites.set(e.value.ticket.invite_id, e.value)
    for (const e of await s.entries<Operation>(PENDING)) {
      e.value.async = true
      this.pending.set(e.value.id, e.value)
    }
    await this.publishSpaceAccessNotices()
    for (const view of this.views.values()) {
      await this.publishEviction(view)
      await this.publishMigrationRejection(view)
    }
    for (const room of this.hosted.values()) {
      await this.publishHostedEviction(room)
      if (room.kind !== 'space') continue
      for (const { room: child, previous } of await this.reconcileChildren(room)) {
        await this.snapshots(child, previous)
      }
    }
    // Finish a Space destruction interrupted by a restart: cascade-deleted
    // children above, and pending cross-host revokes here.
    await this.refreshSpacePolicies()
  }
  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(id) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((r) => {
      release = r
    })
    this.locks.set(id, next)
    await prior
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(id) === next) this.locks.delete(id)
    }
  }
  private async save(room: RoomRecord) {
    if (room.quota_bytes !== undefined)
      requireRoom(
        Buffer.byteLength(JSON.stringify(room.messages)) <= room.quota_bytes,
        'room_quota_exceeded',
      )
    const previous = this.hosted.get(room.room_id)
    if (room.managed_policy_revocations?.version !== room.room_state_version)
      delete room.managed_policy_revocations
    const events: NodeEvent[] = []
    if (
      this.options.events &&
      previous?.kind === 'space' &&
      room.kind === 'space' &&
      !room.deleted &&
      !room.migration &&
      !previous.deleted &&
      !previous.migration &&
      previous.room_state_version < room.room_state_version
    ) {
      for (const current of room.members) {
        if (current.node_id !== this.node || !this.actors.includes(current.actor)) continue
        const prior = previous.members.find((member) => member.member_id === current.member_id)
        if (!prior) continue
        const event = spaceAccessChange(
          this.hostedView(previous, prior, false),
          this.hostedView(room, current, false),
          this.node,
          this.now(),
        )
        if (event) events.push(event)
      }
    }
    const key = HOST + room.room_id
    await this.persistSpaceState(key, room, events)
    this.hosted.set(room.room_id, room)
    await this.stageSpaceAccessNotices(key, room, events)
    await this.notifySpaceLifecycle(previous, room)
  }

  /** Tells the embedding's hooks what a persisted Space write removed or changed. */
  private async notifySpaceLifecycle(previous: RoomRecord | undefined, room: RoomRecord) {
    const hooks = this.options.lifecycle
    if (!hooks || room.kind !== 'space') return
    const notify = async (call: () => void | Promise<void>) => {
      try {
        await call()
      } catch {
        // The Space write is already durable; the embedding's failure is not its concern.
      }
    }
    if (previous?.kind === 'space') {
      for (const tag of previous.tags)
        if (!room.tags.some((current) => current.tag_id === tag.tag_id))
          await notify(() => hooks.onSpaceTagDeleted?.(room.room_id, tag.tag_id))
      for (const member of previous.members)
        if (!room.members.some((current) => current.member_id === member.member_id))
          await notify(() => hooks.onSpaceMemberRemoved?.(room.room_id, member.member_id))
    }
    await notify(() => hooks.onSpaceStateChanged?.(room.room_id, room.room_state_version))
  }

  private async persistSpaceState(key: string, state: RoomRecord | RoomView, events: NodeEvent[]) {
    await this.finishSpaceAccessStaging(key)
    const { pending_space_access_notices: _staged, ...clean } = state as StoredSpaceState<
      typeof state
    >
    await this.options.storage.set(
      key,
      events.length ? { ...clean, pending_space_access_notices: events } : clean,
    )
  }

  private async stageSpaceAccessNotices(
    key: string,
    state: RoomRecord | RoomView,
    events?: NodeEvent[],
  ) {
    if (!events?.length) return
    // Stage with the state in a single write, then move to the journal before allowing publication.
    this.unstagedSpaceAccess.set(key, { state, events })
    await this.finishSpaceAccessStaging(key)
  }

  private async finishSpaceAccessStaging(key: string) {
    const pending = this.unstagedSpaceAccess.get(key)
    if (!pending) return
    for (const event of pending.events)
      await this.options.storage.set(SPACE_ACCESS_NOTICE + event.event_id!, event)
    await this.options.storage.set(key, pending.state)
    for (const event of pending.events)
      this.spaceAccessJournal.set(SPACE_ACCESS_NOTICE + event.event_id!, event)
    this.unstagedSpaceAccess.delete(key)
  }

  private async publishSpaceAccessNotices() {
    const bus = this.options.events
    if (!bus || !this.spaceAccessJournal.size) return
    await this.locked(SPACE_ACCESS_NOTICE, async () => {
      for (const [key, event] of this.spaceAccessJournal) {
        if (!this.actors.includes(String(event.details?.actor))) continue
        try {
          await bus.publish(event)
          await this.options.storage.delete(key)
          this.spaceAccessJournal.delete(key)
        } catch {
          // The consumer may have committed before it failed. Replay the same event ID.
          break
        }
      }
    })
  }
  private host(id: string): RoomRecord {
    const room = this.hosted.get(id)
    requireRoom(room, 'room_not_found')
    return structuredClone(room)
  }
  /** A detached copy of one locally hosted record, for an embedding that only reads it. */
  hostedRoom(id: string): RoomRecord | undefined {
    const room = this.hosted.get(id)
    return room && structuredClone(room)
  }
  /** The state version of one locally hosted record, without copying it. */
  hostedRoomVersion(id: string): number | undefined {
    return this.hosted.get(id)?.room_state_version
  }
  private managedChild(room: RoomRecord) {
    return room.kind !== 'space' && room.parent_space?.host_node_id === this.node
      ? room.parent_space.room_id
      : undefined
  }

  private eligibleSpaceMembers(room: RoomRecord): ActorMember[] | undefined {
    const parent = this.managedChild(room)
    if (!parent) return undefined
    const space = this.hosted.get(parent)
    const child = space?.children.find(
      (entry) => entry.room_id === room.room_id && entry.host_node_id === this.node,
    )
    if (!space || space.kind !== 'space' || space.deleted || space.migration || !child) return []
    return space.members.filter((member) => canSeeChild(member, child))
  }

  private activeMembers(room: RoomRecord) {
    const binding = room.space_access
    if (binding) {
      return binding.expires_at > this.now()
        ? room.members
        : room.members.filter((entry) => entry.member_id === room.owner_member_id)
    }
    const eligible = this.eligibleSpaceMembers(room)
    if (!eligible) return room.members
    const ids = new Set(eligible.map((entry) => entry.member_id))
    return room.members.filter((member) => ids.has(member.member_id))
  }

  private hostedView(room: RoomRecord, member: ActorMember, withMessages = true) {
    const view = viewOf({ ...room, members: this.activeMembers(room) }, member, withMessages)
    if (roomArchived(room, this.now())) view.archived = true
    return view
  }

  private requireMember(room: RoomRecord, node: string, actor: string) {
    return member({ ...room, members: this.activeMembers(room) }, node, actor)
  }

  private projectSpaceMembership(room: RoomRecord) {
    const parent = this.managedChild(room)
    if (!parent || room.deleted || room.migration) return false
    const previous = JSON.stringify([room.members, room.tags])
    const eligible = this.eligibleSpaceMembers(room) ?? []
    room.members = this.activeMembers(room)
    for (const entry of eligible) {
      // Eligibility starts at the next message on first grant and after a revocation.
      const joined = addMember(
        room,
        entry.node_id,
        entry.actor,
        room.latest_seq + 1,
        entry.identity,
      )
      if (joined.member_id === room.owner_member_id) joined.role = 'owner'
      joined.tag_ids = [...entry.tag_ids]
    }
    room.tags = structuredClone(this.hosted.get(parent)?.tags ?? [])
    return JSON.stringify([room.members, room.tags]) !== previous
  }

  private async reconcileChild(
    id: string,
    attachment?: { space: RoomRecord; ownerId: string; kind: string },
  ) {
    return this.locked(id, async () => {
      const current = this.hosted.get(id)
      if (attachment) {
        requireRoom(
          current &&
            current.kind === attachment.kind &&
            current.owner_member_id === attachment.ownerId &&
            (!current.parent_space || this.managedChild(current) === attachment.space.room_id),
          'invalid_child',
        )
        requireWritable(current, this.now())
        await this.save(attachment.space)
      }
      if (!current || current.deleted || current.migration || current.migration_pending)
        return undefined
      const room = structuredClone(current)
      const attachTo = attachment && !room.parent_space ? attachment.space.room_id : undefined
      if (attachTo) room.parent_space = { room_id: attachTo, host_node_id: this.node }
      if (!this.projectSpaceMembership(room) && !attachTo) return undefined
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      return { room, previous: current.members }
    })
  }

  private async reconcileChildren(
    space: RoomRecord,
    skip?: string,
    revocations?: Record<string, string[]>,
  ) {
    if (space.deleted) return this.deleteLocalChildren(space, skip)
    const changes: Array<{ room: RoomRecord; previous: ActorMember[]; removals?: PolicyRemovals }> =
      []
    for (const child of space.children) {
      if (child.host_node_id !== this.node || child.room_id === skip) continue
      const room = this.hosted.get(child.room_id)
      if (room?.parent_space?.room_id !== space.room_id) continue
      const change = await this.reconcileChild(child.room_id)
      if (change) {
        const memberIds = revocations?.[managedLinkKey(child.host_node_id, child.room_id)]
        const removals = memberIds && {
          parent: {
            host_node_id: this.node,
            room_id: space.room_id,
            room_state_version: space.room_state_version,
          },
          memberIds: new Set(memberIds),
        }
        changes.push({ ...change, removals })
      }
    }
    return changes
  }

  /**
   * A deleted Space takes its same-host children with it: each child room is
   * tombstoned, emptied and its pending invites revoked, so no zero-member
   * zombie survives in the hosted store. Cross-host links are handled by
   * `revokeManagedLinks` and never delete the remote room.
   */
  private async deleteLocalChildren(
    space: RoomRecord,
    skip?: string,
  ): Promise<Array<{ room: RoomRecord; previous: ActorMember[]; removals?: PolicyRemovals }>> {
    const targets = new Set<string>()
    for (const child of space.children)
      if (child.host_node_id === this.node && child.room_id !== skip) targets.add(child.room_id)
    // Also sweep the hosted store so a child whose directory entry disagrees
    // with its stored parent link is still removed with its Space.
    for (const room of this.hosted.values())
      if (this.managedChild(room) === space.room_id) targets.add(room.room_id)
    const changes: Array<{ room: RoomRecord; previous: ActorMember[] }> = []
    for (const id of targets) {
      const change = await this.deleteHostedChild(id)
      if (change) changes.push(change)
    }
    return changes
  }

  private async deleteHostedChild(id: string) {
    // Keep the Space -> child lock order used by `reconcileChild`.
    return this.locked(id, async () => {
      const current = this.hosted.get(id)
      // Idempotent: skip rooms that are already deleted or moving between hosts.
      if (!current || current.deleted || current.migration || current.migration_pending)
        return undefined
      const room = structuredClone(current)
      const previous = [...current.members]
      room.deleted = true
      room.members = []
      for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      return { room, previous }
    })
  }

  private async bindRemoteSpace(room: RoomRecord, params: RoomData) {
    const spaceId = roomId(params.space_room_id)
    const host = params.space_host_node_id
    requireRoom(
      room.kind !== 'space' &&
        !this.managedChild(room) &&
        typeof host === 'string' &&
        IM_NODE_ID_PATTERN.test(host) &&
        host !== this.node,
      'invalid_space_binding',
    )
    const peer = await this.options.resolvePeer?.(host)
    requireRoom(peer?.node_id === host && peer.capabilities.host, 'untrusted_space_host')
    const existing = room.space_access
    requireRoom(
      !existing || (existing.space_room_id === spaceId && existing.space_host_node_id === host),
      'space_already_bound',
    )
    if (existing) return existing.id
    const binding = randomUUID()
    room.space_access = {
      id: binding,
      space_room_id: spaceId,
      space_host_node_id: host,
      version: 0,
      issued_at: 0,
      expires_at: 0,
    }
    room.parent_space = { room_id: spaceId, host_node_id: host }
    room.members = room.members.filter((entry) => entry.member_id === room.owner_member_id)
    for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
    return binding
  }

  private async applyRemoteSpacePolicy(from: string, req: PeerRoomActionPayload) {
    const {
      binding_id,
      space_room_id,
      version,
      issued_at,
      expires_at,
      grants,
      policy_revoked_member_ids,
    } = req.params
    const now = this.now()
    requireRoom(
      typeof version === 'number' &&
        Number.isSafeInteger(version) &&
        version > 0 &&
        typeof issued_at === 'number' &&
        Number.isSafeInteger(issued_at) &&
        issued_at <= now + SPACE_CLOCK_SKEW_MS &&
        typeof expires_at === 'number' &&
        expires_at === issued_at + SPACE_LEASE_MS &&
        expires_at > now &&
        Array.isArray(grants) &&
        grants.length <= MAX_SPACE_GRANTS &&
        (policy_revoked_member_ids === undefined ||
          (Array.isArray(policy_revoked_member_ids) &&
            policy_revoked_member_ids.length <= MAX_SPACE_GRANTS &&
            policy_revoked_member_ids.every((id) => typeof id === 'string' && id.length <= 192))),
      'invalid_space_policy',
    )
    const change = await this.locked(req.room_id, async () => {
      const room = this.host(req.room_id)
      const binding = room.space_access
      // A bound Space still controls who can read its archived child, including grant renewal.
      requireRoom(!room.deleted, 'room_deleted')
      requireRoom(!room.migration, 'room_migrated')
      requireRoom(!room.migration_pending, 'migration_pending')
      requireRoom(
        binding &&
          binding.space_host_node_id === from &&
          binding.space_room_id === space_room_id &&
          binding.id === binding_id,
        'invalid_space_binding',
      )
      requireRoom(
        version >= binding.version && issued_at >= binding.issued_at && expires_at > this.now(),
        'stale_space_policy',
      )
      if (version === binding.version && issued_at === binding.issued_at) return undefined
      const enrolled = new Map<
        string,
        { nodeId: string; actor: string; tags: string[]; identity: ImNodeIdentityPublic }
      >()
      for (const entry of grants as Array<Record<string, unknown>>) {
        requireRoom(
          entry &&
            typeof entry.node_id === 'string' &&
            IM_NODE_ID_PATTERN.test(entry.node_id) &&
            Array.isArray(entry.tag_ids) &&
            entry.tag_ids.length <= 32 &&
            entry.tag_ids.every((tag) => typeof tag === 'string' && tag.length <= 128),
          'invalid_space_policy',
        )
        const actor = validActor(entry.actor)
        const identity =
          entry.node_id === this.node
            ? publicImIdentity(this.options.identity)
            : await this.options.resolvePeer?.(entry.node_id)
        // A Space grant does not extend the child host's peer trust or transport graph.
        if (
          identity?.node_id === entry.node_id &&
          (entry.node_id !== this.node || this.actors.includes(actor))
        )
          enrolled.set(memberId(actor, entry.node_id), {
            nodeId: entry.node_id,
            actor,
            tags: entry.tag_ids as string[],
            identity,
          })
      }
      requireRoom(expires_at > this.now(), 'stale_space_policy')
      const previous = [...room.members]
      const removals =
        version > binding.version && Array.isArray(policy_revoked_member_ids)
          ? {
              parent: {
                host_node_id: from,
                room_id: binding.space_room_id,
                room_state_version: version,
              },
              memberIds: new Set<string>(policy_revoked_member_ids),
            }
          : undefined
      room.members = this.activeMembers(room).filter(
        (entry) => entry.member_id === room.owner_member_id || enrolled.has(entry.member_id),
      )
      for (const entry of enrolled.values()) {
        const joined = addMember(
          room,
          entry.nodeId,
          entry.actor,
          room.latest_seq + 1,
          entry.identity,
        )
        joined.tag_ids = entry.tags
      }
      Object.assign(binding, { version, issued_at, expires_at })
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      return { room, previous, removals }
    })
    return { change, receipt: { binding_id, version, expires_at } }
  }

  /**
   * Child-host half of Space destruction: the deleted Space's host releases
   * its own current binding. Only the exact bound Space host may revoke, and
   * only with the exact binding id, so the remote room survives for its owner
   * while Space-granted membership is withdrawn immediately.
   */
  private async applyRemoteSpaceRevoke(from: string, req: PeerRoomActionPayload) {
    const { binding_id, space_room_id } = req.params
    requireRoom(
      typeof binding_id === 'string' &&
        SPACE_BINDING_ID.test(binding_id) &&
        typeof space_room_id === 'string',
      'invalid_space_binding',
    )
    return await this.locked(req.room_id, async () => {
      const room = this.host(req.room_id)
      const binding = room.space_access
      // An archived child can still be unbound to reclaim non-owner access
      // while keeping the owner's read-only history.
      requireRoom(!room.deleted, 'room_deleted')
      requireRoom(!room.migration, 'room_migrated')
      requireRoom(!room.migration_pending, 'migration_pending')
      requireRoom(
        binding &&
          binding.space_host_node_id === from &&
          binding.space_room_id === space_room_id &&
          binding.id === binding_id,
        'invalid_space_binding',
      )
      const previous = [...room.members]
      delete room.space_access
      delete room.parent_space
      room.members = room.members.filter((entry) => entry.member_id === room.owner_member_id)
      for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      return { room, previous }
    })
  }

  private async refreshManagedLinks() {
    for (const space of this.hosted.values()) {
      if (space.kind !== 'space' || space.migration || space.migration_pending) continue
      if (space.deleted) {
        await this.revokeManagedLinks(space)
        continue
      }
      for (const child of space.children) {
        const key = managedLinkKey(child.host_node_id, child.room_id)
        const binding = space.managed_links?.[key]
        if (!binding) continue
        const stateKey = `${space.room_id}/${key}`
        const previous = this.managedPolicyAcks.get(stateKey)
        const now = this.now()
        if (
          previous?.binding === binding &&
          previous.version === space.room_state_version &&
          previous.expires >
            now + SPACE_LEASE_MS - (previous.acknowledged ? SPACE_RENEW_MS : SPACE_RETRY_MS)
        )
          continue
        const eligible = space.members.filter((entry) => canSeeChild(entry, child))
        // An unrepresentable policy cannot safely renew an older grant set.
        if (eligible.length > MAX_SPACE_GRANTS) continue
        const grants = eligible.map(({ node_id, actor, tag_ids }) => ({ node_id, actor, tag_ids }))
        const revoked =
          space.managed_policy_revocations?.version === space.room_state_version
            ? space.managed_policy_revocations.children[key]?.slice(0, MAX_SPACE_GRANTS)
            : undefined
        const expires = now + SPACE_LEASE_MS
        const actionId = randomUUID()
        const record = {
          target: child.host_node_id,
          child: child.room_id,
          binding,
          version: space.room_state_version,
          expires,
          actionId,
          acknowledged: false,
        }
        if (previous) this.managedPolicyActions.delete(previous.actionId)
        this.managedPolicyAcks.set(stateKey, record)
        this.managedPolicyActions.set(actionId, record)
        try {
          await this.deliver(
            [child.host_node_id],
            'peer.room.action',
            {
              action_id: actionId,
              room_id: child.room_id,
              host_node_id: child.host_node_id,
              actor: this.actors[0] ?? 'default',
              action: 'room.space.policy',
              params: {
                binding_id: binding,
                space_room_id: space.room_id,
                version: record.version,
                issued_at: now,
                expires_at: expires,
                grants,
                ...(revoked?.length ? { policy_revoked_member_ids: revoked } : {}),
              },
            } satisfies PeerRoomActionPayload,
            Boolean(this.options.sendTransient),
          )
        } catch {
          // Renewal resumes through the room maintenance loop. The existing lease still expires.
        }
      }
    }
  }

  private refreshSpacePolicies() {
    this.policyRefresh ??= this.refreshManagedLinks().finally(() => {
      this.policyRefresh = undefined
    })
    return this.policyRefresh
  }

  /**
   * Space-destruction half of cross-host links: actively unbind every managed
   * child instead of waiting for its 60-second lease to lapse. Each revoke is
   * retried after `SPACE_RETRY_MS` until the child host confirms a terminal
   * outcome; if the child stays unreachable past the Space's own lease window,
   * the stale link is dropped and the lapsed remote lease is the fallback.
   */
  private async revokeManagedLinks(space: RoomRecord) {
    const now = this.now()
    for (const [linkKey, binding] of Object.entries(space.managed_links ?? {})) {
      const separator = linkKey.indexOf('/')
      const target = linkKey.slice(0, separator),
        child = linkKey.slice(separator + 1)
      if (separator < 1 || !IM_NODE_ID_PATTERN.test(target)) continue
      const stateKey = `${space.room_id}/${linkKey}`
      // A deleted Space no longer renews grants, so drop stale renewal tracking.
      const previous = this.managedPolicyAcks.get(stateKey)
      if (previous) {
        this.managedPolicyActions.delete(previous.actionId)
        this.managedPolicyAcks.delete(stateKey)
      }
      const pending = this.managedRevokes.get(stateKey)
      if (pending && pending.binding === binding) {
        if (now < pending.sentAt + SPACE_RETRY_MS) continue
        if (now > space.updated_at + SPACE_LEASE_MS) {
          this.managedRevokeActions.delete(pending.actionId)
          this.managedRevokes.delete(stateKey)
          await this.forgetManagedLink(space.room_id, linkKey)
          continue
        }
      }
      const actionId = randomUUID()
      const record: ManagedRevoke = {
        spaceId: space.room_id,
        linkKey,
        target,
        child,
        binding,
        actionId,
        sentAt: now,
      }
      if (pending) this.managedRevokeActions.delete(pending.actionId)
      this.managedRevokes.set(stateKey, record)
      this.managedRevokeActions.set(actionId, record)
      try {
        await this.deliver(
          [target],
          'peer.room.action',
          {
            action_id: actionId,
            room_id: child,
            host_node_id: target,
            actor: this.actors[0] ?? 'default',
            action: 'room.space.revoke',
            params: { binding_id: binding, space_room_id: space.room_id },
          } satisfies PeerRoomActionPayload,
          false,
        )
      } catch {
        // Delivery resumes through the maintenance loop; the 60s lease still lapses.
      }
    }
  }

  /** Drop one managed link from a deleted Space once its unbind attempt is over. */
  private async forgetManagedLink(spaceId: string, linkKey: string) {
    await this.locked(spaceId, async () => {
      const space = this.hosted.get(spaceId)
      if (!space?.deleted) return
      const room = structuredClone(space)
      if (!room.managed_links?.[linkKey]) return
      delete room.managed_links[linkKey]
      if (!Object.keys(room.managed_links).length) delete room.managed_links
      await this.save(room)
    })
  }

  private async saveView(view: RoomView, authoritative = false, notifyAccess = false) {
    const key = viewKey(view.host_node_id, view.room_id, view.actor)
    const accepted = await this.locked(VIEW + key, async () => {
      const previous = this.views.get(key)
      if (
        this.moved.has(key) ||
        view.room_state_version <= (this.removed.get(key) ?? 0) ||
        (previous?.room_state_version ?? 0) > view.room_state_version
      )
        return false
      // The clock can archive a room without changing its state version.
      if (previous?.archived) view.archived = true
      if (
        previous?.eviction_at !== undefined &&
        view.eviction_at === undefined &&
        previous.owner_member_id === view.owner_member_id &&
        view.role === 'owner'
      )
        view.eviction_at = previous.eviction_at
      // Keep the access projection immutable at this version while accepting clock-based updates.
      if (
        notifyAccess &&
        previous?.kind === 'space' &&
        previous.room_state_version === view.room_state_version
      ) {
        view.self_tag_ids = previous.self_tag_ids
        view.visible_rooms = previous.visible_rooms
        view.tags = previous.tags
      }
      const event =
        notifyAccess && this.options.events
          ? spaceAccessChange(previous, view, this.node, this.now())
          : undefined
      const events = event ? [event] : []
      await this.persistSpaceState(VIEW + key, view, events)
      this.views.set(key, view)
      await this.stageSpaceAccessNotices(VIEW + key, view, events)
      return true
    })
    if (authoritative && accepted) {
      if (notifyAccess && view.kind === 'space') await this.publishSpaceAccessNotices()
      await this.publishEviction(view)
      await this.publishMigrationRejection(view)
    }
  }
  private async dropView(host: string, id: string, actor: string, version?: number) {
    const key = viewKey(host, id, actor)
    await this.locked(VIEW + key, async () => {
      if (version !== undefined) {
        if (
          version <= (this.removed.get(key) ?? 0) ||
          version < (this.views.get(key)?.room_state_version ?? 0)
        )
          return
        await this.options.storage.set(REMOVED + key, version)
        this.removed.set(key, version)
      }
      await this.finishSpaceAccessStaging(VIEW + key)
      this.views.delete(key)
      await this.options.storage.delete(VIEW + key)
    })
  }
  private async saveInvite(invite: RoomInvite) {
    await this.options.storage.set(INVITE + invite.ticket.invite_id, invite)
    this.invites.set(invite.ticket.invite_id, invite)
  }
  private async emit(type: string, room_id: string, details: RoomData) {
    await this.options.events?.publish({
      type,
      room_id,
      node_id: this.node,
      at: this.now(),
      details,
    })
  }
  private async publishEviction(view: RoomView) {
    const { actor, host_node_id, room_id, eviction_at } = view
    if (
      !this.options.events ||
      !this.actors.includes(actor) ||
      view.role !== 'owner' ||
      view.owner_member_id !== memberId(actor, this.node) ||
      !Number.isSafeInteger(eviction_at) ||
      eviction_at! <= 0
    )
      return
    const key = `${EVICTION_NOTICE}${viewKey(host_node_id, room_id, actor)}/${eviction_at}`
    await this.locked(key, async () => {
      if (await this.options.storage.get(key)) return
      await this.emit('room.eviction', room_id, { actor, host_node_id, eviction_at })
      await this.options.storage.set(key, true)
    })
  }
  private async publishMigrationRejection(view: RoomView) {
    const { actor, host_node_id, room_id, migration_rejection: result } = view
    if (
      !this.options.events ||
      view.role !== 'owner' ||
      view.owner_member_id !== memberId(actor, this.node) ||
      !this.actors.includes(actor) ||
      !result
    )
      return
    const key = `${MIGRATION_REJECTION_NOTICE}${viewKey(host_node_id, room_id, actor)}/${result.migration_signature}`
    await this.locked(key, async () => {
      if (await this.options.storage.get(key)) return
      await this.emit('room.migration_rejected', room_id, { ...result, actor, host_node_id })
      await this.options.storage.set(key, true)
    })
  }
  private async publishHostedEviction(room: RoomRecord) {
    if (room.deleted || room.migration) return
    const owner = this.activeMembers(room).find(
      (m) => m.member_id === room.owner_member_id && m.node_id === this.node,
    )
    if (owner) {
      const view = this.hostedView(room, owner, false)
      await this.publishEviction(view)
      await this.publishMigrationRejection(view)
    }
  }
  private async deliver(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    ephemeral = false,
  ) {
    if (!targets.length) return
    if (targets.includes(this.node))
      await this.receive({ type, from_node_id: this.node, payload } as PeerEnvelope)
    const remote = [...new Set(targets)].filter((n) => n !== this.node)
    if (remote.length) {
      if (ephemeral) {
        requireRoom(this.options.sendTransient, 'upstream_unreachable')
        await this.options.sendTransient(remote, type, payload)
      } else
        await this.options.sendEvent(
          remote,
          type,
          payload,
          type === 'peer.room.message' || type === 'peer.room.post' ? 'chat' : 'control',
        )
    }
  }
  roomMultiHop(id: string, host: string): boolean | undefined {
    if (host === this.node) return this.hosted.get(id)?.allow_multi_hop
    return this.listViewsAcrossActors(id, host)?.allow_multi_hop
  }

  private listViewsAcrossActors(id: string, host: string): RoomView | undefined {
    return this.actors
      .map((actor) => this.peek(id, host, actor))
      .filter((view): view is RoomView => Boolean(view))
      .sort((left, right) => right.room_state_version - left.room_state_version)[0]
  }

  peek(id: string, host: string, actor: string): RoomView | undefined {
    if (!this.actors.includes(actor)) return undefined
    if (host === this.node) {
      const r = this.hosted.get(id)
      const m = r && this.activeMembers(r).find((m) => m.actor === actor && m.node_id === this.node)
      return r && m && !r.migration && !r.deleted ? this.hostedView(r, m) : undefined
    }
    const v = this.views.get(viewKey(host, id, actor))
    return v && (v.space_access_expires_at === undefined || v.space_access_expires_at > this.now())
      ? this.projectRemoteView(v)
      : undefined
  }
  private projectRemoteView(view: RoomView): RoomView {
    const copy = structuredClone(view)
    if (copy.eviction_at !== undefined && copy.eviction_at <= this.now()) copy.archived = true
    return copy
  }
  list(actor: string): RoomView[] {
    if (!this.actors.includes(actor)) return []
    return [...this.hosted.keys()]
      .map((id) => this.peek(id, this.node, actor))
      .filter((r): r is RoomView => !!r)
      .concat(
        [...this.views.values()]
          .filter(
            (v) =>
              v.actor === actor &&
              (v.space_access_expires_at === undefined || v.space_access_expires_at > this.now()),
          )
          .map((v) => this.projectRemoteView(v)),
      )
  }
  /** Poll one joined remote room at a time, continuing after the caller's previous cursor. */
  async syncNextRemote(actor: string, cursor?: string): Promise<string | undefined> {
    const now = this.now()
    const entries = [...this.views.entries()].filter(
      ([, view]) =>
        view.actor === actor &&
        (view.space_access_expires_at === undefined || view.space_access_expires_at > now),
    )
    const ordered = entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const next = ordered.find(([key]) => cursor === undefined || key > cursor) ?? ordered[0]
    if (!next) return undefined
    const [key, view] = next
    const result = await this.syncPage(view.room_id, view.host_node_id, actor, view, 2000).catch(
      () => undefined,
    )
    if (result?.error_code === 'upstream_unreachable' && !this.migrationSyncs.has(key)) {
      await this.discoverMigration(key, view, actor).catch(() => undefined)
    } else {
      this.migrationProbeCursors.delete(key)
    }
    for (const probeKey of this.migrationProbeCursors.keys()) {
      if (!this.views.has(probeKey)) this.migrationProbeCursors.delete(probeKey)
    }
    return key
  }

  private async discoverMigration(key: string, view: RoomView, actor: string) {
    if (!this.peek(view.room_id, view.host_node_id, actor)) return
    const candidates = this.options.migrationRecoveryCandidates?.()
    if (!candidates?.length) return
    const previous = this.migrationProbeCursors.get(key)
    const ordered = [...new Set(candidates)]
      .filter((id) => id !== view.host_node_id && id !== this.node && IM_NODE_ID_PATTERN.test(id))
      .sort()
    const candidate = ordered.find((id) => previous === undefined || id > previous) ?? ordered[0]
    if (!candidate) return
    this.migrationProbeCursors.set(key, candidate)
    await this.recoverMigration({
      old_room_id: view.room_id,
      old_host_node_id: view.host_node_id,
      new_host_node_id: candidate,
      actor,
    })
  }
  peekInvites(actor: string): RoomInvite[] {
    return [...this.invites.values()]
      .filter(
        (i) =>
          i.actor === actor &&
          ['pending', 'pending_join'].includes(i.status) &&
          Date.parse(i.ticket.expires_at) > this.now(),
      )
      .map((i) => structuredClone(i))
  }
  async listInvites(actor?: string) {
    return (actor ? [actor] : this.actors).flatMap((a) => this.peekInvites(a))
  }
  async listHosted() {
    return [...this.hosted.values()]
      .filter((r) => !r.deleted)
      .map((r) => ({
        room_id: r.room_id,
        host_node_id: this.node,
        kind: r.kind,
        name: r.name,
        owner_member_id: r.owner_member_id,
        member_count: this.activeMembers(r).length,
        latest_seq: r.latest_seq,
        updated_at: r.updated_at,
        quota_bytes: r.quota_bytes,
        eviction_at: r.eviction_at,
        archived: roomArchived(r, this.now()),
        is_local_member: this.activeMembers(r).some(
          (m) => m.node_id === this.node && this.actors.includes(m.actor),
        ),
        migration: r.migration && {
          new_host_node_id: r.migration.new_host.node_id,
          new_room_id: r.migration.new_room_id,
        },
      }))
  }
  async audit(id: string, actor: string) {
    const r = this.host(id)
    this.actor(actor)
    return this.hostedView(r, this.requireMember(r, this.node, actor))
  }
  async setQuota(id: string, bytes: number) {
    requireRoom(Number.isSafeInteger(bytes) && bytes >= 0, 'invalid_quota')
    await this.locked(id, async () => {
      const r = this.host(id)
      r.quota_bytes = bytes
      await this.persistSpaceState(HOST + id, r, [])
      this.hosted.set(id, r)
    })
  }
  async retire(id: string) {
    const room = await this.locked(id, async () => {
      const r = this.host(id)
      requireRoom(!r.deleted, 'room_deleted')
      requireRoom(!r.migration, 'room_migrated')
      requireRoom(!r.migration_pending, 'migration_pending')
      if (r.eviction_at === undefined) {
        r.eviction_at = this.now() + 7 * DAY
        r.room_state_version++
        addEvent(r, { event_type: 'member_changed' }, this.now())
        await this.save(r)
      }
      return r
    })
    const owner = this.activeMembers(room).find((m) => m.member_id === room.owner_member_id)
    if (owner?.node_id === this.node) {
      await this.publishHostedEviction(room)
    } else if (owner) {
      await this.deliver([owner.node_id], 'peer.room.event', {
        room_id: id,
        event_seq: room.latest_event_seq,
        event_type: 'member_changed',
        actor: owner.actor,
        view: this.hostedView(room, owner, false),
      })
    }
    return room.eviction_at!
  }
  /** Return a manifest only for an active hosted message and an eligible authenticated reader. */
  hostedAttachment(
    roomId: string,
    attachmentId: string,
    requesterNodeId: string,
  ): ImAttachmentManifest | undefined {
    const room = this.hosted.get(roomId)
    if (!room || room.deleted || room.migration) return undefined
    const readers = this.activeMembers(room).filter((member) => member.node_id === requesterNodeId)
    for (const message of room.messages) {
      if (
        message.recalled_at ||
        !readers.some((reader) => reader.history_visible_from_seq <= message.seq)
      )
        continue
      const manifest = message.attachments.find(
        (entry): entry is ImAttachmentManifest =>
          isImAttachmentManifest(entry) &&
          entry.attachment_id === attachmentId &&
          entry.room_id === roomId &&
          entry.target_node_id === this.node &&
          entry.source_node_id === message.speaker_node_id,
      )
      if (manifest) return structuredClone(manifest)
    }
    return undefined
  }

  /** Locate an imported predecessor. A retired host can only do this for its signed successor. */
  migrationSource(
    roomId: string,
    attachmentId?: string,
    migrationRecipient?: string,
  ): PeerMigrationNotice | undefined {
    const room = this.hosted.get(roomId)
    const notice = room?.migration_imported
    if (
      !room ||
      room.deleted ||
      (room.migration &&
        (!attachmentId ||
          !migrationRecipient ||
          room.migration.new_host.node_id !== migrationRecipient ||
          !this.migrationAttachment(attachmentId, migrationRecipient))) ||
      !notice ||
      notice.new_room_id !== roomId ||
      notice.new_host.node_id !== this.node
    )
      return undefined
    if (
      attachmentId !== undefined &&
      !room.messages.some(
        (message) =>
          !message.recalled_at &&
          message.seq <= notice.migrated_at_seq &&
          message.attachments.some(
            (entry) =>
              isImAttachmentManifest(entry) &&
              entry.attachment_id === attachmentId &&
              entry.room_id === roomId &&
              entry.target_node_id === this.node &&
              entry.source_node_id === message.speaker_node_id,
          ),
      )
    )
      return undefined
    return structuredClone(notice)
  }

  /** Resolve a single active import only for one of its current members. */
  migrationDiscoveryRoom(oldRoom: string, oldHost: string, origin: string, actor: string) {
    let match: RoomRecord | undefined
    for (const room of this.hosted.values()) {
      const notice = room.migration_imported
      if (
        room.deleted ||
        room.migration ||
        room.migration_pending ||
        notice?.old_room_id !== oldRoom ||
        notice.old_host_node_id !== oldHost ||
        notice.new_room_id !== room.room_id ||
        notice.new_host.node_id !== this.node
      )
        continue
      if (match) return undefined
      match = room
    }
    if (
      !match ||
      !this.activeMembers(match).some((entry) => entry.node_id === origin && entry.actor === actor)
    )
      return undefined
    return match.room_id
  }

  /** Authorize a single predecessor hop for an exact migrated room and endpoint pair. */
  migrationRelayRoute(roomId: string, originNodeId: string, targetNodeId: string) {
    if (originNodeId === targetNodeId) return undefined
    const matches = (notice: PeerMigrationNotice, memberId: string) =>
      notice.relay_available_via_old_host &&
      notice.new_room_id === roomId &&
      ((originNodeId === notice.new_host.node_id && targetNodeId === memberId) ||
        (targetNodeId === notice.new_host.node_id && originNodeId === memberId))
    const route = (notice: PeerMigrationNotice) => ({
      oldHostNodeId: notice.old_host_node_id,
      newHostNodeId: notice.new_host.node_id,
    })
    const imported = this.hosted.get(roomId)
    const source = this.migrationSource(roomId)
    if (
      source &&
      imported?.allow_multi_hop &&
      this.activeMembers(imported).some((member) => matches(source, member.node_id))
    )
      return route(source)
    for (const retired of this.hosted.values()) {
      const notice = retired.migration
      if (
        !notice ||
        retired.deleted ||
        !retired.allow_multi_hop ||
        notice.old_host_node_id !== this.node
      )
        continue
      if (this.activeMembers(retired).some((member) => matches(notice, member.node_id)))
        return route(notice)
    }
    const routes = new Map<string, ReturnType<typeof route>>()
    const allowsView = (key: string) => {
      const view = this.views.get(key)
      return Boolean(
        view?.allow_multi_hop &&
        (view.space_access_expires_at === undefined || view.space_access_expires_at > this.now()),
      )
    }
    for (const [key, { notice }] of this.migrationRoutes) {
      if (matches(notice, this.node) && allowsView(key))
        routes.set(notice.old_host_node_id, route(notice))
    }
    for (const value of this.moved.values()) {
      if (value === true) continue
      const { notice, actor } = value
      if (
        matches(notice, this.node) &&
        allowsView(viewKey(notice.new_host.node_id, notice.new_room_id, actor))
      )
        routes.set(notice.old_host_node_id, route(notice))
    }
    if (routes.size === 1) return routes.values().next().value
    return undefined
  }

  /** Resolve only the opposite endpoint of an authorized migration route. */
  migrationRelayIdentity(
    roomId: string,
    originNodeId: string,
    targetNodeId: string,
  ): ImNodeIdentityPublic | undefined {
    if (!this.options.enableMigrationRelayIdentity) return undefined
    const route = this.migrationRelayRoute(roomId, originNodeId, targetNodeId)
    if (!route || route.oldHostNodeId === this.node) return undefined
    const counterpart =
      originNodeId === this.node
        ? targetNodeId
        : targetNodeId === this.node
          ? originNodeId
          : undefined
    if (!counterpart) return undefined
    if (this.node === route.newHostNodeId) {
      const room = this.hosted.get(roomId)
      if (!room) return undefined
      const members = this.activeMembers(room).filter(
        (member) => member.node_id === counterpart && member.identity?.node_id === counterpart,
      )
      const identity = members[0]?.identity
      if (
        !identity ||
        members.some(
          ({ identity: other }) =>
            other?.public_key !== identity.public_key ||
            other?.enc_public_key !== identity.enc_public_key ||
            other?.enc_key_epoch !== identity.enc_key_epoch,
        )
      )
        return undefined
      return { ...structuredClone(identity), actors: members.map((member) => member.actor) }
    }
    const matches = (notice: PeerMigrationNotice) =>
      notice.relay_available_via_old_host &&
      notice.old_host_node_id === route.oldHostNodeId &&
      notice.new_host.node_id === counterpart &&
      notice.new_room_id === roomId
    for (const { notice } of this.migrationRoutes.values()) {
      if (matches(notice)) return structuredClone(notice.new_host)
    }
    for (const transition of this.moved.values()) {
      if (transition !== true && matches(transition.notice))
        return structuredClone(transition.notice.new_host)
    }
    return undefined
  }

  /** Recover an original hosted attachment for the exact signed migration destination. */
  migrationAttachment(
    attachmentId: string,
    destinationNodeId: string,
  ): ImAttachmentManifest | undefined {
    for (const room of this.hosted.values()) {
      const notice = room.migration
      if (
        !notice ||
        room.deleted ||
        notice.old_host_node_id !== this.node ||
        notice.old_room_id !== room.room_id ||
        notice.new_host.node_id !== destinationNodeId
      )
        continue
      for (const message of room.messages) {
        if (message.recalled_at || message.seq > notice.migrated_at_seq) continue
        const manifest = message.attachments.find(
          (entry): entry is ImAttachmentManifest =>
            isImAttachmentManifest(entry) &&
            entry.attachment_id === attachmentId &&
            entry.room_id === room.room_id &&
            entry.target_node_id === this.node &&
            entry.source_node_id === message.speaker_node_id,
        )
        if (manifest) return structuredClone(manifest)
      }
    }
    return undefined
  }

  async authorizeActor(id: string, node: string, actor: string) {
    const room = this.hosted.get(id)
    return (
      !!room &&
      !room.deleted &&
      !room.migration &&
      this.activeMembers(room).some((m) => m.node_id === node && m.actor === actor)
    )
  }
  async roomUploadLimit(id: string, node: string, actor: string) {
    const r = this.hosted.get(id)
    return r &&
      !r.deleted &&
      !r.migration &&
      !r.migration_pending &&
      !roomArchived(r, this.now()) &&
      r.kind !== 'space' &&
      this.activeMembers(r).some(
        (m) =>
          m.node_id === node &&
          m.actor === actor &&
          (r.post_policy === 'all' || m.role !== 'member' || r.allow_comments),
      )
      ? r.max_attachment_bytes
      : undefined
  }
  allowsHostedMemberDm(
    id: string,
    fromNode: string,
    fromActor: string,
    toNode: string,
    toActor: string,
  ) {
    const room = this.hosted.get(id)
    if (!room || room.kind === 'space' || !room.allow_member_dm) return false
    if (room.deleted || room.migration || room.migration_pending || roomArchived(room, this.now()))
      return false
    const members = this.activeMembers(room)
    return (
      members.some((member) => member.node_id === fromNode && member.actor === fromActor) &&
      members.some((member) => member.node_id === toNode && member.actor === toActor)
    )
  }

  memberDmRoomView(
    id: string,
    from: string,
    to: string,
    fromActor: string,
    toActor: string,
    hostNodeId?: string,
  ): RoomView | undefined {
    const localActor = to === this.node ? toActor : from === this.node ? fromActor : undefined
    if (!localActor || !this.actors.includes(localActor)) return undefined
    const now = this.now()
    const matchesParticipants = (view: RoomView) =>
      view.room_id === id &&
      view.kind !== 'space' &&
      view.actor === localActor &&
      (view.space_access_expires_at === undefined || view.space_access_expires_at > now) &&
      view.members.some((member) => member.node_id === from && member.actor === fromActor) &&
      view.members.some((member) => member.node_id === to && member.actor === toActor)
    const permitsDm = (view: RoomView) =>
      view.allow_member_dm &&
      !view.archived &&
      (view.eviction_at === undefined || view.eviction_at > now)
    if (hostNodeId !== undefined) {
      const view = this.peek(id, hostNodeId, localActor)
      return view && matchesParticipants(view) && permitsDm(view) ? view : undefined
    }
    // Older peers omit the Host. Accept only when both endpoints identify a
    // single room, counting eligible rooms even when their member DMs are off.
    const local = this.peek(id, this.node, localActor)
    const matches = [...this.views.values()].filter(matchesParticipants)
    if (local && matchesParticipants(local)) matches.push(local)
    const view = matches.length === 1 ? matches[0] : undefined
    return view && permitsDm(view) ? structuredClone(view) : undefined
  }

  async authorizeMemberDm(
    id: string,
    from: string,
    to: string,
    fromActor: string,
    toActor: string,
    hostNodeId?: string,
  ) {
    return Boolean(this.memberDmRoomView(id, from, to, fromActor, toActor, hostNodeId))
  }
  private async createHosted(input: CreateActorRoom) {
    requireRoom(this.options.identity.capabilities.host, 'host_disabled')
    const r = newRoom(input, this.node, this.now())
    await this.locked(r.room_id, async () => {
      requireRoom(!this.hosted.has(r.room_id), 'room_exists')
      r.members[0]!.identity =
        r.members[0]!.node_id === this.node
          ? publicImIdentity(this.options.identity)
          : await this.options.resolvePeer?.(r.members[0]!.node_id)
      if (this.managedChild(r)) {
        requireRoom(
          this.eligibleSpaceMembers(r)?.some((entry) => entry.member_id === r.owner_member_id),
          'space_access_denied',
        )
        if (this.projectSpaceMembership(r))
          addEvent(r, { event_type: 'member_changed' }, this.now())
      }
      await this.save(r)
    })
    if (this.managedChild(r)) await this.snapshots(r, [])
    return r
  }
  /**
   * Host-side half of the remote `room.create` primitive: a paired requester
   * asks this node to host a room that the requester owns. Only resolvable
   * (paired/known) peers may squat a hosted room id; the requester keeps full
   * ownership while this node only provides sequencing, storage and fan-out.
   */
  private async createRemoteHosted(from: string, req: PeerRoomActionPayload): Promise<RoomView> {
    requireRoom(this.options.identity.capabilities.host, 'host_disabled')
    const params = (req.params ?? {}) as Record<string, unknown>
    const kind = ['space', 'group', 'channel', 'voice'].includes(String(params['kind']))
      ? (String(params['kind']) as CreateActorRoom['kind'])
      : 'group'
    const name = String(params['name'] ?? '').trim()
    requireRoom(name.length > 0 && name.length <= 120, 'invalid_params')
    const actor = validActor(req.actor)
    const room_id = roomId(req.room_id)
    const identity = (await this.options.resolvePeer?.(from)) as ImNodeIdentityPublic | undefined
    requireRoom(Boolean(identity), 'not_room_member')
    return await this.locked(room_id, async () => {
      requireRoom(!this.hosted.has(room_id), 'room_exists')
      const r = newRoom(
        { room_id, kind, name, actor, owner_node_id: from, owner_actor: actor },
        this.node,
        this.now(),
      )
      r.members[0]!.identity = await validateImNodeIdentityPublic(identity!)
      await this.save(r)
      return viewOf(r, r.members[0]!)
    })
  }
  async create(input: CreateActorRoom): Promise<RoomView> {
    this.actor(input.actor)
    const r = await this.createHosted(input)
    return viewOf(r, r.members[0]!)
  }
  /**
   * Requester-side half of remote `room.create`: ask a peer host to host a
   * room owned by the calling actor, then materialize the local member view
   * from the owner snapshot carried in the ack. The result is the final
   * RoomData (`status: 'accepted'` plus `room_snapshot`/`room_id`).
   */
  async createOnRemote(
    input: {
      room_id?: string
      kind: CreateActorRoom['kind']
      name: string
      actor: string
      host_node_id: string
    },
    waitMs = 2000,
  ): Promise<RoomData> {
    this.actor(input.actor)
    requireRoom(input.host_node_id !== this.node, 'wrong_host')
    requireRoom(IM_NODE_ID_PATTERN.test(input.host_node_id), 'invalid_node_id')
    requireRoom(input.name.trim().length > 0, 'invalid_params')
    const id = randomUUID()
    const room_id = roomId(input.room_id || randomUUID())
    const op = this.operation(
      'peer.room.action',
      id,
      input.host_node_id,
      room_id,
      input.actor,
      {
        action_id: id,
        room_id,
        host_node_id: input.host_node_id,
        actor: input.actor,
        action: 'room.create',
        params: { kind: input.kind, name: input.name.trim() },
      },
      false,
    )
    const result = await this.submit(op, waitMs)
    const ackResult = (result as Record<string, unknown>)?.['result'] as
      Record<string, unknown> | undefined
    const snapshot = ackResult?.['room_snapshot']
    if (result.status === 'accepted' && snapshot)
      await this.acceptView(input.host_node_id, input.actor, snapshot as RoomData, 'joined')
    return result
  }
  private async submit(op: Operation, waitMs: number): Promise<RoomData> {
    requireRoom(!this.pending.has(op.id), 'operation_pending')
    this.pending.set(op.id, op)
    if (!op.readonly) await this.options.storage.set(PENDING + op.id, op)
    const fallback = op.readonly
      ? { status: 'rejected', error_code: 'upstream_unreachable', cached: this.cachedRead(op) }
      : {
          status: op.type === 'peer.room.invite_response' ? 'pending_join' : 'pending',
          ...tracking(op),
        }
    return new Promise<RoomData>((resolve) => {
      const timer = setTimeout(
        () => {
          this.waiters.delete(op.id)
          const pending = this.pending.get(op.id)
          if (pending) pending.async = true
          if (op.readonly && pending === op) this.pending.delete(op.id)
          resolve(fallback)
        },
        Math.max(0, Math.min(60000, waitMs)),
      )
      this.waiters.set(op.id, (r) => {
        clearTimeout(timer)
        resolve(r)
      })
      void this.dispatch(op).catch(() => {
        if (op.readonly) void this.finish(op, fallback)
      })
    })
  }
  private async dispatch(op: Operation) {
    if (this.pending.get(op.id) !== op || this.busy.has(op.id)) return
    this.busy.add(op.id)
    try {
      await this.deliver(
        [op.host],
        op.type,
        op.payload,
        op.readonly &&
          (op.type === 'peer.room.action' ||
            (op.type === 'peer.room.sync_request' && Boolean(this.options.sendTransient))),
      )
    } finally {
      this.busy.delete(op.id)
      const current = this.pending.get(op.id)
      if (current && current !== op && current.type === 'peer.room.post')
        void this.dispatch(current).catch(() => undefined)
    }
  }
  private async redirectPost(op: Operation, notice: PeerMigrationNotice) {
    const host = notice.new_host.node_id
    const room = notice.new_room_id
    const key = viewKey(op.host, op.room, op.actor)
    const redirected = await this.locked(PENDING + op.id, async () => {
      if (this.pending.get(op.id) !== op || op.expires <= this.now()) return
      const moved = this.moved.get(key)
      if (
        !moved ||
        moved === true ||
        moved.notice.old_host_signature !== notice.old_host_signature ||
        !this.peek(room, host, op.actor)
      )
        return
      const input = op.payload as unknown as PeerRoomPostPayload
      const payload: PeerRoomPostPayload = {
        client_msg_id: op.id,
        speaker_actor: op.actor,
        speaker_name: input.speaker_name,
        content: input.content,
        room_id: room,
        host_node_id: host,
        migration_signature: notice.old_host_signature,
        ...(input.extra ? { extra: input.extra } : {}),
      }
      const next: Operation = {
        ...op,
        host,
        room,
        payload: { ...payload },
        next: this.now() + 1000,
      }
      await this.options.storage.set(PENDING + op.id, next)
      next.async = op.async
      this.pending.set(op.id, next)
      return next
    })
    if (redirected) await this.dispatch(redirected)
  }
  private async finish(op: Operation, result: RoomData) {
    const final = { ...tracking(op), ...result }
    const finished = await this.locked(PENDING + op.id, async () => {
      if (this.pending.get(op.id) !== op) return false
      if (!op.readonly) await this.options.storage.delete(PENDING + op.id)
      this.pending.delete(op.id)
      this.waiters.get(op.id)?.(final)
      this.waiters.delete(op.id)
      return true
    })
    if (finished && !op.readonly)
      await this.emit('room.result', op.room, {
        ...final,
        actor: op.actor,
        action: op.payload.action,
        host_node_id: op.host,
        async: op.async,
      })
  }
  private operation(
    type: Operation['type'],
    id: string,
    host: string,
    room: string,
    actor: string,
    payload: RoomData,
    readonly = false,
  ): Operation {
    this.actor(actor)
    requireRoom(IM_NODE_ID_PATTERN.test(host), 'invalid_node_id')
    roomId(room)
    return {
      type,
      id,
      host,
      room,
      actor,
      payload,
      readonly,
      async: false,
      expires: this.now() + (type === 'peer.room.post' ? 600000 : DAY),
      next: this.now() + 1000,
    }
  }
  async post(
    input: Omit<PeerRoomPostPayload, 'client_msg_id'> & {
      client_msg_id?: string
      mention_all?: boolean
    },
    waitMs = 2000,
  ) {
    const id = input.client_msg_id ?? randomUUID()
    return this.submit(
      this.operation('peer.room.post', id, input.host_node_id, input.room_id, input.speaker_actor, {
        ...input,
        client_msg_id: id,
      }),
      waitMs,
    )
  }
  private receiptMembers(view: RoomView): readonly ActorMember[] | undefined {
    if (view.members_visible || view.role !== 'member') return view.members
    const room = view.host_node_id === this.node && this.hosted.get(view.room_id)
    return room ? this.activeMembers(room) : undefined
  }

  private cachedRead(op: Operation) {
    const v = this.peek(op.room, op.host, op.actor)
    if (!v || op.type !== 'peer.room.action') return undefined
    const action = String(op.payload.action)
    const receiptMembers = action === 'read_receipts' ? this.receiptMembers(v) : undefined
    if (action === 'read_receipts' && !receiptMembers) return undefined
    return readRoom(v, action, op.payload.params as RoomData, receiptMembers)
  }
  async action(
    input: Omit<PeerRoomActionPayload, 'action_id'> & { action_id?: string },
    waitMs = 2000,
  ): Promise<RoomData> {
    const id = input.action_id ?? randomUUID(),
      read = readActions.has(input.action)
    const op = this.operation(
      'peer.room.action',
      id,
      input.host_node_id,
      input.room_id,
      input.actor,
      { ...input, action_id: id },
      read,
    )
    if (input.action === 'room.sync' && input.host_node_id !== this.node)
      return this.sync(input.room_id, input.host_node_id, input.actor, waitMs)
    if (read && input.params.remote !== true) {
      const cached = this.cachedRead(op)
      if (cached) return { status: 'accepted', action_id: id, ...cached }
      // A member's cached view has no silent members when the roster is hidden.
      // Only the Host can compute the receipt totals for that view.
      if (input.action !== 'read_receipts' || !this.peek(op.room, op.host, op.actor))
        return { status: 'rejected', error_code: 'not_room_member' }
    }
    return this.submit(op, waitMs)
  }
  async sync(room: string, host: string, actor: string, waitMs = 2000) {
    const v = this.peek(room, host, actor)
    requireRoom(v, 'not_room_member')
    return this.syncPage(room, host, actor, v, waitMs)
  }
  /** Recover through an explicitly paired destination when the old host is unreachable. */
  async recoverMigration(
    input: {
      old_room_id: string
      old_host_node_id: string
      new_room_id?: string
      new_host_node_id: string
      actor: string
    },
    waitMs = this.options.migrationTiming?.pageWaitMs ?? 5000,
  ): Promise<RoomData> {
    const budget = this.options.migrationTiming?.recoveryBudgetMs
    const deadline = budget === undefined ? undefined : performance.now() + budget
    const actor = input.actor
    this.actor(actor)
    const oldRoom = roomId(input.old_room_id)
    const discover = input.new_room_id === undefined
    const newRoom = discover ? oldRoom : roomId(input.new_room_id)
    const oldHost = input.old_host_node_id
    const newHost = input.new_host_node_id
    requireRoom(oldHost !== newHost && newHost !== this.node && oldHost !== this.node, 'wrong_host')
    requireRoom(this.peek(oldRoom, oldHost, actor), 'not_room_member')
    requireRoom(
      (await this.options.resolveMigrationRecoveryPeer?.(oldHost))?.node_id === oldHost,
      'unknown_old_host',
    )
    requireRoom(
      (await this.options.resolveMigrationRecoveryPeer?.(newHost))?.node_id === newHost,
      'unknown_new_host',
    )
    const id = randomUUID()
    const source = { room_id: oldRoom, host_node_id: oldHost }
    const op = this.operation(
      'peer.room.sync_request',
      id,
      newHost,
      newRoom,
      actor,
      {
        sync_id: id,
        room_id: newRoom,
        host_node_id: newHost,
        actor,
        cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
        migration_from: source,
        ...(discover ? { discover_migration: true } : {}),
      },
      true,
    )
    const recovery: NonNullable<Operation['recovery']> = {
      source,
      ...(discover ? { discover: true } : {}),
    }
    op.recovery = recovery
    const result = await this.submit(
      op,
      Math.min(waitMs, (deadline ?? Infinity) - performance.now()),
    )
    if (!recovery.notice || result.status !== 'accepted') return result
    return this.followMigration(recovery.notice, actor, true, deadline)
  }
  private async syncPage(
    room: string,
    host: string,
    actor: string,
    view: RoomView | undefined,
    waitMs: number,
    migration?: MigrationSync,
  ) {
    const id = randomUUID()
    const op = this.operation(
      'peer.room.sync_request',
      id,
      host,
      room,
      actor,
      {
        sync_id: id,
        room_id: room,
        host_node_id: host,
        actor,
        cursor: {
          after_seq: view?.sync_after_seq ?? 0,
          after_event_seq: view?.sync_after_event_seq ?? 0,
          room_state_version: view?.room_state_version ?? 0,
        },
        limit: 100,
        ...(migration ? { migration_signature: migration.notice.old_host_signature } : {}),
      },
      true,
    )
    op.migration = migration
    return this.submit(op, waitMs)
  }
  private async verifyRecoveryPeers(notice: PeerMigrationNotice) {
    const lookup = this.options.resolveMigrationRecoveryPeer
    const oldHost = await lookup?.(notice.old_host_node_id)
    const newHost = await lookup?.(notice.new_host.node_id)
    return Boolean(
      oldHost?.node_id === notice.old_host_node_id &&
      newHost?.node_id === notice.new_host.node_id &&
      newHost.public_key === notice.new_host.public_key &&
      newHost.enc_public_key === notice.new_host.enc_public_key &&
      newHost.enc_key_epoch === notice.new_host.enc_key_epoch &&
      (await verifyMigrationNotice(notice, oldHost)),
    )
  }
  private async followMigration(
    notice: PeerMigrationNotice,
    actor: string,
    recovery = false,
    deadline?: number,
  ): Promise<RoomData> {
    const from = notice.old_host_node_id
    const to = notice.new_host.node_id
    const oldRoom = notice.old_room_id
    const newRoom = notice.new_room_id
    const key = viewKey(from, oldRoom, actor)
    const localSource = () => {
      if (from !== this.node) return this.peek(oldRoom, from, actor)
      const room = this.hosted.get(oldRoom)
      if (!room || room.migration?.old_host_signature !== notice.old_host_signature) return
      const member = this.activeMembers(room).find(
        (entry) => entry.node_id === from && entry.actor === actor,
      )
      return member && this.hostedView(room, member, false)
    }
    requireRoom(from !== to && localSource(), 'not_room_member')
    const peer = recovery
      ? await this.options.resolveMigrationRecoveryPeer?.(to)
      : await this.options.resolvePeer?.(to)
    const canFollowViaSource =
      !recovery && Boolean(localSource()?.allow_multi_hop) && notice.relay_available_via_old_host
    requireRoom(
      peer
        ? peer.node_id === to &&
            peer.public_key === notice.new_host.public_key &&
            peer.enc_public_key === notice.new_host.enc_public_key &&
            peer.enc_key_epoch === notice.new_host.enc_key_epoch
        : this.options.enableMigrationRelayIdentity && canFollowViaSource,
      'unknown_new_host',
    )
    if (recovery) requireRoom(await this.verifyRecoveryPeers(notice), 'invalid_migration_signature')
    if (canFollowViaSource) this.migrationRoutes.set(key, { notice, actor })
    const migration: MigrationSync = { notice }
    const pageWaitMs = this.options.migrationTiming?.pageWaitMs ?? 2000
    for (;;) {
      const waitMs = Math.min(pageWaitMs, (deadline ?? Infinity) - performance.now())
      if (waitMs <= 0) return { status: 'rejected', error_code: 'upstream_unreachable' }
      const before = migration.view?.sync_after_seq ?? 0
      const page = await this.syncPage(newRoom, to, actor, migration.view, waitMs, migration)
      if (page.status !== 'accepted') return page
      const v = migration.view
      requireRoom(v && migration.through !== undefined, 'invalid_snapshot')
      if (v.sync_after_seq >= migration.through) break
      requireRoom(page.has_more && v.sync_after_seq > before, 'invalid_snapshot')
    }
    if (recovery) requireRoom(await this.verifyRecoveryPeers(notice), 'invalid_migration_signature')
    await this.locked(VIEW + key, async () => {
      requireRoom(localSource(), 'not_room_member')
      // Persist the destination first. A restart between writes still leaves the old view available.
      await this.saveView(migration.view!, true)
      requireRoom(this.peek(newRoom, to, actor), 'not_room_member')
      const transition = { notice, actor }
      await this.options.storage.set(MOVED + key, transition)
      this.moved.set(key, transition)
      await this.finishSpaceAccessStaging(VIEW + key)
      this.views.delete(key)
      await this.options.storage.delete(VIEW + key)
    })
    await this.emit('room.migrated', oldRoom, { notice, actor })
    return { status: 'accepted', room_id: newRoom, host_node_id: to }
  }
  private async snapshots(r: RoomRecord, previous: ActorMember[], removals?: PolicyRemovals) {
    if (r.kind === 'space') await this.publishSpaceAccessNotices()
    await this.publishHostedEviction(r)
    const members = this.activeMembers(r)
    for (const m of previous.filter((old) => !members.some((m) => m.member_id === old.member_id))) {
      const current = this.hosted.get(r.room_id)
      if (
        m.node_id !== this.node &&
        current &&
        !this.activeMembers(current).some((entry) => entry.member_id === m.member_id)
      )
        await this.deliver([m.node_id], 'peer.room.event', {
          room_id: r.room_id,
          event_seq: r.latest_event_seq,
          event_type: 'member_changed',
          actor: m.actor,
          removed: true,
          room_state_version: r.room_state_version,
          ...(removals?.memberIds.has(m.member_id)
            ? { space_policy_removal: removals.parent }
            : {}),
        })
    }
    for (const m of members) {
      const current = this.hosted.get(r.room_id)
      if (
        m.node_id === this.node ||
        !current ||
        current.room_state_version > r.room_state_version ||
        !this.activeMembers(current).some((entry) => entry.member_id === m.member_id)
      )
        continue
      const view = this.hostedView(r, m, false)
      await this.deliver([m.node_id], 'peer.room.event', {
        room_id: r.room_id,
        event_seq: r.latest_event_seq,
        event_type: 'member_changed',
        actor: m.actor,
        view,
      })
      const latest = this.hosted.get(r.room_id)
      if (
        r.kind === 'space' &&
        latest?.room_state_version === r.room_state_version &&
        latest.members.some((entry) => entry.member_id === m.member_id)
      )
        await this.deliver([m.node_id], 'peer.space.view', {
          space_id: r.room_id,
          actor: m.actor,
          host_node_id: this.node,
          space_state_version: r.room_state_version,
          members_visible: r.members_visible,
          tags: r.tags,
          self_tag_ids: m.tag_ids,
          visible_rooms: view.visible_rooms,
        })
    }
  }
  private prepareView(
    from: string,
    actor: string,
    data: RoomData,
    mode: 'joined' | 'update' | 'migration',
    staged?: RoomView,
  ) {
    const v = data as unknown as StoredSpaceState<RoomView>
    delete v.pending_space_access_notices
    requireRoom(
      this.actors.includes(actor) &&
        v.host_node_id === from &&
        v.actor === actor &&
        v.room_id === roomId(v.room_id) &&
        Array.isArray(v.members) &&
        Array.isArray(v.visible_rooms) &&
        v.members.some((m) => m.actor === actor && m.node_id === this.node) &&
        Number.isSafeInteger(v.room_state_version) &&
        Number.isSafeInteger(v.history_visible_from_seq),
      'invalid_snapshot',
    )
    const key = viewKey(from, v.room_id, actor)
    if (
      from === this.node ||
      this.moved.has(key) ||
      v.room_state_version <= (this.removed.get(key) ?? 0)
    )
      return
    const old = mode === 'migration' ? staged : this.views.get(key)
    const leased = v.space_access_expires_at !== undefined
    if (leased)
      requireRoom(
        Number.isSafeInteger(v.space_access_expires_at) &&
          v.space_access_expires_at! > this.now() &&
          v.space_access_expires_at! <= this.now() + SPACE_LEASE_MS + SPACE_CLOCK_SKEW_MS &&
          v.parent_space?.host_node_id !== from,
        'invalid_space_policy',
      )
    if (!old && mode === 'update' && !leased) {
      const parent =
        v.parent_space && this.peek(v.parent_space.room_id, v.parent_space.host_node_id, actor)
      requireRoom(
        parent?.visible_rooms.some((c) => c.room_id === v.room_id && c.host_node_id === from),
        'not_room_member',
      )
    }
    if (old && old.room_state_version > v.room_state_version) return
    if (
      v.role !== 'owner' ||
      v.owner_member_id !== memberId(actor, this.node) ||
      !Number.isSafeInteger(v.eviction_at) ||
      v.eviction_at! <= 0
    )
      delete v.eviction_at
    if (v.archived !== true) delete v.archived
    const rejection = v.migration_rejection
    if (
      v.role !== 'owner' ||
      v.owner_member_id !== memberId(actor, this.node) ||
      !rejection ||
      !isMigrationRejection(rejection) ||
      !Number.isSafeInteger(rejection.rejected_at) ||
      rejection.rejected_at <= 0
    )
      delete v.migration_rejection
    else {
      const {
        migration_signature,
        migration_version,
        new_room_id,
        new_host_node_id,
        error_code,
        rejected_at,
      } = rejection
      v.migration_rejection = {
        migration_signature,
        migration_version,
        new_room_id,
        new_host_node_id,
        error_code,
        rejected_at,
      }
    }
    const same = old && mode !== 'joined'
    v.messages = same ? old.messages.filter((m) => m.seq >= v.history_visible_from_seq) : []
    v.sync_after_seq = same
      ? Math.max(old.sync_after_seq, v.history_visible_from_seq - 1)
      : v.history_visible_from_seq - 1
    v.sync_after_event_seq = same ? old.sync_after_event_seq : 0
    return v
  }
  private async acceptView(
    from: string,
    actor: string,
    data: RoomData,
    mode: 'joined' | 'update' = 'update',
  ) {
    const v = this.prepareView(from, actor, data, mode)
    if (!v) return
    for (const m of v.members) {
      if (m.identity && m.node_id !== this.node && m.identity.node_id === m.node_id)
        await this.options.rememberPeer?.(await validateImNodeIdentityPublic(m.identity), from)
    }
    await this.saveView(v, true, mode === 'update')
  }
  private async broadcastMessage(room: RoomRecord, message: RoomMessage) {
    for (const recipient of this.activeMembers(room)) {
      // A Space action can revoke a grant while a preceding recipient is being sent a message.
      const current = this.hosted.get(room.room_id)
      const member =
        current &&
        !current.deleted &&
        !current.migration &&
        this.activeMembers(current).find((entry) => entry.member_id === recipient.member_id)
      if (!member || member.node_id === this.node || message.seq < member.history_visible_from_seq)
        continue
      const node = member.node_id
      await this.deliver([node], 'peer.room.message', {
        room_id: room.room_id,
        host_node_id: this.node,
        room_state_version: room.room_state_version,
        message,
        mentions: message.mentions,
        actor: member.actor,
        ...(message.speaker_node_id === node
          ? {
              piggyback_ack: {
                client_msg_id: message.client_msg_id,
                speaker_node_id: message.speaker_node_id,
                seq: message.seq,
              },
            }
          : {}),
      } as unknown as PeerRoomMessagePayload)
    }
  }
  private async importMigration(from: string, req: PeerRoomActionPayload) {
    requireRoom(
      req.action === 'room.migration.import' && req.host_node_id === this.node,
      'wrong_host',
    )
    const notice = req.params.notice as PeerMigrationNotice,
      snapshot = req.params.snapshot as RoomRecord,
      trusted = await this.options.resolvePeer?.(from)
    requireRoom(
      trusted && trusted.node_id === from && (await verifyMigrationNotice(notice, trusted)),
      'invalid_migration_signature',
    )
    requireRoom(
      notice.old_host_node_id === from &&
        notice.new_host.node_id === this.node &&
        notice.new_room_id === req.room_id,
      'wrong_migration_target',
    )
    requireRoom(
      snapshot &&
        snapshot.room_id === notice.old_room_id &&
        snapshot.host_node_id === from &&
        snapshot.migration_pending?.migration_version === notice.migration_version &&
        snapshot.migration_pending?.old_host_signature === notice.old_host_signature,
      'invalid_migration_snapshot',
    )
    requireRoom(
      Array.isArray(snapshot.members) &&
        Array.isArray(snapshot.children) &&
        Array.isArray(snapshot.messages) &&
        Array.isArray(snapshot.events) &&
        Number.isSafeInteger(snapshot.latest_seq) &&
        snapshot.latest_seq >= 0 &&
        snapshot.room_id === roomId(snapshot.room_id),
      'invalid_migration_snapshot',
    )
    requireRoom(
      snapshot.members.every(
        (m) =>
          IM_NODE_ID_PATTERN.test(m.node_id) &&
          m.member_id === memberId(validActor(m.actor), m.node_id) &&
          Number.isSafeInteger(m.history_visible_from_seq) &&
          m.history_visible_from_seq >= 1 &&
          m.history_visible_from_seq <= snapshot.latest_seq + 1,
      ),
      'invalid_migration_snapshot',
    )
    requireMigratableTopology(snapshot, this.node)
    const refusalKey = `${MIGRATION_NO_IMPORT}${from}/${req.room_id}/${notice.old_host_signature}`
    const imported = await this.locked(req.room_id, async () => {
      const existing = this.hosted.get(req.room_id)
      if (existing?.migration_imported?.old_host_signature === notice.old_host_signature)
        return existing
      if (await this.options.storage.get(refusalKey)) return
      if (existing) {
        // Only the persisted collision decision can authorize the source to resume writes.
        await this.options.storage.set(refusalKey, true)
        return
      }
      const sourceOwner = snapshot.members.find((m) => m.member_id === snapshot.owner_member_id)
      requireRoom(sourceOwner, 'invalid_owner')
      // Only a local Owner transfer moves the source node's actor identities.
      const remapSourceActors = sourceOwner.node_id === from
      // A destination actor may already belong to the room. Preserve that actor's
      // membership and history boundary when the old host's actor maps to it.
      const destinationMembers = new Set(
        snapshot.members.filter((m) => m.node_id === this.node).map((m) => m.member_id),
      )
      const members = await Promise.all(
        snapshot.members.flatMap((m) => {
          if (!remapSourceActors || m.node_id !== from) {
            return [
              (async () => {
                if (!m.identity || !this.options.enableMigrationRelayIdentity) return m
                const identity = await validateImNodeIdentityPublic(m.identity)
                requireRoom(identity.node_id === m.node_id, 'invalid_migration_snapshot')
                return { ...m, identity }
              })(),
            ]
          }
          const member_id = memberId(m.actor, this.node)
          if (destinationMembers.has(member_id)) return []
          return [
            Promise.resolve({
              ...m,
              node_id: this.node,
              member_id,
              identity: publicImIdentity(this.options.identity),
            }),
          ]
        }),
      )
      const ownerNode = sourceOwner.node_id === from ? this.node : sourceOwner.node_id
      if (sourceOwner.node_id === from)
        requireRoom(this.actors.includes(sourceOwner.actor), 'unknown_local_actor')
      const owner = members.find((m) => m.actor === sourceOwner.actor && m.node_id === ownerNode)
      requireRoom(owner, 'invalid_owner')
      owner.role = 'owner'
      const remapMemberId = (id: string) => {
        const m = snapshot.members.find((x) => x.member_id === id)
        return remapSourceActors && m?.node_id === from ? memberId(m.actor, this.node) : id
      }
      const room: RoomRecord = {
        ...structuredClone(snapshot),
        room_id: req.room_id,
        host_node_id: this.node,
        members,
        owner_member_id: owner.member_id,
        children: snapshot.children.map((c) => ({
          ...c,
          ...(c.host_node_id === from ? { host_node_id: this.node } : {}),
        })),
        ...(snapshot.parent_space?.host_node_id === from
          ? { parent_space: { ...snapshot.parent_space, host_node_id: this.node } }
          : {}),
        messages: snapshot.messages.map((m) => ({
          ...m,
          ...(remapSourceActors && m.speaker_node_id === from
            ? { speaker_node_id: this.node }
            : {}),
          attachments: m.attachments.map((entry) => {
            if (
              !this.options.rehomeMigrationAttachments ||
              !isImAttachmentManifest(entry) ||
              entry.room_id !== notice.old_room_id ||
              entry.target_node_id !== from ||
              entry.source_node_id !== m.speaker_node_id
            )
              return entry
            return {
              ...entry,
              room_id: req.room_id,
              target_node_id: this.node,
              source_node_id:
                remapSourceActors && m.speaker_node_id === from ? this.node : entry.source_node_id,
            }
          }),
          reactions: m.reactions.map((r) => ({ ...r, member_id: remapMemberId(r.member_id) })),
        })),
        invites: snapshot.invites.map((i) => ({ ...i, status: 'revoked' as const })),
        migration_imported: notice,
      }
      delete room.migration
      delete room.migration_pending
      delete room.migration_rejections
      delete room.eviction_at
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed', migration_imported: true }, this.now())
      await this.save(room)
      return room
    })
    if (!imported) {
      await this.deliver([from], 'peer.room.action_ack', {
        action_id: req.action_id,
        room_id: req.room_id,
        ok: false,
        error_code: 'migration_destination_conflict',
        result: {
          old_room_id: notice.old_room_id,
          migration_rejection: {
            migration_signature: notice.old_host_signature,
            migration_version: notice.migration_version,
            new_room_id: notice.new_room_id,
            new_host_node_id: this.node,
            error_code: 'migration_destination_conflict',
          } satisfies PeerMigrationRejection,
        },
      })
      return
    }
    await this.options.rememberPeer?.(trusted, from)
    for (const actor of this.actors) {
      if (imported.members.some((m) => m.node_id === this.node && m.actor === actor))
        await this.dropView(from, notice.old_room_id, actor)
    }
    // An imported snapshot is already durable. Member updates must not delay the
    // acknowledgement that lets the source Host finish the cutover.
    await this.deliver([from], 'peer.room.migration_ack', {
      old_room_id: notice.old_room_id,
      new_room_id: notice.new_room_id,
      migration_version: notice.migration_version,
      migration_signature: notice.old_host_signature,
      connected_mode: 'direct',
    })
    await this.snapshots(imported, []).catch(() => undefined)
    return imported
  }
  private async issueHostedInvite(
    r: RoomRecord,
    inviter: ActorMember,
    inviterNode: string,
    action: string,
    p: RoomData,
  ) {
    requireWritable(r, this.now())
    requireRoom(
      r.kind === 'space' ? action === 'space.issue_invite' : action === 'members.issue_invite',
      'wrong_room_kind',
    )
    requireRoom(inviter.role !== 'member' || r.invite_policy !== 'admins_only', 'forbidden')
    const target_node_id = String(p.target_node_id ?? '')
    requireRoom(IM_NODE_ID_PATTERN.test(target_node_id), 'invalid_node_id')
    const target_actor = validActor(p.target_actor)
    const eligible = this.eligibleSpaceMembers(r)
    requireRoom(
      !eligible ||
        eligible.some(
          (member) => member.node_id === target_node_id && member.actor === target_actor,
        ),
      'space_access_denied',
    )
    if (target_node_id === this.node)
      requireRoom(this.actors.includes(target_actor), 'unknown_target_actor')
    const mode = (p.mode ?? 'opt_in') as SignedInviteTicket['mode'],
      history_mode = (p.history_mode ?? 'all') as SignedInviteTicket['history_mode']
    requireRoom(mode === 'direct' || mode === 'opt_in', 'invalid_params')
    requireRoom(['since_joined', 'recent_20', 'all'].includes(history_mode), 'invalid_params')
    const floor =
      history_mode === 'since_joined'
        ? r.latest_seq + 1
        : history_mode === 'recent_20'
          ? Math.max(inviter.history_visible_from_seq, r.latest_seq - 19)
          : inviter.history_visible_from_seq
    const invite_id = String(p.invite_id ?? randomUUID())
    requireRoom(!r.invites.some((i) => i.ticket.invite_id === invite_id), 'invite_exists')
    const ttl = Math.min(DAY * 7, Math.max(1000, Number(p.expires_in_ms ?? DAY * 7)))
    requireRoom(Number.isFinite(ttl), 'invalid_params')
    const ticket = await signInviteTicket(
      {
        invite_id,
        room_id: r.room_id,
        room_name: r.name,
        room_kind: r.kind,
        host: publicImIdentity(this.options.identity),
        inviter_node_id: inviterNode,
        inviter_actor: inviter.actor,
        target_node_id,
        target_actor,
        mode,
        history_mode,
        issued_at: new Date(this.now()).toISOString(),
        expires_at: new Date(this.now() + ttl).toISOString(),
      },
      this.options.identity,
    )
    const note = typeof p.inviter_note === 'string' ? p.inviter_note : undefined
    r.invites.push({ ticket, floor, actor: inviter.actor, target_actor, status: 'pending' })
    r.room_state_version++
    addEvent(r, { event_type: 'member_changed' }, this.now())
    await this.save(r)
    return {
      result: {
        status: 'accepted',
        invite_id,
        ticket,
        room_id: r.room_id,
        host_node_id: this.node,
        room_name: r.name,
        expires_at: ticket.expires_at,
        autoJoined: false,
      },
      previous: [...r.members],
      delivery: { target_node_id, ticket, inviter_note: note },
    }
  }
  async receive(envelope: PeerEnvelope): Promise<boolean> {
    const p = envelope.payload as unknown as RoomData,
      from = envelope.from_node_id
    try {
      switch (envelope.type) {
        case 'peer.room.post': {
          const payload = p as unknown as PeerRoomPostPayload
          requireRoom(payload.host_node_id === this.node, 'wrong_host')
          const outcome = await this.locked(payload.room_id, async () => {
            const r = this.host(payload.room_id),
              m = this.requireMember(r, from, payload.speaker_actor)
            requireRoom(!r.deleted, 'room_deleted')
            if (payload.migration_signature !== undefined) {
              requireRoom(
                r.migration_imported?.old_host_signature === payload.migration_signature &&
                  isMigrationTextPost(payload),
                'invalid_migration_signature',
              )
            }
            const duplicate = r.messages.find(
              (x) =>
                x.client_msg_id === payload.client_msg_id &&
                x.speaker_node_id === from &&
                x.speaker_actor === payload.speaker_actor,
            )
            if (duplicate) return { room: r, message: duplicate, duplicate: true }
            if (r.migration) {
              requireRoom(
                payload.migration_signature === undefined && isMigrationTextPost(payload),
                'room_migrated',
              )
              return { notice: r.migration }
            }
            const previous = [...r.members]
            const acceptedPayload = {
              ...payload,
              extra: { ...(payload.extra ?? {}), auto_generated: true },
            }
            const message = appendMessage(r, m, acceptedPayload, this.now())
            r.room_state_version++
            addEvent(r, { event_type: 'member_changed', seq: message.seq }, this.now())
            await this.save(r)
            return { room: r, message, duplicate: false, previous }
          })
          if (outcome.notice) {
            await this.deliver([from], 'peer.room.migrated', {
              notice: outcome.notice,
              room_id: payload.room_id,
              actor: payload.speaker_actor,
              client_msg_id: payload.client_msg_id,
            })
            return true
          }
          if (outcome.previous) await this.snapshots(outcome.room, outcome.previous)
          await this.broadcastMessage(outcome.room, outcome.message)
          await this.deliver([from], 'peer.room.post_ack', {
            client_msg_id: payload.client_msg_id,
            room_id: payload.room_id,
            host_node_id: this.node,
            status: outcome.duplicate ? 'duplicate' : 'accepted',
            message_id: outcome.message.message_id,
            seq: outcome.message.seq,
            accepted_at: outcome.message.created_at,
          })
          await this.emit('room.message', payload.room_id, {
            actor: payload.speaker_actor,
            message: outcome.message,
            room: outcome.room.name,
          })
          return true
        }
        case 'peer.room.post_ack': {
          const op = this.pending.get(String(p.client_msg_id))
          if (
            p.host_node_id !== from ||
            !['accepted', 'duplicate', 'rejected'].includes(String(p.status)) ||
            typeof p.room_id !== 'string'
          )
            return false
          if (op?.type === 'peer.room.post') {
            if (op.host !== from || op.room !== p.room_id) return false
            await this.finish(op, {
              status: p.status,
              error_code: p.error_code,
              room_id: p.room_id,
              host_node_id: p.host_node_id,
              message_id: p.message_id,
              seq: p.seq,
              accepted_at: p.accepted_at,
            })
          }
          return true
        }
        case 'peer.room.message': {
          const actor = String(p.actor ?? ''),
            host = String(p.host_node_id ?? '')
          requireRoom(host === from, 'wrong_host')
          const v = this.peek(String(p.room_id), host, actor)
          if (!v) return false
          const message = p.message as unknown as RoomMessage
          requireRoom(
            messageValid(message) &&
              v.members.some(
                (m) => m.node_id === message.speaker_node_id && m.actor === message.speaker_actor,
              ) &&
              message.seq >= v.history_visible_from_seq,
            'invalid_message',
          )
          const added = mergeMessage(v, message)
          v.room_state_version = Math.max(v.room_state_version, Number(p.room_state_version) || 0)
          await this.saveView(v)
          if (added) await this.emit('room.message', v.room_id, { actor, message, room: v.name })
          return true
        }
        case 'peer.room.action': {
          const req = p as unknown as PeerRoomActionPayload
          requireRoom(req.host_node_id === this.node, 'wrong_host')
          if (req.action === 'room.migrate') {
            const result = await this.requestMigration(from, req)
            await this.deliver([from], 'peer.room.action_ack', {
              action_id: req.action_id,
              room_id: req.room_id,
              ok: true,
              result,
            })
            return true
          }
          if (req.action === 'room.migration.import') {
            const imported = await this.importMigration(from, req)
            if (!imported) return true
            await this.deliver([from], 'peer.room.action_ack', {
              action_id: req.action_id,
              room_id: req.room_id,
              ok: true,
              result: { room_id: imported.room_id, host_node_id: this.node },
            })
            return true
          }
          if (req.action === 'room.create') {
            // Remote creation: a paired node asks this host to host a room the
            // REQUESTER owns (Owner ≠ Host). The ack carries the owner view so
            // the requester can materialize its local room projection.
            const view = await this.createRemoteHosted(from, req)
            await this.deliver([from], 'peer.room.action_ack', {
              action_id: req.action_id,
              room_id: view.room_id,
              ok: true,
              result: { room_id: view.room_id, host_node_id: this.node, room_snapshot: view },
            })
            return true
          }
          if (req.action === 'room.space.policy') {
            const { change, receipt } = await this.applyRemoteSpacePolicy(from, req)
            await this.deliver([from], 'peer.room.action_ack', {
              action_id: req.action_id,
              room_id: req.room_id,
              ok: true,
              result: receipt,
            })
            if (change) await this.snapshots(change.room, change.previous, change.removals)
            return true
          }
          if (req.action === 'room.space.revoke') {
            // The deleted Space host is not required to be a room member.
            const change = await this.applyRemoteSpaceRevoke(from, req)
            await this.deliver([from], 'peer.room.action_ack', {
              action_id: req.action_id,
              room_id: req.room_id,
              ok: true,
              result: { binding_id: req.params.binding_id, unbound: true },
            })
            if (change) await this.snapshots(change.room, change.previous)
            return true
          }
          const outcome = await this.locked(req.room_id, async () => {
            const r = this.host(req.room_id),
              m = this.requireMember(r, from, req.actor),
              params = req.params
            if (req.action === 'room.space.bind' || req.action === 'room.space.unbind') {
              requireRoom(m.member_id === r.owner_member_id, 'forbidden')
              requireWritable(r, this.now())
              const previous = [...r.members]
              if (req.action === 'room.space.unbind') {
                requireRoom(r.space_access, 'invalid_space_binding')
                delete r.space_access
                delete r.parent_space
                r.members = r.members.filter((entry) => entry.member_id === r.owner_member_id)
              }
              const binding_id =
                req.action === 'room.space.bind' ? await this.bindRemoteSpace(r, params) : undefined
              r.room_state_version++
              addEvent(r, { event_type: 'member_changed' }, this.now())
              await this.save(r)
              return {
                ok: true,
                result: binding_id ? { binding_id } : { unbound: true },
                room: r,
                previous,
              }
            }
            if (req.action === 'space.room.manage' || req.action === 'space.room.management') {
              requireRoom(r.kind === 'space' && m.role !== 'member', 'forbidden')
              const child = r.children.find(
                (entry) =>
                  entry.room_id === params.room_id && entry.host_node_id === params.host_node_id,
              )
              requireRoom(child && child.host_node_id !== this.node, 'invalid_child')
              const key = managedLinkKey(child.host_node_id, child.room_id)
              const stateKey = `${r.room_id}/${key}`
              const binding = r.managed_links?.[key]
              if (req.action === 'space.room.management') {
                const ack = binding ? this.managedPolicyAcks.get(stateKey) : undefined
                const applied = Boolean(
                  ack?.acknowledged &&
                  ack.expires > this.now() &&
                  ack.version === r.room_state_version,
                )
                return {
                  ok: true,
                  result: {
                    managed: Boolean(binding),
                    applied,
                    ...(applied && ack ? { version: ack.version, expires_at: ack.expires } : {}),
                  },
                }
              }
              requireWritable(r, this.now())
              const next = params.binding_id
              requireRoom(
                next === null || (typeof next === 'string' && SPACE_BINDING_ID.test(next)),
                'invalid_space_binding',
              )
              r.managed_links ??= {}
              if (next === null) delete r.managed_links[key]
              else r.managed_links[key] = next as string
              if (binding && binding !== next) {
                const old = this.managedPolicyAcks.get(stateKey)
                if (old) this.managedPolicyActions.delete(old.actionId)
                this.managedPolicyAcks.delete(stateKey)
              }
              r.room_state_version++
              addEvent(r, { event_type: 'member_changed' }, this.now())
              await this.save(r)
              return { ok: true, result: { managed: next !== null }, room: r, previous: r.members }
            }
            if (r.space_access)
              requireRoom(
                ![
                  'room.leave',
                  'members.kick',
                  'room.transfer_owner',
                  'members.issue_invite',
                  'room.migrate',
                ].includes(req.action),
                'space_managed_membership',
              )
            if (req.action === 'members.issue_invite' || req.action === 'space.issue_invite') {
              const issued = await this.issueHostedInvite(r, m, from, req.action, params)
              return {
                ok: true,
                result: issued.result,
                room: r,
                previous: issued.previous,
                inviteDelivery: issued.delivery,
              }
            }
            if (readActions.has(req.action)) {
              const v = this.hostedView(r, m)
              const members = req.action === 'read_receipts' ? this.receiptMembers(v) : undefined
              return { ok: true, result: readRoom(v, req.action, params, members) }
            }
            const now = this.now()
            requireWritable(r, now)
            const previous = [...r.members]
            const beforePolicy =
              r.kind === 'space' && SPACE_TAG_POLICY_ACTIONS.has(req.action)
                ? this.hosted.get(r.room_id)
                : undefined
            const result = applyGovernance(r, m, req.action, params, now)
            const revocations = beforePolicy && tagPolicyRemovals(beforePolicy, r)
            if (revocations) {
              const children = Object.fromEntries(
                Object.entries(revocations).filter(([key]) => r.managed_links?.[key]),
              )
              if (Object.keys(children).length)
                r.managed_policy_revocations = { version: r.room_state_version, children }
              else delete r.managed_policy_revocations
            }
            const child = result.child as
              { room_id: string; host_node_id: string; kind: string } | undefined
            if (this.managedChild(r))
              requireRoom(
                !['room.leave', 'members.kick'].includes(req.action),
                'space_managed_membership',
              )
            let attached: Awaited<ReturnType<RoomService['reconcileChild']>>
            let attachedId: string | undefined
            if (child?.host_node_id === this.node && req.action === 'space.room.attach') {
              // Keep the Space→child lock order while storing the attachment.
              requireRoom(child.room_id !== r.room_id, 'invalid_child')
              attachedId = child.room_id
              attached = await this.reconcileChild(child.room_id, {
                space: r,
                kind: child.kind,
                ownerId: m.member_id,
              })
            } else await this.save(r)
            const children =
              r.kind === 'space' ? await this.reconcileChildren(r, attachedId, revocations) : []
            if (attached) children.push(attached)
            return { ok: true, result, room: r, previous, children }
          })
          if (outcome?.room?.kind === 'space') await this.refreshSpacePolicies()
          if (outcome?.room) await this.snapshots(outcome.room, outcome.previous!)
          for (const { room, previous, removals } of outcome.children ?? [])
            await this.snapshots(room, previous, removals)
          if (outcome?.inviteDelivery) {
            await this.deliver(
              [outcome.inviteDelivery.target_node_id],
              'peer.room.invite_delivery',
              {
                ticket: outcome.inviteDelivery.ticket,
                inviter_note: outcome.inviteDelivery.inviter_note,
              },
            )
            if (outcome.result) {
              const stored = this.hosted
                .get(req.room_id)
                ?.invites.find((i) => i.ticket.invite_id === String(outcome.result.invite_id))
              outcome.result.autoJoined = stored?.status === 'joined'
            }
          }
          await this.deliver([from], 'peer.room.action_ack', {
            action_id: req.action_id,
            room_id: req.room_id,
            ok: outcome?.ok ?? true,
            result: outcome?.result ?? { room_id: req.room_id },
          })
          return true
        }
        case 'peer.room.action_ack': {
          const receipt = p.result as RoomData | undefined
          const rejection = receipt?.migration_rejection
          if (rejection !== undefined) {
            if (
              p.ok !== false ||
              !isMigrationRejection(rejection) ||
              p.room_id !== rejection.new_room_id ||
              p.error_code !== rejection.error_code
            )
              return false
            return await this.acceptMigrationRejection(
              from,
              roomId(receipt?.old_room_id),
              rejection,
            )
          }
          const actionId = String(p.action_id)
          const policy = this.managedPolicyActions.get(actionId)
          if (policy) {
            const receipt = p.result as RoomData | undefined
            if (from !== policy.target || p.room_id !== policy.child) return false
            if (
              p.ok &&
              receipt?.binding_id === policy.binding &&
              receipt.version === policy.version &&
              receipt.expires_at === policy.expires &&
              policy.expires > this.now()
            )
              policy.acknowledged = true
            return true
          }
          const revoke = this.managedRevokeActions.get(actionId)
          if (revoke) {
            if (from !== revoke.target || p.room_id !== revoke.child) return false
            const terminal =
              p.ok ||
              ['invalid_space_binding', 'room_deleted', 'room_not_found'].includes(
                String(p.error_code),
              )
            // A transient failure keeps the pending revoke for the next retry.
            if (!terminal) return true
            this.managedRevokeActions.delete(actionId)
            this.managedRevokes.delete(`${revoke.spaceId}/${revoke.linkKey}`)
            await this.locked(revoke.spaceId, async () => {
              const space = this.hosted.get(revoke.spaceId)
              if (!space?.deleted) return
              const room = structuredClone(space)
              if (!room.managed_links?.[revoke.linkKey]) return
              delete room.managed_links[revoke.linkKey]
              if (!Object.keys(room.managed_links).length) delete room.managed_links
              await this.save(room)
            })
            return true
          }
          const op = this.pending.get(actionId)
          if (op?.type === 'peer.room.action') {
            if (op.host !== from || op.room !== p.room_id) return false
            await this.finish(op, {
              status: p.ok ? 'accepted' : 'rejected',
              error_code: p.error_code,
              room_id: p.room_id,
              result: p.result,
            })
          }
          return true
        }
        case 'peer.room.event': {
          const actor = String(p.actor ?? '')
          const id = String(p.room_id),
            v = this.peek(id, from, actor)
          if (p.view) {
            const view = p.view as RoomData
            if (view.room_id !== id || (p.host_node_id !== undefined && p.host_node_id !== from))
              return false
            await this.acceptView(from, actor, view)
            return true
          }
          if (p.removed) {
            const version = Number(p.room_state_version)
            if (!this.actors.includes(actor) || (!v && !Number.isSafeInteger(version))) return false
            await this.dropView(
              from,
              roomId(id),
              actor,
              Number.isSafeInteger(version) && version > 0 ? version : undefined,
            )
            return true
          }
          if (!v) return false
          if (Number(p.event_seq) <= v.sync_after_event_seq) return true
          if (p.event_type === 'edit' || p.event_type === 'recall' || p.event_type === 'reaction') {
            const msg = v.messages.find((m) => m.message_id === p.message_id)
            if (!msg) return false
            if (p.event_type === 'edit') {
              requireRoom(Number(p.edit_version) > msg.edit_version, 'stale_event')
              const host = this.hosted.get(id)
              const source = host?.messages.find((m) => m.message_id === p.message_id)
              if (source) msg.content = source.content
              msg.edit_version = Number(p.edit_version)
            } else if (p.event_type === 'recall') {
              msg.content = ''
              msg.attachments = []
              delete msg.extra
              msg.mentions = []
              msg.reactions = []
              msg.recalled_at = String(p.recalled_at)
              msg.recalled_by = String(p.recalled_by)
            } else {
              const emoji = String(p.emoji),
                member_id = String(p.member_id),
                index = msg.reactions.findIndex(
                  (r) => r.emoji === emoji && r.member_id === member_id,
                )
              if (p.reaction === 'add' && index < 0) msg.reactions.push({ emoji, member_id })
              if (p.reaction === 'remove' && index >= 0) msg.reactions.splice(index, 1)
            }
          }
          v.sync_after_event_seq = Number(p.event_seq)
          await this.saveView(v)
          return true
        }
        case 'peer.room.invite_delivery': {
          const ticket = p.ticket as SignedInviteTicket
          requireRoom(ticket.host.node_id === from, 'wrong_inviter')
          const trusted = await this.options.resolvePeer?.(ticket.host.node_id)
          requireRoom(
            trusted &&
              trusted.node_id === ticket.host.node_id &&
              trusted.public_key === ticket.host.public_key,
            'untrusted_host',
          )
          requireRoom(await verifyInviteTicket(ticket, this.now()), 'invalid_invite')
          requireRoom(
            !ticket.target_node_id || ticket.target_node_id === this.node,
            'wrong_invitee',
          )
          const actor = ticket.target_actor
          requireRoom(actor && this.actors.includes(actor), 'wrong_invitee')
          const inv: RoomInvite = {
            ticket,
            actor,
            inviter_note: typeof p.inviter_note === 'string' ? p.inviter_note : undefined,
            status: 'pending',
            autoJoined: false,
          }
          await this.saveInvite(inv)
          await this.emit('room.invite', ticket.room_id, {
            actor,
            ticket,
            inviter_note: inv.inviter_note,
            autoJoined: false,
          })
          if (
            ticket.mode === 'direct' &&
            (await this.options.canAutoJoin?.(ticket.inviter_node_id, actor))
          ) {
            inv.autoJoined = true
            await this.saveInvite(inv)
            await this.respondInvite(ticket.invite_id, actor, 'accept')
          }
          return true
        }
        case 'peer.room.invite_response': {
          const req = p as unknown as PeerRoomInviteResponsePayload
          requireRoom(req.host_node_id === this.node, 'wrong_host')
          const result:
            | { status: 'declined' }
            | {
                status: 'joined'
                room: RoomRecord
                member: ActorMember
                previous: ActorMember[]
                children: Array<{ room: RoomRecord; previous: ActorMember[] }>
              } = await this.locked(req.room_id, async () => {
            const r = this.host(req.room_id)
            requireWritable(r, this.now())
            const inv = r.invites.find((i) => i.ticket.invite_id === req.invite_id)
            requireRoom(inv, 'invite_not_found')
            requireRoom(
              inv.status === 'pending' && Date.parse(inv.ticket.expires_at) > this.now(),
              'invite_expired',
            )
            requireRoom(
              from === inv.ticket.target_node_id && req.actor === inv.target_actor,
              'wrong_invitee',
            )
            if (req.decision === 'decline') {
              inv.status = 'declined'
              await this.save(r)
              return { status: 'declined' } as const
            }
            const eligible = this.eligibleSpaceMembers(r)
            requireRoom(!r.space_access, 'space_managed_membership')
            requireRoom(
              !eligible ||
                eligible.some((entry) => entry.node_id === from && entry.actor === req.actor),
              'space_access_denied',
            )
            const floor = eligible ? r.latest_seq + 1 : inv.floor,
              identity = await validateImNodeIdentityPublic(req.invitee)
            requireRoom(identity.node_id === from, 'identity_mismatch')
            const previous = [...r.members],
              joined = addMember(r, from, req.actor, floor, identity)
            inv.status = 'joined'
            r.room_state_version++
            await this.save(r)
            const children = r.kind === 'space' ? await this.reconcileChildren(r) : []
            return { status: 'joined', room: r, member: joined, previous, children } as const
          })
          if (result.status === 'joined') {
            if (result.room.kind === 'space') await this.refreshSpacePolicies()
            await this.snapshots(result.room, result.previous)
            await this.deliver([from], 'peer.room.invite_confirmed', {
              invite_id: req.invite_id,
              room_id: req.room_id,
              host_node_id: this.node,
              status: 'joined',
              room_snapshot: viewOf(result.room, result.member, false),
              room_state_version: result.room.room_state_version,
              history_visible_from_seq: result.member.history_visible_from_seq,
            })
            for (const { room, previous } of result.children) await this.snapshots(room, previous)
          } else
            await this.deliver([from], 'peer.room.invite_confirmed', {
              invite_id: req.invite_id,
              room_id: req.room_id,
              host_node_id: this.node,
              status: 'rejected',
            })
          return true
        }
        case 'peer.room.invite_confirmed': {
          const inv = this.invites.get(String(p.invite_id))
          if (!inv || inv.ticket.host.node_id !== from) return false
          if (p.status === 'joined' && p.room_snapshot) {
            await this.acceptView(from, inv.actor, p.room_snapshot as RoomData, 'joined')
            inv.status = 'joined'
          } else inv.status = p.status === 'expired' ? 'expired' : 'rejected'
          await this.saveInvite(inv)
          await this.emit('room.invite.result', inv.ticket.room_id, {
            actor: inv.actor,
            ticket: inv.ticket,
            status: inv.status,
            autoJoined: inv.autoJoined && inv.status === 'joined',
          })
          const op = this.pending.get(inv.ticket.invite_id)
          if (op)
            await this.finish(op, {
              status: inv.status,
              invite_id: inv.ticket.invite_id,
              room_id: inv.ticket.room_id,
              host_node_id: from,
              room_name: inv.ticket.room_name,
              expires_at: inv.ticket.expires_at,
            })
          return true
        }
        case 'peer.room.sync_request': {
          const req = p as unknown as PeerRoomSyncRequestPayload & { actor: string }
          requireRoom(req.host_node_id === this.node, 'wrong_host')
          const predecessor = req.migration_from
          const discoveryRoom =
            req.discover_migration && predecessor
              ? this.migrationDiscoveryRoom(
                  predecessor.room_id,
                  predecessor.host_node_id,
                  from,
                  req.actor,
                )
              : undefined
          if (req.discover_migration && !discoveryRoom) return false
          const r = this.host(discoveryRoom ?? req.room_id),
            cursor = req.cursor
          requireRoom(!r.deleted, 'room_not_found')
          const m = this.requireMember(r, from, req.actor)
          if (predecessor) {
            const notice = r.migration_imported
            requireRoom(
              req.migration_signature === undefined &&
                !r.migration &&
                !r.migration_pending &&
                notice &&
                notice.old_room_id === predecessor.room_id &&
                notice.old_host_node_id === predecessor.host_node_id &&
                notice.new_room_id === r.room_id &&
                notice.new_host.node_id === this.node,
              'invalid_migration_signature',
            )
            const proof: PeerRoomSyncResponsePayload & { actor: string } = {
              sync_id: req.sync_id,
              room_id: r.room_id,
              host_node_id: this.node,
              actor: req.actor,
              room_state_version: r.room_state_version,
              messages: [],
              events: [],
              latest_seq: r.latest_seq,
              latest_event_seq: r.latest_event_seq,
              has_more: false,
              migration_notice: notice,
            }
            await this.deliver(
              [from],
              'peer.room.sync_response',
              proof,
              Boolean(this.options.sendTransient),
            )
            return true
          }
          if (req.migration_signature !== undefined) {
            requireRoom(
              !r.migration && r.migration_imported?.old_host_signature === req.migration_signature,
              'invalid_migration_signature',
            )
          } else if (r.migration) {
            await this.deliver([from], 'peer.room.migrated', {
              notice: r.migration,
              room_id: req.room_id,
              actor: req.actor,
              sync_id: req.sync_id,
            })
            return true
          }
          const messages = r.messages
            .filter((x) => x.seq > cursor.after_seq && x.seq >= m.history_visible_from_seq)
            .slice(0, Math.min(500, Math.max(1, req.limit ?? 100)))
          const events = req.migration_signature
            ? []
            : r.events.filter(
                (e) =>
                  e.event_seq > cursor.after_event_seq &&
                  (e.seq === undefined || e.seq >= m.history_visible_from_seq),
              )
          const response: PeerRoomSyncResponsePayload & { actor: string } = {
            sync_id: req.sync_id,
            room_id: req.room_id,
            host_node_id: this.node,
            actor: req.actor,
            room_state_version: r.room_state_version,
            room_snapshot: this.hostedView(r, m, false) as unknown as Record<string, unknown>,
            messages,
            events,
            latest_seq: r.latest_seq,
            latest_event_seq: r.latest_event_seq,
            has_more: messages.at(-1)?.seq !== undefined && messages.at(-1)!.seq < r.latest_seq,
          }
          await this.deliver([from], 'peer.room.sync_response', response)
          return true
        }
        case 'peer.room.sync_response': {
          const actor = String(p.actor ?? '')
          const id = String(p.sync_id),
            op = this.pending.get(id)
          if (
            !op ||
            op.type !== 'peer.room.sync_request' ||
            op.actor !== actor ||
            op.host !== from ||
            op.host !== p.host_node_id ||
            (!op.recovery?.discover && op.room !== p.room_id)
          )
            return false
          const snapshot = p.room_snapshot as RoomData | undefined
          if (op.recovery) {
            const { source } = op.recovery
            const notice = p.migration_notice as PeerMigrationNotice | undefined
            if (
              !notice ||
              notice.old_room_id !== source.room_id ||
              notice.old_host_node_id !== source.host_node_id ||
              notice.new_room_id !== p.room_id ||
              notice.new_host?.node_id !== op.host ||
              Number(p.latest_seq) < notice.migrated_at_seq ||
              snapshot ||
              !this.peek(source.room_id, source.host_node_id, actor) ||
              !(await this.verifyRecoveryPeers(notice))
            ) {
              await this.finish(op, {
                status: 'rejected',
                error_code: 'invalid_migration_signature',
              })
              return false
            }
            op.recovery.notice = structuredClone(notice)
            await this.finish(op, { status: 'accepted' })
            return true
          }
          if (p.migration_notice !== undefined) return false
          const migration = op.migration
          if (snapshot && (snapshot.room_id !== op.room || snapshot.host_node_id !== op.host))
            return false
          if (migration) {
            const v =
              snapshot && this.prepareView(from, actor, snapshot, 'migration', migration.view)
            if (
              !v ||
              v.latest_seq !== p.latest_seq ||
              v.latest_seq < migration.notice.migrated_at_seq
            )
              return false
            for (const raw of p.messages as RoomData[]) {
              if (messageValid(raw) && raw.seq <= v.latest_seq) mergeMessage(v, raw)
            }
            v.sync_after_event_seq = v.latest_event_seq
            migration.view = v
            migration.through ??= v.latest_seq
            await this.finish(op, { status: 'accepted', has_more: p.has_more })
            return true
          }
          if (snapshot) await this.acceptView(from, actor, snapshot)
          const v = this.peek(String(p.room_id), from, actor)
          if (!v) return false
          for (const raw of p.messages as RoomData[]) {
            const m = raw as unknown as RoomMessage
            if (messageValid(m) && m.seq >= v.history_visible_from_seq) mergeMessage(v, m)
          }
          v.latest_event_seq = Math.max(v.latest_event_seq, Number(p.latest_event_seq) || 0)
          v.sync_after_event_seq = Math.max(v.sync_after_event_seq, Number(p.latest_event_seq) || 0)
          await this.saveView(v)
          await this.finish(op, {
            status: 'accepted',
            sync_id: id,
            room_id: v.room_id,
            latest_seq: p.latest_seq,
            latest_event_seq: p.latest_event_seq,
            has_more: p.has_more,
            messages: v.messages,
          })
          return true
        }
        case 'peer.space.view':
          return true
        case 'peer.room.migrated': {
          const notice = (p.notice ?? p) as PeerMigrationNotice
          const trustedOld = await this.options.resolvePeer?.(from)
          requireRoom(
            trustedOld &&
              trustedOld.node_id === from &&
              (await verifyMigrationNotice(notice, trustedOld)),
            'invalid_migration_signature',
          )
          requireRoom(
            notice.old_host_node_id === from &&
              notice.old_room_id === String(p.room_id ?? notice.old_room_id),
            'wrong_host',
          )
          const actor = String(p.actor ?? '')
          const key = viewKey(from, notice.old_room_id, actor)
          const syncId = p.sync_id
          const postId = p.client_msg_id
          if (syncId !== undefined && postId !== undefined) return false
          const id = syncId ?? postId
          const op = typeof id === 'string' ? this.pending.get(id) : undefined
          if (
            id !== undefined &&
            (!op || op.host !== from || op.room !== notice.old_room_id || op.actor !== actor)
          )
            return false
          if (
            syncId !== undefined &&
            (op?.type !== 'peer.room.sync_request' || op.migration || op.recovery)
          )
            return false
          if (
            postId !== undefined &&
            (op?.type !== 'peer.room.post' ||
              op.payload.migration_signature !== undefined ||
              !isMigrationTextPost(op.payload as unknown as PeerRoomPostPayload))
          )
            return false
          if (!this.peek(notice.old_room_id, from, actor)) {
            if (op?.type !== 'peer.room.post') return false
            // An already processed push may have retired the old view before the post reply.
            void this.redirectPost(op, notice).catch(() => undefined)
            return true
          }
          let task = this.migrationSyncs.get(key)
          if (!task) {
            task = this.followMigration(notice, actor)
              .catch((error) => ({ status: 'rejected', error_code: resultCode(error) }))
              .finally(() => {
                this.migrationRoutes.delete(key)
                this.migrationSyncs.delete(key)
              })
            this.migrationSyncs.set(key, task)
          }
          // Reply processing must release the receive queue before asking the new host to sync.
          if (op?.type === 'peer.room.post') {
            void task.then(() => this.redirectPost(op, notice)).catch(() => undefined)
          } else if (op) {
            void task.then((result) => this.finish(op, result)).catch(() => undefined)
          }
          return true
        }
        case 'peer.room.migration_ack': {
          const id = roomId(p.old_room_id)
          const migrated = await this.locked(id, async () => {
            if (!this.hosted.has(id)) return
            const room = this.host(id)
            const notice = room.migration_pending
            if (
              !notice ||
              notice.migration_version !== p.migration_version ||
              (p.migration_signature !== undefined &&
                notice.old_host_signature !== p.migration_signature) ||
              notice.new_room_id !== p.new_room_id ||
              notice.new_host.node_id !== from
            )
              return
            const localOwner = room.members.some(
              (member) => member.member_id === room.owner_member_id && member.node_id === this.node,
            )
            if (!localOwner) await this.trustedMigrationDestination(from, notice.new_host)
            else {
              const destination = await this.options.resolvePeer?.(from)
              requireRoom(
                destination?.node_id === from &&
                  destination.public_key === notice.new_host.public_key,
                'untrusted_migration_host',
              )
            }
            const updated = { ...room, migration: notice }
            delete updated.migration_pending
            await this.save(updated)
            return { notice, room: updated }
          })
          if (!migrated) return false
          const { room, notice } = migrated
          const preserveLocalMembers = room.members.some(
            (member) => member.member_id === room.owner_member_id && member.node_id !== this.node,
          )
          for (const member of room.members) {
            if (
              member.node_id === this.node &&
              preserveLocalMembers &&
              this.actors.includes(member.actor)
            )
              void this.followMigration(notice, member.actor).catch(() => undefined)
            else if (member.node_id !== this.node && member.node_id !== from)
              // A member can also recover the committed migration on its next sync.
              await this.deliver([member.node_id], 'peer.room.migrated', {
                notice,
                room_id: notice.old_room_id,
                actor: member.actor,
              }).catch(() => undefined)
          }
          return true
        }
        default:
          return false
      }
    } catch (error) {
      if (envelope.type === 'peer.room.post') {
        const req = p as unknown as PeerRoomPostPayload
        await this.deliver([from], 'peer.room.post_ack', {
          client_msg_id: req.client_msg_id,
          room_id: req.room_id,
          host_node_id: this.node,
          status: 'rejected',
          error_code: resultCode(error),
        })
      } else if (envelope.type === 'peer.room.action') {
        const req = p as unknown as PeerRoomActionPayload
        await this.deliver([from], 'peer.room.action_ack', {
          action_id: req.action_id,
          room_id: req.room_id,
          ok: false,
          error_code: resultCode(error),
        })
      } else if (envelope.type === 'peer.room.sync_request') {
        const req = p as unknown as PeerRoomSyncRequestPayload & { actor: string }
        await this.deliver([from], 'peer.room.action_ack', {
          action_id: req.sync_id,
          room_id: req.room_id,
          ok: false,
          error_code: resultCode(error),
        })
      }
      return true
    }
  }
  async issueInvite(
    input: {
      room_id: string
      host_node_id: string
      actor: string
      target_node_id: string
      target_actor: string
      mode?: 'direct' | 'opt_in'
      history_mode?: 'since_joined' | 'recent_20' | 'all'
      inviter_note?: string
      expires_in_ms?: number
    },
    waitMs = 2000,
  ): Promise<RoomData> {
    this.actor(input.actor)
    const view = this.peek(input.room_id, input.host_node_id, input.actor)
    requireRoom(view, 'not_room_member')
    requireRoom(
      input.target_node_id !== this.node || this.actors.includes(input.target_actor),
      'unknown_target_actor',
    )
    const id = randomUUID(),
      params = {
        invite_id: id,
        target_node_id: input.target_node_id,
        target_actor: input.target_actor,
        mode: input.mode ?? 'opt_in',
        history_mode: input.history_mode ?? 'all',
        inviter_note: input.inviter_note,
        expires_in_ms: input.expires_in_ms,
      }
    const op = this.operation(
      'peer.room.action',
      id,
      input.host_node_id,
      input.room_id,
      input.actor,
      {
        action_id: id,
        room_id: input.room_id,
        host_node_id: input.host_node_id,
        actor: input.actor,
        action: view.kind === 'space' ? 'space.issue_invite' : 'members.issue_invite',
        params,
      },
      false,
    )
    const ack = await this.submit(op, waitMs)
    if (ack.status !== 'accepted') return ack
    const result = ack.result as RoomData | undefined,
      ticket = result?.ticket as SignedInviteTicket | undefined
    if (ticket) {
      const invite: RoomInvite = {
        ticket,
        actor: input.target_actor,
        inviter_note: input.inviter_note,
        status: result?.autoJoined === true ? 'joined' : 'pending',
        autoJoined: result?.autoJoined === true,
      }
      await this.saveInvite(invite)
    }
    return { ...ack, ...result, status: 'accepted', invite_id: id }
  }
  async respondInvite(
    inviteId: string,
    actor: string,
    decision: 'accept' | 'decline',
    waitMs = 2000,
  ) {
    this.actor(actor)
    const inv = this.invites.get(inviteId)
    requireRoom(inv && inv.actor === actor && inv.status === 'pending', 'invite_not_found')
    if (Date.parse(inv.ticket.expires_at) <= this.now()) {
      inv.status = 'expired'
      await this.saveInvite(inv)
      throw new RoomError('invite_expired')
    }
    if (decision === 'decline') {
      inv.status = 'declined'
      await this.saveInvite(inv)
      await this.emit('room.invite.result', inv.ticket.room_id, {
        actor,
        ticket: inv.ticket,
        status: 'declined',
        autoJoined: false,
      })
      return {
        status: 'declined',
        invite_id: inviteId,
        room_id: inv.ticket.room_id,
        host_node_id: inv.ticket.host.node_id,
        room_name: inv.ticket.room_name,
        expires_at: inv.ticket.expires_at,
      }
    }
    const payload: PeerRoomInviteResponsePayload = {
      invite_id: inviteId,
      room_id: inv.ticket.room_id,
      host_node_id: inv.ticket.host.node_id,
      decision,
      invitee: publicImIdentity(this.options.identity),
      actor,
      display_name: actor,
    }
    inv.status = 'pending_join'
    await this.saveInvite(inv)
    const op = this.operation(
      'peer.room.invite_response',
      inviteId,
      inv.ticket.host.node_id,
      inv.ticket.room_id,
      actor,
      payload as unknown as RoomData,
    )
    const result = await this.submit(op, waitMs)
    if (result.status === 'pending_join') await this.saveInvite({ ...inv, status: 'pending_join' })
    return {
      ...result,
      invite_id: inviteId,
      room_id: inv.ticket.room_id,
      host_node_id: inv.ticket.host.node_id,
      room_name: inv.ticket.room_name,
      expires_at: inv.ticket.expires_at,
    }
  }
  async retryPendingJoins() {
    await this.publishSpaceAccessNotices()
    for (const op of [...this.pending.values()]) {
      if (op.expires <= this.now()) {
        await this.finish(op, { status: 'rejected', error_code: 'operation_expired' })
        continue
      }
      // Recovery and migration paging each issue a single transient request. Retrying it
      // while the reply is taking an alternate route can fill the relay's control queue.
      if (op.recovery || op.migration || op.next > this.now()) continue
      op.next = this.now() + Math.min(30000, (op.next - this.now()) * 2)
      if (op.type === 'peer.room.invite_response') {
        const inv = this.invites.get(op.id)
        if (inv && Date.parse(inv.ticket.expires_at) <= this.now()) {
          inv.status = 'expired'
          await this.saveInvite(inv)
          await this.finish(op, { status: 'expired', error_code: 'invite_expired' })
          continue
        }
      }
      await this.dispatch(op)
    }
    await this.refreshSpacePolicies()
    for (const inv of this.invites.values())
      if (
        ['pending', 'pending_join'].includes(inv.status) &&
        Date.parse(inv.ticket.expires_at) <= this.now()
      ) {
        inv.status = 'expired'
        await this.saveInvite(inv)
        await this.emit('room.invite.result', inv.ticket.room_id, {
          actor: inv.actor,
          ticket: inv.ticket,
          status: 'expired',
          autoJoined: inv.autoJoined,
        })
      }
  }
  /** The caller is the authenticated destination of this particular migration. */
  private async acceptMigrationRejection(
    from: string,
    id: string,
    rejection: PeerMigrationRejection,
  ) {
    const failed = await this.locked(id, async () => {
      const room = this.hosted.get(id)
      const notice = room?.migration_pending
      if (
        !room ||
        room.migration ||
        !notice ||
        notice.old_host_signature !== rejection.migration_signature ||
        notice.migration_version !== rejection.migration_version ||
        notice.new_room_id !== rejection.new_room_id ||
        notice.new_host.node_id !== from ||
        rejection.new_host_node_id !== from
      )
        return
      const owner = room.members.find((member) => member.member_id === room.owner_member_id)
      if (!owner) return
      if (owner.node_id !== this.node) await this.trustedMigrationDestination(from, notice.new_host)
      else {
        const destination = await this.options.resolvePeer?.(from)
        requireRoom(
          destination?.node_id === from && destination.public_key === notice.new_host.public_key,
          'untrusted_migration_host',
        )
      }
      const { migration_signature, migration_version, new_room_id, new_host_node_id, error_code } =
        rejection
      const entry = {
        migration_signature,
        migration_version,
        new_room_id,
        new_host_node_id,
        error_code,
        rejected_at: this.now(),
        owner_member_id: room.owner_member_id,
      }
      const updated = {
        ...room,
        migration_rejections: [...(room.migration_rejections ?? []), entry],
        room_state_version: room.room_state_version + 1,
        events: [...room.events],
      }
      delete updated.migration_pending
      addEvent(updated, { event_type: 'member_changed' }, this.now())
      await this.save(updated)
      return { room: updated, owner }
    })
    if (!failed) return false
    const { room, owner } = failed
    const view = this.hostedView(room, owner, false)
    if (owner.node_id === this.node) await this.publishMigrationRejection(view)
    else
      await this.deliver([owner.node_id], 'peer.room.event', {
        room_id: id,
        event_seq: room.latest_event_seq,
        event_type: 'member_changed',
        actor: owner.actor,
        view,
      })
    return true
  }

  private async requestMigration(from: string, req: PeerRoomActionPayload) {
    const id = roomId(req.room_id)
    const params = req.params
    requireRoom(
      params &&
        !Array.isArray(params) &&
        typeof params === 'object' &&
        Object.keys(params).length === 2 &&
        Object.hasOwn(params, 'new_room_id') &&
        Object.hasOwn(params, 'new_host_node_id'),
      'invalid_params',
    )
    const newRoomId = roomId(params.new_room_id)
    const node = params.new_host_node_id
    requireRoom(typeof node === 'string' && IM_NODE_ID_PATTERN.test(node), 'invalid_node_id')
    requireRoom(node !== this.node, 'wrong_migration_target')
    const { notice, migrated } = await this.locked(id, async () => {
      const room = this.host(id)
      this.requireMigrationOwner(room, from, req.actor)
      requireRoom(!room.deleted, 'room_deleted')
      const existing = room.migration ?? room.migration_pending
      if (existing) {
        requireRoom(
          existing.new_host.node_id === node && existing.new_room_id === newRoomId,
          room.migration ? 'room_migrated' : 'migration_pending',
        )
        if (room.migration) return { notice: existing, migrated: true }
      } else {
        this.requireFreshMigrationTarget(room, node, newRoomId)
        this.requireMigratableSourceTopology(room, node)
        requireWritable(room, this.now())
      }
      const destination = await this.trustedMigrationDestination(node, existing?.new_host)
      const notice =
        existing ??
        (await this.stageMigration(
          room,
          newRoomId,
          destination.identity,
          destination.endpoints,
          destination.relayAvailable && room.allow_multi_hop,
        ))
      return { notice, migrated: false }
    })
    if (!migrated) {
      // Once staged, a transport failure is ambiguous: the destination may already
      // have imported the snapshot. Keep it pending and allow an exact retry.
      await this.sendMigrationImport(id, notice, req.actor).catch(() => undefined)
    }
    this.requireMigrationNotRejected(id, notice)
    return {
      migration_status:
        this.hosted.get(id)?.migration?.old_host_signature === notice.old_host_signature
          ? 'migrated'
          : 'pending',
      new_room_id: notice.new_room_id,
      new_host_node_id: notice.new_host.node_id,
    }
  }

  private async trustedMigrationDestination(node: string, expected?: ImNodeIdentityPublic) {
    const destination = await this.options.resolveMigrationDestination?.(node)
    const peer = await this.options.resolvePeer?.(node)
    const matches = (candidate: ImNodeIdentityPublic) =>
      peer?.node_id === candidate.node_id &&
      peer.public_key === candidate.public_key &&
      peer.enc_public_key === candidate.enc_public_key &&
      peer.enc_key_epoch === candidate.enc_key_epoch
    requireRoom(
      destination?.identity.node_id === node &&
        destination.identity.capabilities.host &&
        matches(destination.identity) &&
        (!expected || matches(expected)),
      'untrusted_migration_host',
    )
    return destination
  }

  private requireMigrationOwner(room: RoomRecord, node: string, actor: string) {
    const owner = this.requireMember(room, node, actor)
    requireRoom(owner.role === 'owner' && owner.member_id === room.owner_member_id, 'forbidden')
  }

  private requireMigratableSourceTopology(room: RoomRecord, destination: string) {
    requireMigratableTopology(room, destination)
    // A local attachment can persist the parent link before saving the child.
    for (const space of this.hosted.values()) {
      if (space.kind !== 'space' || space.deleted || space.migration) continue
      requireRoom(
        !space.children.some(
          (child) => child.host_node_id === this.node && child.room_id === room.room_id,
        ),
        'migration_requires_space_topology',
      )
    }
  }

  private requireFreshMigrationTarget(room: RoomRecord, node: string, id: string) {
    const rejected = room.migration_rejections?.find(
      (entry) => entry.new_host_node_id === node && entry.new_room_id === id,
    )
    if (rejected) throw new RoomError(rejected.error_code)
  }

  private requireMigrationNotRejected(id: string, notice: PeerMigrationNotice) {
    const rejected = this.hosted
      .get(id)
      ?.migration_rejections?.find(
        (entry) => entry.migration_signature === notice.old_host_signature,
      )
    if (rejected) throw new RoomError(rejected.error_code)
  }

  private async stageMigration(
    room: RoomRecord,
    newRoomId: string,
    newHost: ImNodeIdentityPublic,
    endpoints: string[],
    relayAvailable: boolean,
  ) {
    const notice = await signMigrationNotice(
      {
        migration_version:
          Math.max(
            room.migration?.migration_version ?? 0,
            room.migration_rejections?.at(-1)?.migration_version ?? 0,
          ) + 1,
        old_room_id: room.room_id,
        new_room_id: roomId(newRoomId),
        old_host_node_id: this.node,
        new_host: newHost,
        new_host_endpoints: endpoints,
        migrated_at_seq: room.latest_seq,
        migrated_at: new Date(this.now()).toISOString(),
        relay_available_via_old_host: relayAvailable,
      },
      this.options.identity,
    )
    requireWritable(room, this.now())
    await this.save({ ...room, migration_pending: notice })
    return notice
  }

  private async sendMigrationImport(key: string, notice: PeerMigrationNotice, actor: string) {
    const room = this.hosted.get(key)
    if (
      this.migrationImports.has(key) ||
      room?.migration_pending?.old_host_signature !== notice.old_host_signature
    )
      return
    this.migrationImports.add(key)
    try {
      await this.deliver([notice.new_host.node_id], 'peer.room.action', {
        action_id: randomUUID(),
        room_id: notice.new_room_id,
        host_node_id: notice.new_host.node_id,
        actor,
        action: 'room.migration.import',
        params: { snapshot: structuredClone(room), notice },
      } as PeerRoomActionPayload)
    } finally {
      this.migrationImports.delete(key)
    }
  }

  async migrate(
    id: string,
    actor: string,
    newRoomId: string,
    newHost: ImNodeIdentityPublic,
    endpoints: string[],
    relayAvailable: boolean,
  ) {
    this.actor(actor)
    const notice = await this.locked(id, async () => {
      const room = this.host(id)
      this.requireMigrationOwner(room, this.node, actor)
      this.requireFreshMigrationTarget(room, newHost.node_id, newRoomId)
      this.requireMigratableSourceTopology(room, newHost.node_id)
      requireWritable(room, this.now())
      return this.stageMigration(room, newRoomId, newHost, endpoints, relayAvailable)
    })
    const accepted =
      (await this.options.routeViaOldHost?.(notice.new_host.node_id, this.node)) ?? false
    try {
      await this.sendMigrationImport(id, notice, actor)
    } finally {
      this.requireMigrationNotRejected(id, notice)
    }
    return { ...notice, connected_mode: accepted ? 'via_old_host' : 'direct' }
  }
}
export default RoomService
