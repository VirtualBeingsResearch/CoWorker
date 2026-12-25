/** Space grant policy delivery, lease renewal, and revocation. */

import type { ImNodeIdentityPublic, PeerRoomActionPayload } from '../../wire/index.js'
import { IM_NODE_ID_PATTERN, publicImIdentity } from '../../wire/index.js'
import type { RoomData, RoomRecord } from '../roomState.js'
import {
  addEvent,
  addMember,
  canSeeChild,
  memberId,
  requireRoom,
  roomId,
  validActor,
} from '../roomState.js'
import { randomUUID } from 'node:crypto'
import type { ManagedRevoke } from './types.js'
import {
  MAX_SPACE_GRANTS,
  RoomServiceBase,
  SPACE_BINDING_ID,
  SPACE_CLOCK_SKEW_MS,
  SPACE_LEASE_MS,
  SPACE_RENEW_MS,
  SPACE_RETRY_MS,
  managedLinkKey,
} from './shared.js'

export abstract class RoomServiceSpaceGrants extends RoomServiceBase {
  protected async bindRemoteSpace(room: RoomRecord, params: RoomData) {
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

  protected async applyRemoteSpacePolicy(from: string, req: PeerRoomActionPayload) {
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
  protected async applyRemoteSpaceRevoke(from: string, req: PeerRoomActionPayload) {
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

  protected async refreshManagedLinks() {
    for (const space of this.hosted.values()) {
      if (space.kind !== 'space') continue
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

  protected refreshSpacePolicies() {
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
  protected async revokeManagedLinks(space: RoomRecord) {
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
  protected async forgetManagedLink(spaceId: string, linkKey: string) {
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
}
