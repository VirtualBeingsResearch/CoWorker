/** Peer-unbind reconciliation: impact statistics, local escape, and cleanup. */

import { randomUUID } from 'node:crypto'
import type { PeerRoomActionPayload } from '../../wire/index.js'
import { IM_NODE_ID_PATTERN } from '../../wire/index.js'
import type { ActorMember, RoomData, RoomRecord } from '../roomState.js'
import { addEvent, requireRoom, roomId } from '../roomState.js'
import type { Operation } from './types.js'
import { PENDING, tracking, viewKey } from './shared.js'
import { RoomServiceAttachments } from './attachments.js'

/**
 * Unbind-time room reconciliation, layered on top of the full room service:
 *
 * - `describePeerRoomImpact` answers "what would unbinding this peer do to my
 *   rooms?" synchronously, for confirmation dialogs.
 * - `cleanupPeerBeforeUnbind` performs it: hosted memberships and owner rooms
 *   are settled while the trust channel still exists, remote-hosted views are
 *   dropped locally, and no failure of the unbound peer can wedge the caller.
 *
 * Lock discipline: Space before child, and never any network I/O inside a
 * room lock — mutations are persisted under the lock and notifications are
 * collected, then sent after the lock is released under one timeout budget.
 */
export abstract class RoomServiceUnbind extends RoomServiceAttachments {
  /**
   * Unilaterally drop one remote-hosted room view (and its same-host Space
   * children) from this node, without asking the Host. Pending operations for
   * the room are abandoned and a REMOVED watermark keeps stale snapshots from
   * resurrecting the view. `keepPending` leaves one operation for the caller
   * to settle itself, so an ack-driven convergence drops the view before the
   * caller's promise resolves.
   */
  async forgetRemoteRoom(
    id: string,
    host: string,
    actor: string,
    keepPending?: string,
  ): Promise<{ removed: boolean; removed_children: string[] }> {
    this.actor(actor)
    roomId(id)
    requireRoom(host !== this.node, 'wrong_host')
    // A direct view lookup, not `peek`: a Space grant whose lease just lapsed
    // must still be droppable instead of lingering forever.
    const view = this.views.get(viewKey(host, id, actor))
    const children = [...this.views.values()]
      .filter(
        (v) =>
          v.host_node_id === host &&
          v.actor === actor &&
          v.parent_space?.host_node_id === host &&
          v.parent_space?.room_id === id,
      )
      .map((v) => ({ room_id: v.room_id, name: v.name, version: v.room_state_version }))
    const removed_children: string[] = []
    await this.abandonRoomPending(host, id, actor, keepPending)
    const dropped = await this.dropView(host, id, actor, view?.room_state_version)
    for (const child of children) {
      await this.abandonRoomPending(host, child.room_id, actor)
      if (await this.dropView(host, child.room_id, actor, child.version))
        removed_children.push(child.room_id)
    }
    return { removed: dropped, removed_children }
  }

  /**
   * Drop a remote-hosted room view after a Host-signed terminal rejection and,
   * unless the caller deliberately asked to leave, publish `room.removed`
   * before the operation's waiter resolves so inbox readers see the notice
   * atomically with the operation result.
   */
  protected async convergeDeadRoom(
    id: string,
    host: string,
    actor: string,
    keepPending: string | undefined,
    emitRemoved: boolean,
  ) {
    const names = new Map<string, string>()
    const view = this.views.get(viewKey(host, id, actor))
    if (view) names.set(id, view.name)
    for (const entry of this.views.values())
      if (
        entry.host_node_id === host &&
        entry.actor === actor &&
        entry.parent_space?.host_node_id === host &&
        entry.parent_space?.room_id === id
      )
        names.set(entry.room_id, entry.name)
    const { removed, removed_children } = await this.forgetRemoteRoom(id, host, actor, keepPending)
    if (!emitRemoved) return
    const dropped = [...(removed ? [id] : []), ...removed_children]
    for (const roomId of dropped)
      await this.emit('room.removed', roomId, {
        actor,
        host_node_id: host,
        room: names.get(roomId) ?? roomId,
      })
  }

