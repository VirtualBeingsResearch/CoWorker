/** Room membership projection, child reconciliation, creation, and invitations. */

import type {
  ImNodeIdentityPublic,
  PeerRoomActionPayload,
  PeerRoomInviteResponsePayload,
  SignedInviteTicket,
} from '../../wire/index.js'
import {
  IM_NODE_ID_PATTERN,
  publicImIdentity,
  signInviteTicket,
  validateImNodeIdentityPublic,
} from '../../wire/index.js'
import type { ActorMember, CreateActorRoom, RoomData, RoomRecord, RoomView } from '../roomState.js'
import {
  RoomError,
  addEvent,
  addMember,
  generateRoomId,
  newRoom,
  requireRoom,
  requireWritable,
  roomArchived,
  roomId,
  validActor,
  viewOf,
} from '../roomState.js'
import type { NodeEvent } from '../types.js'
import { randomUUID } from 'node:crypto'
import type { Operation, PolicyRemovals, RoomInvite, StoredSpaceState } from './types.js'
import {
  DAY,
  HOST,
  INVITE,
  PENDING,
  REMOVED,
  SPACE_ACCESS_NOTICE,
  VIEW,
  deterministicSendError,
  managedLinkKey,
} from './shared.js'
import { RoomServiceSpaceGrants } from './spaceGrants.js'

export abstract class RoomServiceMembership extends RoomServiceSpaceGrants {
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
    for (const e of await s.entries<StoredSpaceState<RoomView>>(VIEW)) {
      const key = e.key.slice(VIEW.length)
      const { pending_space_access_notices, ...view } = e.value
      // Older builds stored a self-addressed projection when syncing a locally
      // hosted room. Drop it so the room is listed once and is not polled as remote.
      if (view.host_node_id === this.node) {
        await s.delete(e.key)
        continue
      }
      if (view.room_state_version > (this.removed.get(key) ?? 0)) this.views.set(key, view)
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

  protected projectSpaceMembership(room: RoomRecord) {
    const parent = this.managedChild(room)
    if (!parent || room.deleted) return false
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

  protected async reconcileChild(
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
      if (!current || current.deleted) return undefined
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

  protected async reconcileChildren(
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
  protected async deleteLocalChildren(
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

  protected async deleteHostedChild(id: string) {
    // Keep the Space -> child lock order used by `reconcileChild`.
    return this.locked(id, async () => {
      const current = this.hosted.get(id)
      // Idempotent: skip rooms that are already deleted.
      if (!current || current.deleted) return undefined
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

  async authorizeActor(id: string, node: string, actor: string) {
    const room = this.hosted.get(id)
    return (
      !!room &&
      !room.deleted &&
      this.activeMembers(room).some((m) => m.node_id === node && m.actor === actor)
    )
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
    if (room.deleted || roomArchived(room, this.now())) return false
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

  protected async createHosted(input: CreateActorRoom) {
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
  protected async createRemoteHosted(from: string, req: PeerRoomActionPayload): Promise<RoomView> {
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
    const room_id = roomId(input.room_id || generateRoomId())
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

  protected async issueHostedInvite(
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
      if (op.next > this.now()) continue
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
      try {
        await this.dispatch(op)
      } catch (error) {
        // A transport-proven unknown peer can never deliver this operation:
        // reject it now. Any other transient failure waits for the next cycle
        // and must never break the loop or the scans that follow it.
        const code = deterministicSendError(error)
        if (code) await this.finish(op, { status: 'rejected', error_code: code })
      }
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
}
