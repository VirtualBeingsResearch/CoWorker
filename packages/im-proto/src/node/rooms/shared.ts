/** Shared room-service state, storage, view, event, and delivery primitives. */

import type { PeerEnvelope, PeerEventType } from '../../wire/index.js'
import { IM_NODE_ID_PATTERN, validateImNodeIdentityPublic } from '../../wire/index.js'
import { readRoom } from '../roomGovernance.js'
import type { ActorMember, RoomData, RoomRecord, RoomView } from '../roomState.js'
import {
  RoomError,
  addEvent,
  canSeeChild,
  memberId,
  requireRoom,
  roomArchived,
  roomId,
  validActor,
  viewOf,
} from '../roomState.js'
import { spaceAccessChange } from '../spaceAccessNotice.js'
import type { NodeEvent } from '../types.js'
import { randomUUID } from 'node:crypto'
import type {
  ManagedPolicyAck,
  ManagedRevoke,
  Operation,
  PolicyRemovals,
  RoomInvite,
  RoomServiceOptions,
  StoredSpaceState,
} from './types.js'

export const DAY = 86400000

export const SPACE_LEASE_MS = 60_000

export const SPACE_RENEW_MS = 20_000

export const SPACE_RETRY_MS = 5_000

export const SPACE_CLOCK_SKEW_MS = 5_000

export const MAX_SPACE_GRANTS = 256

export const SPACE_BINDING_ID = /^[a-f0-9-]{36}$/

export const managedLinkKey = (host: string, id: string) => `${host}/${id}`

export const HOST = 'rooms:v1:host:',
  VIEW = 'rooms:v1:view:',
  REMOVED = 'rooms:v1:removed:',
  INVITE = 'rooms:v1:invite:',
  PENDING = 'rooms:v1:pending:',
  EVICTION_NOTICE = 'rooms:v1:eviction-notice:',
  SPACE_ACCESS_NOTICE = 'rooms:v1:space-access-notice:'

export function viewKey(host: string, id: string, actor: string): string {
  return `${host}/${id}/${encodeURIComponent(actor)}`
}

export function resultCode(error: unknown): string {
  return error instanceof RoomError ? error.message : 'upstream_unreachable'
}

/**
 * A send failure the transport already proved permanent for this target: the
 * peer is unknown (unbound or disabled past resolution). Such an operation can
 * never be delivered, so callers may fail it immediately instead of parking it
 * in the pending queue. Temporarily unreachable transports return `undefined`.
 */
export function deterministicSendError(error: unknown): string | undefined {
  if (error instanceof RoomError) return error.code === 'unknown_peer' ? error.code : undefined
  // The CoWorker runtime throws `ImTransportError` with a `code` property.
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'IM_PEER_UNKNOWN'
  )
    return 'unknown_peer'
  return undefined
}

export function member(room: RoomRecord, node: string, actor: string): ActorMember {
  const id = memberId(actor, node),
    m = room.members.find((m) => m.member_id === id)
  requireRoom(m, 'not_room_member')
  return m
}