  /**
   * Synchronous inventory of what unbinding one peer would do to this node's
   * rooms, for the unbind confirmation dialog. It counts exactly what
   * `cleanupPeerBeforeUnbind` acts on: same-host Space children that die with
   * their peer-owned parent Space are not counted twice, rooms whose
   * membership is granted by a remote Space host stay out of the membership
   * count (this unbind cannot revoke those grants), and a room is reported as
   * remotely owned when any local Actor of this node owns it.
   */
  describePeerRoomImpact(peerNodeId: string): {
    hostedMemberRooms: number
    hostedOwnerRooms: number
    remoteHostedRooms: number
    remoteOwnedRooms: number
  } {
    const hostedSpaceOf = (room: RoomRecord) => {
      const parent = this.managedChild(room)
      return parent ? this.hosted.get(parent) : undefined
    }
    let hostedMemberRooms = 0
    let hostedOwnerRooms = 0
    for (const room of this.hosted.values()) {
      if (room.deleted) continue
      const owner = room.members.find((entry) => entry.member_id === room.owner_member_id)
      if (owner?.node_id === peerNodeId) {
        // A same-host child owned by the peer dies with the peer-owned Space
        // that projects it, so only the top-level entry is reported.
        const space = hostedSpaceOf(room)
        const spaceOwner = space?.members.find((entry) => entry.member_id === space.owner_member_id)
        if (space && !space.deleted && spaceOwner?.node_id === peerNodeId) continue
        hostedOwnerRooms++
        continue
      }
      // Space-granted membership on a third-party Space is governed by that
      // Space host, not by this unbind. A room bound to the unbound peer's own
      // Space collapses in `unbindHostedSpaceBinding` and removes the peer.
      if (room.space_access && room.space_access.space_host_node_id !== peerNodeId) continue
      const space = hostedSpaceOf(room)
      if (space && !space.deleted && space.members.some((entry) => entry.node_id === peerNodeId))
        continue
      if (room.members.some((entry) => entry.node_id === peerNodeId)) hostedMemberRooms++
    }
    // One entry per room even when several local Actors hold views of it, and
    // the owned flag must survive an Actor iteration order where a plain
    // member view is seen before the owner's.
    const remoteRooms = new Map<string, { owned: boolean }>()
    for (const view of this.views.values()) {
      if (view.host_node_id !== peerNodeId) continue
      const key = `${view.host_node_id}/${view.room_id}`
      const entry = remoteRooms.get(key) ?? { owned: false }
      if (view.role === 'owner') entry.owned = true
      remoteRooms.set(key, entry)
    }
    let remoteOwnedRooms = 0
    for (const entry of remoteRooms.values()) if (entry.owned) remoteOwnedRooms++
    return {
      hostedMemberRooms,
      hostedOwnerRooms,
      remoteHostedRooms: remoteRooms.size,
      remoteOwnedRooms,
    }
  }

  /**
   * Settle every room relationship with one peer before the underlying trust
   * is revoked. Best-effort notifications to the peer run in parallel under a
   * hard time budget; a black-holed peer can only cost that budget, never the
   * unbind itself. Healthy room members are notified through the durable
   * outbox as usual.
   */
  async cleanupPeerBeforeUnbind(
    peerNodeId: string,
    options: { notifyPeer?: boolean; notifyTimeoutMs?: number } = {},
  ): Promise<{
    removedFromHostedRooms: number
    deletedHostedOwnerRooms: number
    leftRemoteRooms: number
  }> {
    // No frame may be attempted for a node the transport cannot resolve
    // (unbound or disabled): local state still converges in full.
    const notify =
      options.notifyPeer !== false && Boolean(await this.options.resolvePeer?.(peerNodeId))
    const peerTasks: Promise<unknown>[] = []
    const removedFromHostedRooms = new Set<string>()
    const deletedHostedOwnerRooms = new Set<string>()
    const leftRemoteRooms = new Set<string>()
    const hosted = [...this.hosted.values()].filter((room) => !room.deleted)
    const ordered = [
      ...hosted.filter((room) => room.kind === 'space'),
      ...hosted.filter((room) => room.kind !== 'space'),
    ]
    // Scenario ②: rooms this node hosts for the peer as owner die with the
    // unbind — Spaces first, so their children are torn down before standalone
    // rooms are visited.
    for (const room of ordered) {
      if (await this.terminateHostedOwnerRoom(room.room_id, peerNodeId, notify, peerTasks))
        deletedHostedOwnerRooms.add(room.room_id)
    }
    // Scenario ①: ordinary memberships end here; space-bound rooms are left to
    // their Space host because their membership is not ours to grant.
    for (const room of ordered) {
      if (await this.removePeerFromHostedRoom(room.room_id, peerNodeId, notify, peerTasks))
        removedFromHostedRooms.add(room.room_id)
    }
    // Cross-node Space bindings on the unbound peer's Space collapse to the
    // owner, taking every Space-granted member (the peer included) with them.
    for (const room of hosted) {
      if (await this.unbindHostedSpaceBinding(room.room_id, peerNodeId, notify, peerTasks))
        removedFromHostedRooms.add(room.room_id)
    }
    // Scenario ③/④: every view the peer hosts is dropped locally; the peer
    // (while still reachable) gets one transient leave per room it can act on.
    for (const view of [...this.views.values()].filter((v) => v.host_node_id === peerNodeId)) {
      leftRemoteRooms.add(view.room_id)
      if (
        notify &&
        (view.role !== 'owner' || view.member_count <= 1) &&
        // A same-host Space child is left by leaving its Space; a direct
        // `room.leave` there would only bounce off `space_managed_membership`.
        !(view.kind !== 'space' && view.parent_space?.host_node_id === peerNodeId)
      ) {
        const action = view.kind === 'space' ? 'space.leave' : 'room.leave'
        peerTasks.push(
          this.fanOut(() =>
            this.deliver(
              [peerNodeId],
              'peer.room.action',
              {
                action_id: randomUUID(),
                room_id: view.room_id,
                host_node_id: peerNodeId,
                actor: view.actor,
                action,
                params: {},
              } satisfies PeerRoomActionPayload,
              true,
            ),
          ),
        )
      }
      await this.forgetRemoteRoom(view.room_id, peerNodeId, view.actor)
    }
    // Invitations that can no longer complete: tickets the peer signed, and
    // tickets that asked the peer to join some room.
    for (const inv of [...this.invites.values()]) {
      if (
        !['pending', 'pending_join'].includes(inv.status) ||
        (inv.ticket.host.node_id !== peerNodeId && inv.ticket.target_node_id !== peerNodeId)
      )
        continue
      inv.status = 'revoked'
      await this.saveInvite(inv)
      const op = this.pending.get(inv.ticket.invite_id)
      if (op) await this.abandonPending(op, { status: 'revoked', error_code: 'unknown_peer' })
    }
    // A live Space of this node may still hold cross-node links aimed at the
    // unbound peer's child rooms. Drop them now: the grants can never be
    // renewed or acknowledged again, and leaving them in place would make the
    // policy renewal below dial the unbound node outside the notification
    // budget — even for a disabled peer.
    for (const space of [...this.hosted.values()]) {
      if (space.kind !== 'space' || space.deleted) continue
      const peerLinks = Object.entries(space.managed_links ?? {})
        .filter(([linkKey, binding]) => {
          const separator = linkKey.indexOf('/')
          const target = linkKey.slice(0, separator)
          return (
            separator >= 1 &&
            target === peerNodeId &&
            IM_NODE_ID_PATTERN.test(target) &&
            typeof binding === 'string'
          )
        })
        .map(([linkKey, binding]) => ({ linkKey, binding: binding as string }))
      if (!peerLinks.length) continue
      for (const { linkKey, binding } of peerLinks) {
        const child = linkKey.slice(linkKey.indexOf('/') + 1)
        peerTasks.push(
          (async () => {
            if (!notify) return
            await this.deliver(
              [peerNodeId],
              'peer.room.action',
              {
                action_id: randomUUID(),
                room_id: child,
                host_node_id: peerNodeId,
                actor: this.actors[0] ?? 'default',
                action: 'room.space.revoke',
                params: { binding_id: binding, space_room_id: space.room_id },
              } satisfies PeerRoomActionPayload,
              true,
            )
          })().catch(() => undefined),
        )
      }
      await this.locked(space.room_id, async () => {
        const current = this.hosted.get(space.room_id)
        if (!current || current.deleted) return
        const room = structuredClone(current)
        let changed = false
        for (const { linkKey } of peerLinks) {
          if (!room.managed_links?.[linkKey]) continue
          delete room.managed_links[linkKey]
          changed = true
        }
        if (!changed) return
        if (room.managed_links && !Object.keys(room.managed_links).length) delete room.managed_links
        await this.save(room)
      })
    }
    // Residual policy bookkeeping aimed at the peer can never be renewed or
    // acknowledged again.
    for (const [stateKey, ack] of [...this.managedPolicyAcks]) {
      if (ack.target !== peerNodeId) continue
      this.managedPolicyActions.delete(ack.actionId)
      this.managedPolicyAcks.delete(stateKey)
    }
    for (const [stateKey, revoke] of [...this.managedRevokes]) {
      if (revoke.target !== peerNodeId) continue
      this.managedRevokeActions.delete(revoke.actionId)
      this.managedRevokes.delete(stateKey)
    }
    // Third-party managed links and cross-node grants reconcile durably.
    await this.refreshSpacePolicies()
    // One hard budget for every notification to the unbound peer.
    const budget = Math.max(0, options.notifyTimeoutMs ?? 1500)
    if (peerTasks.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(peerTasks),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, budget)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    return {
      removedFromHostedRooms: removedFromHostedRooms.size,
      deletedHostedOwnerRooms: deletedHostedOwnerRooms.size,
      leftRemoteRooms: leftRemoteRooms.size,
    }
  }