export function tracking(op: Operation): RoomData {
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

/** Shared state, storage, view, event, and delivery primitives for the room service. */
export abstract class RoomServiceBase {
  protected readonly views = new Map<string, RoomView>()
  protected readonly removed = new Map<string, number>()
  protected readonly hosted = new Map<string, RoomRecord>()
  protected readonly invites = new Map<string, RoomInvite>()
  protected readonly pending = new Map<string, Operation>()
  protected readonly waiters = new Map<string, (result: RoomData) => void>()
  protected readonly locks = new Map<string, Promise<void>>()
  protected readonly busy = new Set<string>()
  protected readonly managedPolicyAcks = new Map<string, ManagedPolicyAck>()
  protected readonly managedPolicyActions = new Map<string, ManagedPolicyAck>()
  protected readonly managedRevokes = new Map<string, ManagedRevoke>()
  protected readonly managedRevokeActions = new Map<string, ManagedRevoke>()
  protected readonly spaceAccessJournal = new Map<string, NodeEvent>()
  protected readonly unstagedSpaceAccess = new Map<
    string,
    { state: RoomRecord | RoomView; events: NodeEvent[] }
  >()
  protected policyRefresh?: Promise<void>
  constructor(protected readonly options: RoomServiceOptions) {}

  /** Implemented by the concrete room service entry point. */
  abstract receive(envelope: PeerEnvelope): Promise<boolean>

  protected get node() {
    return this.options.identity.node_id
  }

  protected now() {
    return this.options.now?.() ?? Date.now()
  }

  protected get actors() {
    return this.options.actors?.() ?? this.options.identity.actors ?? ['default']
  }

  protected actor(actor: string) {
    requireRoom(this.actors.includes(validActor(actor)), 'unknown_local_actor')
  }

  protected async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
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

  protected async save(room: RoomRecord) {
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
      !previous.deleted &&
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
  protected async notifySpaceLifecycle(previous: RoomRecord | undefined, room: RoomRecord) {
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

  protected async persistSpaceState(
    key: string,
    state: RoomRecord | RoomView,
    events: NodeEvent[],
  ) {
    await this.finishSpaceAccessStaging(key)
    const { pending_space_access_notices: _staged, ...clean } = state as StoredSpaceState<
      typeof state
    >
    await this.options.storage.set(
      key,
      events.length ? { ...clean, pending_space_access_notices: events } : clean,
    )
  }

  protected async stageSpaceAccessNotices(
    key: string,
    state: RoomRecord | RoomView,
    events?: NodeEvent[],
  ) {
    if (!events?.length) return
    // Stage with the state in a single write, then move to the journal before allowing publication.
    this.unstagedSpaceAccess.set(key, { state, events })
    await this.finishSpaceAccessStaging(key)
  }

  protected async finishSpaceAccessStaging(key: string) {
    const pending = this.unstagedSpaceAccess.get(key)
    if (!pending) return
    for (const event of pending.events)
      await this.options.storage.set(SPACE_ACCESS_NOTICE + event.event_id!, event)
    await this.options.storage.set(key, pending.state)
    for (const event of pending.events)
      this.spaceAccessJournal.set(SPACE_ACCESS_NOTICE + event.event_id!, event)
    this.unstagedSpaceAccess.delete(key)
  }

  protected async publishSpaceAccessNotices() {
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

  protected host(id: string): RoomRecord {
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

  protected managedChild(room: RoomRecord) {
    return room.kind !== 'space' && room.parent_space?.host_node_id === this.node
      ? room.parent_space.room_id
      : undefined
  }

  protected eligibleSpaceMembers(room: RoomRecord): ActorMember[] | undefined {
    const parent = this.managedChild(room)
    if (!parent) return undefined
    const space = this.hosted.get(parent)
    const child = space?.children.find(
      (entry) => entry.room_id === room.room_id && entry.host_node_id === this.node,
    )
    if (!space || space.kind !== 'space' || space.deleted || !child) return []
    return space.members.filter((member) => canSeeChild(member, child))
  }

  protected activeMembers(room: RoomRecord) {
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

  protected hostedView(room: RoomRecord, member: ActorMember, withMessages = true) {
    const view = viewOf({ ...room, members: this.activeMembers(room) }, member, withMessages)
    if (roomArchived(room, this.now())) view.archived = true
    return view
  }

  protected requireMember(room: RoomRecord, node: string, actor: string) {
    return member({ ...room, members: this.activeMembers(room) }, node, actor)
  }

  protected async saveView(view: RoomView, authoritative = false, notifyAccess = false) {
    // Locally hosted rooms are read straight from `hosted`; a self-addressed view
    // would make `list()` return the same room twice.
    if (view.host_node_id === this.node) return
    const key = viewKey(view.host_node_id, view.room_id, view.actor)
    const accepted = await this.locked(VIEW + key, async () => {
      const previous = this.views.get(key)
      if (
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
    }
  }

  protected async dropView(
    host: string,
    id: string,
    actor: string,
    version?: number,
  ): Promise<boolean> {
    const key = viewKey(host, id, actor)
    return this.locked(VIEW + key, async () => {
      const existed = this.views.has(key)
      if (version !== undefined) {
        if (
          version <= (this.removed.get(key) ?? 0) ||
          version < (this.views.get(key)?.room_state_version ?? 0)
        )
          return false
        await this.options.storage.set(REMOVED + key, version)
        this.removed.set(key, version)
      }
      await this.finishSpaceAccessStaging(VIEW + key)
      this.views.delete(key)
      await this.options.storage.delete(VIEW + key)
      return existed
    })
  }

  protected async saveInvite(invite: RoomInvite) {
    await this.options.storage.set(INVITE + invite.ticket.invite_id, invite)
    this.invites.set(invite.ticket.invite_id, invite)
  }

  protected async emit(type: string, room_id: string, details: RoomData) {
    await this.options.events?.publish({
      type,
      room_id,
      node_id: this.node,
      at: this.now(),
      details,
    })
  }

  protected async publishEviction(view: RoomView) {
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

  protected async publishHostedEviction(room: RoomRecord) {
    if (room.deleted) return
    const owner = this.activeMembers(room).find(
      (m) => m.member_id === room.owner_member_id && m.node_id === this.node,
    )
    if (owner) {
      const view = this.hostedView(room, owner, false)
      await this.publishEviction(view)
    }
  }

  protected async deliver(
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

  /**
   * Member fan-out after a persisted mutation is best effort: delivery retries
   * and the next room sync close any gap, so one unreachable member must never
   * forge a failure for an operation the room already accepted.
   */
  protected async fanOut(step: () => Promise<void>): Promise<void> {
    try {
      await step()
    } catch {
      // The outbox or the periodic sync heals the gap; the ack stays truthful.
    }
  }

  roomMultiHop(id: string, host: string): boolean | undefined {
    if (host === this.node) return this.hosted.get(id)?.allow_multi_hop
    return this.listViewsAcrossActors(id, host)?.allow_multi_hop
  }

  protected listViewsAcrossActors(id: string, host: string): RoomView | undefined {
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
      return r && m && !r.deleted ? this.hostedView(r, m) : undefined
    }
    const v = this.views.get(viewKey(host, id, actor))
    return v && (v.space_access_expires_at === undefined || v.space_access_expires_at > this.now())
      ? this.projectRemoteView(v)
      : undefined
  }

  protected projectRemoteView(view: RoomView): RoomView {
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
              v.host_node_id !== this.node &&
              v.actor === actor &&
              (v.space_access_expires_at === undefined || v.space_access_expires_at > this.now()),
          )
          .map((v) => this.projectRemoteView(v)),
      )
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

  protected async submit(op: Operation, waitMs: number): Promise<RoomData> {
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
      void this.dispatch(op).catch((error) => {
        if (op.readonly) return void this.finish(op, fallback)
        // A transport-proven unknown peer can never deliver this operation:
        // fail it now instead of pretending it is pending for the next day.
        const code = deterministicSendError(error)
        if (code) void this.finish(op, { status: 'rejected', error_code: code })
      })
    })
  }

  protected async dispatch(op: Operation) {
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

  protected async finish(op: Operation, result: RoomData) {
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

  protected operation(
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

  protected receiptMembers(view: RoomView): readonly ActorMember[] | undefined {
    if (view.members_visible || view.role !== 'member') return view.members
    const room = view.host_node_id === this.node && this.hosted.get(view.room_id)
    return room ? this.activeMembers(room) : undefined
  }

  protected cachedRead(op: Operation) {
    const v = this.peek(op.room, op.host, op.actor)
    if (!v || op.type !== 'peer.room.action') return undefined
    const action = String(op.payload.action)
    const receiptMembers = action === 'read_receipts' ? this.receiptMembers(v) : undefined
    if (action === 'read_receipts' && !receiptMembers) return undefined
    return readRoom(v, action, op.payload.params as RoomData, receiptMembers)
  }

  protected async syncPage(
    room: string,
    host: string,
    actor: string,
    view: RoomView | undefined,
    waitMs: number,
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
      },
      true,
    )
    return this.submit(op, waitMs)
  }

  protected async snapshots(
    r: RoomRecord,
    previous: ActorMember[],
    removals?: PolicyRemovals,
    exclude?: string,
  ) {
    if (r.kind === 'space') await this.publishSpaceAccessNotices()
    await this.publishHostedEviction(r)
    const members = this.activeMembers(r)
    // Each member is delivered in isolation: one unbound peer must never abort
    // the fan-out and starve the healthy members behind it. `exclude` keeps a
    // peer being unbound off the durable wire; its transient notice covers it.
    for (const m of previous.filter((old) => !members.some((m) => m.member_id === old.member_id))) {
      const current = this.hosted.get(r.room_id)
      if (
        m.node_id !== this.node &&
        m.node_id !== exclude &&
        current &&
        !this.activeMembers(current).some((entry) => entry.member_id === m.member_id)
      )
        await this.fanOut(() =>
          this.deliver([m.node_id], 'peer.room.event', {
            room_id: r.room_id,
            event_seq: r.latest_event_seq,
            event_type: 'member_changed',
            actor: m.actor,
            removed: true,
            room_state_version: r.room_state_version,
            ...(removals?.memberIds.has(m.member_id)
              ? { space_policy_removal: removals.parent }
              : {}),
          }),
        )
    }
    for (const m of members) {
      const current = this.hosted.get(r.room_id)
      if (
        m.node_id === this.node ||
        m.node_id === exclude ||
        !current ||
        current.room_state_version > r.room_state_version ||
        !this.activeMembers(current).some((entry) => entry.member_id === m.member_id)
      )
        continue
      const view = this.hostedView(r, m, false)
      await this.fanOut(() =>
        this.deliver([m.node_id], 'peer.room.event', {
          room_id: r.room_id,
          event_seq: r.latest_event_seq,
          event_type: 'member_changed',
          actor: m.actor,
          view,
        }),
      )
      const latest = this.hosted.get(r.room_id)
      if (
        r.kind === 'space' &&
        latest?.room_state_version === r.room_state_version &&
        latest.members.some((entry) => entry.member_id === m.member_id)
      )
        await this.fanOut(() =>
          this.deliver([m.node_id], 'peer.space.view', {
            space_id: r.room_id,
            actor: m.actor,
            host_node_id: this.node,
            space_state_version: r.room_state_version,
            members_visible: r.members_visible,
            tags: r.tags,
            self_tag_ids: m.tag_ids,
            visible_rooms: view.visible_rooms,
          }),
        )
    }
  }

  protected prepareView(from: string, actor: string, data: RoomData, mode: 'joined' | 'update') {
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
    if (from === this.node || v.room_state_version <= (this.removed.get(key) ?? 0)) return
    const old = this.views.get(key)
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
    const same = old && mode !== 'joined'
    v.messages = same ? old.messages.filter((m) => m.seq >= v.history_visible_from_seq) : []
    v.sync_after_seq = same
      ? Math.max(old.sync_after_seq, v.history_visible_from_seq - 1)
      : v.history_visible_from_seq - 1
    v.sync_after_event_seq = same ? old.sync_after_event_seq : 0
    return v
  }

  protected async acceptView(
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
}