  /** Scenario ②: the peer owns a room this node only hosts. Delete it. */
  private async terminateHostedOwnerRoom(
    id: string,
    peerNodeId: string,
    notify: boolean,
    peerTasks: Promise<unknown>[],
  ): Promise<boolean> {
    const outcome = await this.locked(id, async () => {
      const current = this.hosted.get(id)
      if (!current || current.deleted) return undefined
      const owner = current.members.find((entry) => entry.member_id === current.owner_member_id)
      if (owner?.node_id !== peerNodeId) return undefined
      const previous = [...current.members]
      const room = structuredClone(current)
      room.deleted = true
      room.members = []
      for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      const children = room.kind === 'space' ? await this.reconcileChildren(room) : []
      return { room, previous, children }
    })
    if (!outcome) return false
    // Managed links aimed at the unbound peer get one transient revoke and are
    // dropped right away; links to third parties keep the durable revoke path.
    for (const [linkKey, binding] of Object.entries(outcome.room.managed_links ?? {})) {
      const separator = linkKey.indexOf('/')
      const target = linkKey.slice(0, separator)
      if (separator < 1 || target !== peerNodeId || !IM_NODE_ID_PATTERN.test(target)) continue
      const child = linkKey.slice(separator + 1)
      peerTasks.push(
        (async () => {
          if (!notify) return
          await this.deliver(
            [peerNodeId],
            'peer.room.action',
            {
              action_id: randomUUID(),
              room_id: child,
              host_node_id: peerNodeId,
              actor: this.actors[0] ?? 'default',
              action: 'room.space.revoke',
              params: { binding_id: binding, space_room_id: outcome.room.room_id },
            } satisfies PeerRoomActionPayload,
            true,
          )
        })().catch(() => undefined),
      )
      await this.forgetManagedLink(outcome.room.room_id, linkKey)
    }
    await this.fanOut(() => this.snapshots(outcome.room, outcome.previous, undefined, peerNodeId))
    for (const { room, previous } of outcome.children)
      await this.fanOut(() => this.snapshots(room, previous, undefined, peerNodeId))
    // The excluded durable fan-out above never reaches the peer, and the peer
    // processes `removed` per room, so every Space child it held a view of
    // needs its own transient notice or it keeps a zombie child view.
    for (const member of outcome.previous)
      if (member.node_id === peerNodeId)
        peerTasks.push(this.transientRemoved(outcome.room, member, notify))
    for (const { room, previous } of outcome.children)
      for (const member of previous)
        if (member.node_id === peerNodeId)
          peerTasks.push(this.transientRemoved(room, member, notify))
    return true
  }

  /** Scenario ①: the peer is an ordinary member/admin of a room this node hosts. */
  private async removePeerFromHostedRoom(
    id: string,
    peerNodeId: string,
    notify: boolean,
    peerTasks: Promise<unknown>[],
  ): Promise<boolean> {
    const outcome = await this.locked(id, async () => {
      const current = this.hosted.get(id)
      if (!current || current.deleted || current.space_access) return undefined
      if (!current.members.some((entry) => entry.node_id === peerNodeId)) return undefined
      const previous = [...current.members]
      const room = structuredClone(current)
      room.members = room.members.filter((entry) => entry.node_id !== peerNodeId)
      for (const invite of room.invites)
        if (invite.status === 'pending' && invite.ticket.target_node_id === peerNodeId)
          invite.status = 'revoked'
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      // A Space projects its membership into same-host children; the removal
      // cascades to them in the same write pass, keeping Space → child order.
      const children = room.kind === 'space' ? await this.reconcileChildren(room) : []
      return { room, previous, children }
    })
    if (!outcome) return false
    await this.fanOut(() => this.snapshots(outcome.room, outcome.previous, undefined, peerNodeId))
    for (const { room, previous } of outcome.children)
      await this.fanOut(() => this.snapshots(room, previous, undefined, peerNodeId))
    // See the Space-deletion note above: the peer needs a transient notice per
    // child room it held a view of, not just for the Space itself.
    for (const member of outcome.previous)
      if (member.node_id === peerNodeId)
        peerTasks.push(this.transientRemoved(outcome.room, member, notify))
    for (const { room, previous } of outcome.children)
      for (const member of previous)
        if (member.node_id === peerNodeId)
          peerTasks.push(this.transientRemoved(room, member, notify))
    return true
  }

  /** Cross-node binding cleanup: a hosted room tied to the unbound peer's Space. */
  private async unbindHostedSpaceBinding(
    id: string,
    peerNodeId: string,
    notify: boolean,
    peerTasks: Promise<unknown>[],
  ): Promise<boolean> {
    const outcome = await this.locked(id, async () => {
      const current = this.hosted.get(id)
      if (!current || current.deleted) return undefined
      if (current.space_access?.space_host_node_id !== peerNodeId) return undefined
      const previous = [...current.members]
      const room = structuredClone(current)
      delete room.space_access
      delete room.parent_space
      room.members = room.members.filter((entry) => entry.member_id === room.owner_member_id)
      for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
      room.room_state_version++
      addEvent(room, { event_type: 'member_changed' }, this.now())
      await this.save(room)
      return { room, previous }
    })
    if (!outcome) return false
    await this.fanOut(() => this.snapshots(outcome.room, outcome.previous, undefined, peerNodeId))
    for (const member of outcome.previous)
      if (member.node_id === peerNodeId)
        peerTasks.push(this.transientRemoved(outcome.room, member, notify))
    return outcome.previous.some((entry) => entry.node_id === peerNodeId)
  }

  /**
   * One transient `removed` frame per removed member row, best effort. The
   * `ephemeral` flag is what keeps this off the durable outbox: a frame queued
   * for a node that `dropPeerOutbox` just erased could otherwise be re-persisted
   * by an in-flight transport failure after the budget already expired.
   */
  private transientRemoved(room: RoomRecord, member: ActorMember, notify: boolean) {
    if (!notify) return Promise.resolve()
    return this.fanOut(() =>
      this.deliver(
        [member.node_id],
        'peer.room.event',
        {
          room_id: room.room_id,
          event_seq: room.latest_event_seq,
          event_type: 'member_changed',
          actor: member.actor,
          removed: true,
          room_state_version: room.room_state_version,
        },
        true,
      ),
    )
  }

  /** Abort one pending operation without emitting a room result event. */
  private async abandonPending(op: Operation, result: RoomData) {
    await this.locked(PENDING + op.id, async () => {
      if (this.pending.get(op.id) !== op) return
      if (!op.readonly) await this.options.storage.delete(PENDING + op.id)
      this.pending.delete(op.id)
      this.waiters.get(op.id)?.({ ...result, ...tracking(op) })
      this.waiters.delete(op.id)
    })
  }

  private async abandonRoomPending(host: string, room: string, actor: string, keep?: string) {
    for (const op of [...this.pending.values()]) {
      if (op.host !== host || op.room !== room || op.actor !== actor || op.id === keep) continue
      await this.abandonPending(op, { status: 'rejected', error_code: 'room_not_found' })
    }
  }
}
