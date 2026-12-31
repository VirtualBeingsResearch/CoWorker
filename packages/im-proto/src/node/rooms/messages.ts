/** Room operations, message sync, and inbound peer event handling. */

import type {
  PeerEnvelope,
  PeerRoomActionPayload,
  PeerRoomEventPayload,
  PeerRoomInviteResponsePayload,
  PeerRoomMessagePayload,
  PeerRoomPostPayload,
  PeerRoomSyncRequestPayload,
  PeerRoomSyncResponsePayload,
  SignedInviteTicket,
} from '../../wire/index.js'
import {
  publicImIdentity,
  validateImNodeIdentityPublic,
  verifyInviteTicket,
} from '../../wire/index.js'
import { applyGovernance, readActions, readRoom } from '../roomGovernance.js'
import type { ActorMember, RoomData, RoomMessage, RoomRecord, RoomView } from '../roomState.js'
import {
  addEvent,
  addMember,
  appendMessage,
  canSeeChild,
  requireRoom,
  requireWritable,
  roomId,
  viewOf,
} from '../roomState.js'
import { randomUUID } from 'node:crypto'
import type { RoomInvite } from './types.js'
import { SPACE_BINDING_ID, managedLinkKey, resultCode, viewKey } from './shared.js'
import { RoomServiceUnbind } from './unbind.js'

export const SPACE_TAG_POLICY_ACTIONS = new Set([
  'space.tag.delete',
  'space.member.set_tags',
  'space.member.patch_tags',
  'space.room.set_tags',
])

/**
 * Ack error codes proving the remote room can never serve this member again.
 * A Host-signed rejection with one of these may converge the local view.
 */
export const TERMINAL_ROOM_ERRORS = new Set(['not_room_member', 'room_deleted', 'room_not_found'])

export function tagPolicyRemovals(
  previous: RoomRecord,
  next: RoomRecord,
): Record<string, string[]> {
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

export function messageValid(m: RoomData): m is RoomMessage {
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

export function mergeMessage(view: RoomView, m: RoomMessage): boolean {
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

export class RoomService extends RoomServiceUnbind {
  /** Poll one joined remote room at a time, continuing after the caller's previous cursor. */
  async syncNextRemote(actor: string, cursor?: string): Promise<string | undefined> {
    const now = this.now()
    const entries = [...this.views.entries()].filter(
      ([, view]) =>
        view.host_node_id !== this.node &&
        view.actor === actor &&
        (view.space_access_expires_at === undefined || view.space_access_expires_at > now),
    )
    const ordered = entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const next = ordered.find(([key]) => cursor === undefined || key > cursor) ?? ordered[0]
    if (!next) return undefined
    const [key, view] = next
    await this.syncPage(view.room_id, view.host_node_id, actor, view, 2000).catch(() => undefined)
    return key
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

  async action(
    input: Omit<PeerRoomActionPayload, 'action_id'> & { action_id?: string },
    waitMs = 2000,
  ): Promise<RoomData> {
    const id = input.action_id ?? randomUUID(),
      read = readActions.has(input.action)
    if (input.params.force_local === true) return this.forceLocalLeave(input, id, waitMs)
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

  /**
   * The `force_local` escape hatch: unilaterally drop one remote-hosted room
   * from this node when the Host is unbound, disabled, or refuses the request.
   * Never touches locally hosted rooms, so a local owner's `transfer_owner_first`
   * rule stays intact, and the leave frame never carries the internal flag.
   */
  private async forceLocalLeave(
    input: Omit<PeerRoomActionPayload, 'action_id'> & { action_id?: string },
    id: string,
    waitMs: number,
  ): Promise<RoomData> {
    requireRoom(input.action === 'room.leave' || input.action === 'space.leave', 'invalid_params')
    requireRoom(input.host_node_id !== this.node, 'wrong_host')
    this.actor(input.actor)
    const room = roomId(input.room_id)
    // Direct view lookup: a lease that just lapsed must still be droppable.
    if (!this.views.get(viewKey(input.host_node_id, room, input.actor)))
      return { status: 'rejected', error_code: 'not_room_member' }
    // Best-effort transient leave so a live Host learns immediately; the local
    // drop happens regardless of whether this frame reaches anyone.
    if (this.options.sendTransient && (await this.options.resolvePeer?.(input.host_node_id))) {
      const { force_local: _stripped, ...params } = input.params
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.fanOut(() =>
            this.deliver(
              [input.host_node_id],
              'peer.room.action',
              {
                action_id: id,
                room_id: room,
                host_node_id: input.host_node_id,
                actor: input.actor,
                action: input.action,
                params,
              } satisfies PeerRoomActionPayload,
              true,
            ),
          ),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, Math.min(2000, waitMs)))
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    await this.forgetRemoteRoom(room, input.host_node_id, input.actor)
    return { status: 'accepted', action_id: id, room_id: room, local_only: true }
  }

  async sync(room: string, host: string, actor: string, waitMs = 2000) {
    const v = this.peek(room, host, actor)
    requireRoom(v, 'not_room_member')
    return this.syncPage(room, host, actor, v, waitMs)
  }

  protected async broadcastMessage(room: RoomRecord, message: RoomMessage) {
    for (const recipient of this.activeMembers(room)) {
      // A Space action can revoke a grant while a preceding recipient is being sent a message.
      const current = this.hosted.get(room.room_id)
      const member =
        current &&
        !current.deleted &&
        this.activeMembers(current).find((entry) => entry.member_id === recipient.member_id)
      if (!member || member.node_id === this.node || message.seq < member.history_visible_from_seq)
        continue
      const node = member.node_id
      // Isolated per member: one unbound peer must not starve the members after it.
      await this.fanOut(() =>
        this.deliver([node], 'peer.room.message', {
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
        } as unknown as PeerRoomMessagePayload),
      )
    }
  }

  protected async broadcastRoomEvent(room: RoomRecord, event: PeerRoomEventPayload) {
    for (const recipient of this.activeMembers(room)) {
      const current = this.hosted.get(room.room_id)
      const member =
        current &&
        !current.deleted &&
        this.activeMembers(current).find((entry) => entry.member_id === recipient.member_id)
      if (
        !member ||
        member.node_id === this.node ||
        (event.seq !== undefined && event.seq < member.history_visible_from_seq)
      )
        continue
      const node = member.node_id
      await this.fanOut(() =>
        this.deliver([node], 'peer.room.event', {
          ...event,
          actor: member.actor,
        }),
      )
    }
  }

  protected async emitLocalRoomEvent(room: RoomRecord, event: PeerRoomEventPayload) {
    const localRecipients = this.activeMembers(room).filter(
      (member) =>
        member.node_id === this.node &&
        this.actors.includes(member.actor) &&
        (event.seq === undefined || event.seq >= member.history_visible_from_seq),
    )
    if (localRecipients.length > 0) {
      for (const member of localRecipients) {
        await this.fanOut(() =>
          this.emit('room.event', room.room_id, {
            actor: member.actor,
            host_node_id: this.node,
            event,
            room: room.name,
          }),
        )
      }
    } else {
      await this.fanOut(() =>
        this.emit('room.event', room.room_id, {
          host_node_id: this.node,
          event,
          room: room.name,
        }),
      )
    }
  }

  protected applyRoomEventToView(v: RoomView, p: RoomData, strictStaleEdit = false): boolean {
    const msg = v.messages.find((m) => m.message_id === p.message_id)
    if (!msg) return false
    if (p.event_type === 'edit') {
      const nextVersion = Number(p.edit_version)
      if (strictStaleEdit) requireRoom(nextVersion > msg.edit_version, 'stale_event')
      else if (msg.recalled_at || nextVersion <= msg.edit_version) return false
      if (typeof p.content === 'string') {
        msg.content = p.content
      } else {
        const host = this.hosted.get(v.room_id)
        const source = host?.messages.find((m) => m.message_id === p.message_id)
        if (source) msg.content = source.content
      }
      msg.edit_version = nextVersion
      return true
    }
    if (p.event_type === 'recall') {
      if (msg.recalled_at) return false
      msg.content = ''
      msg.attachments = []
      delete msg.extra
      msg.mentions = []
      msg.mention_all = false
      msg.reactions = []
      msg.recalled_at = String(p.recalled_at)
      msg.recalled_by = String(p.recalled_by)
      return true
    }
    if (p.event_type === 'reaction') {
      const emoji = String(p.emoji),
        member_id = String(p.member_id),
        index = msg.reactions.findIndex((r) => r.emoji === emoji && r.member_id === member_id)
      if (p.reaction === 'add' && index < 0) {
        msg.reactions.push({ emoji, member_id })
        return true
      }
      if (p.reaction === 'remove' && index >= 0) {
        msg.reactions.splice(index, 1)
        return true
      }
    }
    return false
  }

  override async receive(envelope: PeerEnvelope): Promise<boolean> {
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
            const duplicate = r.messages.find(
              (x) =>
                x.client_msg_id === payload.client_msg_id &&
                x.speaker_node_id === from &&
                x.speaker_actor === payload.speaker_actor,
            )
            if (duplicate) return { room: r, message: duplicate, duplicate: true }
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
          if (outcome.previous)
            await this.fanOut(() => this.snapshots(outcome.room, outcome.previous!))
          await this.fanOut(() => this.broadcastMessage(outcome.room, outcome.message))
          if (!outcome.duplicate) {
            const localRecipients = this.activeMembers(outcome.room).filter(
              (member) =>
                member.node_id === this.node &&
                this.actors.includes(member.actor) &&
                outcome.message.seq >= member.history_visible_from_seq,
            )
            if (localRecipients.length > 0) {
              for (const member of localRecipients) {
                await this.fanOut(() =>
                  this.emit('room.message', payload.room_id, {
                    actor: member.actor,
                    host_node_id: this.node,
                    message: outcome.message,
                    room: outcome.room.name,
                  }),
                )
              }
            } else {
              await this.fanOut(() =>
                this.emit('room.message', payload.room_id, {
                  host_node_id: this.node,
                  message: outcome.message,
                  room: outcome.room.name,
                }),
              )
            }
          }
          await this.deliver([from], 'peer.room.post_ack', {
            client_msg_id: payload.client_msg_id,
            room_id: payload.room_id,
            host_node_id: this.node,
            status: outcome.duplicate ? 'duplicate' : 'accepted',
            message_id: outcome.message.message_id,
            seq: outcome.message.seq,
            accepted_at: outcome.message.created_at,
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
            const errorCode = String(p.error_code)
            const terminal =
              p.status === 'rejected' &&
              op.host !== this.node &&
              TERMINAL_ROOM_ERRORS.has(errorCode)
            // Drop the dead view (and emit `room.removed`) before the caller's
            // promise resolves; the op itself finishes last with the rejection.
            if (terminal) await this.convergeDeadRoom(op.room, op.host, op.actor, op.id, true)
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
          if (added)
            await this.emit('room.message', v.room_id, {
              actor,
              host_node_id: v.host_node_id,
              message,
              room: v.name,
            })
          return true
        }
        case 'peer.room.action': {
          const req = p as unknown as PeerRoomActionPayload
          requireRoom(req.host_node_id === this.node, 'wrong_host')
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
            const eventsBefore = r.events.length
            const result = applyGovernance(r, m, req.action, params, now)
            const messageEvents = r.events
              .slice(eventsBefore)
              .filter(
                (entry) =>
                  entry.event_type === 'edit' ||
                  entry.event_type === 'recall' ||
                  entry.event_type === 'reaction',
              )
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
            return { ok: true, result, room: r, previous, children, messageEvents }
          })
          if (outcome?.room?.kind === 'space') await this.fanOut(() => this.refreshSpacePolicies())
          if (outcome?.room)
            await this.fanOut(() => this.snapshots(outcome.room!, outcome.previous!))
          for (const { room, previous, removals } of outcome.children ?? [])
            await this.fanOut(() => this.snapshots(room, previous, removals))
          if (outcome?.room && outcome.messageEvents?.length) {
            for (const roomEvent of outcome.messageEvents) {
              await this.fanOut(() => this.broadcastRoomEvent(outcome.room!, roomEvent))
              await this.emitLocalRoomEvent(outcome.room!, roomEvent)
            }
          }
          if (outcome?.inviteDelivery) {
            await this.fanOut(() =>
              this.deliver([outcome.inviteDelivery!.target_node_id], 'peer.room.invite_delivery', {
                ticket: outcome.inviteDelivery!.ticket,
                inviter_note: outcome.inviteDelivery!.inviter_note,
              }),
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
          if (op?.type === 'peer.room.action' || op?.type === 'peer.room.sync_request') {
            if (op.host !== from || op.room !== p.room_id) return false
            const errorCode = String(p.error_code)
            // A Host-signed terminal failure proves this local view is dead.
            // `not_room_member` may also describe a *target parameter* (kick,
            // tag, transfer), so only ops that speak about the caller itself may
            // converge on it; `room_deleted`/`room_not_found` are unconditional.
            const leaveOp =
              op.type === 'peer.room.action' &&
              ['room.leave', 'space.leave'].includes(String(op.payload.action))
            const terminal =
              !p.ok &&
              op.host !== this.node &&
              (errorCode === 'room_deleted' ||
                errorCode === 'room_not_found' ||
                (errorCode === 'not_room_member' &&
                  (op.type === 'peer.room.sync_request' || leaveOp)))
            // Drop the dead view (and emit `room.removed` for involuntary
            // failures) before the caller's promise resolves.
            if (terminal) await this.convergeDeadRoom(op.room, op.host, op.actor, op.id, !leaveOp)
            if (terminal && leaveOp)
              // The caller's intent (leaving) is fulfilled even though the Host
              // could not process it: converge instead of wedging the leave.
              await this.finish(op, {
                status: 'accepted',
                room_id: p.room_id,
                local_only: true,
                result: { room_id: p.room_id, converged_from: errorCode },
              })
            else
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
          let applied = false
          if (p.event_type === 'edit' || p.event_type === 'recall' || p.event_type === 'reaction') {
            if (!v.messages.some((m) => m.message_id === p.message_id)) return false
            applied = this.applyRoomEventToView(v, p, p.event_type === 'edit')
          }
          v.sync_after_event_seq = Number(p.event_seq)
          await this.saveView(v)
          if (applied) {
            await this.emit('room.event', v.room_id, {
              actor,
              host_node_id: v.host_node_id,
              event: p,
              room: v.name,
            })
          }
          return true
        }
        case 'peer.room.invite_delivery': {
          const ticket = p.ticket as SignedInviteTicket
          requireRoom(ticket.host.node_id === from, 'wrong_inviter')
          // A delivery addressed to the hosting node loops back from that node
          // itself: the ticket is our own signature, so it needs no pairing.
          const trusted =
            ticket.host.node_id === this.node
              ? publicImIdentity(this.options.identity)
              : await this.options.resolvePeer?.(ticket.host.node_id)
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
            if (result.room.kind === 'space') await this.fanOut(() => this.refreshSpacePolicies())
            await this.deliver([from], 'peer.room.invite_confirmed', {
              invite_id: req.invite_id,
              room_id: req.room_id,
              host_node_id: this.node,
              status: 'joined',
              room_snapshot: viewOf(result.room, result.member, false),
              room_state_version: result.room.room_state_version,
              history_visible_from_seq: result.member.history_visible_from_seq,
            })
            await this.fanOut(() => this.snapshots(result.room, result.previous))
            for (const { room, previous } of result.children)
              await this.fanOut(() => this.snapshots(room, previous))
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
          const r = this.host(req.room_id),
            cursor = req.cursor
          requireRoom(!r.deleted, 'room_not_found')
          const m = this.requireMember(r, from, req.actor)
          const messages = r.messages
            .filter((x) => x.seq > cursor.after_seq && x.seq >= m.history_visible_from_seq)
            .slice(0, Math.min(500, Math.max(1, req.limit ?? 100)))
          const events = r.events.filter(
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
          await this.fanOut(() =>
            this.deliver(
              [from],
              'peer.room.sync_response',
              response,
              Boolean(this.options.sendTransient),
            ),
          )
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
            op.room !== p.room_id
          )
            return false
          const snapshot = p.room_snapshot as RoomData | undefined
          if (snapshot && (snapshot.room_id !== op.room || snapshot.host_node_id !== op.host))
            return false
          if (snapshot) await this.acceptView(from, actor, snapshot)
          const v = this.peek(String(p.room_id), from, actor)
          if (!v) return false
          const newlyAdded: RoomMessage[] = []
          for (const raw of p.messages as RoomData[]) {
            const m = raw as unknown as RoomMessage
            if (messageValid(m) && m.seq >= v.history_visible_from_seq) {
              if (mergeMessage(v, m)) newlyAdded.push(m)
            }
          }
          const appliedEvents: RoomData[] = []
          const rawEvents = Array.isArray(p.events) ? (p.events as RoomData[]) : []
          for (const ev of rawEvents) {
            if (Number(ev.event_seq) <= v.sync_after_event_seq) continue
            if (
              ev.event_type === 'edit' ||
              ev.event_type === 'recall' ||
              ev.event_type === 'reaction'
            ) {
              if (this.applyRoomEventToView(v, ev, false)) appliedEvents.push(ev)
            }
          }
          v.latest_event_seq = Math.max(v.latest_event_seq, Number(p.latest_event_seq) || 0)
          v.sync_after_event_seq = Math.max(v.sync_after_event_seq, Number(p.latest_event_seq) || 0)
          await this.saveView(v)
          for (const message of newlyAdded) {
            await this.fanOut(() =>
              this.emit('room.message', v.room_id, {
                actor,
                host_node_id: v.host_node_id,
                message,
                room: v.name,
                synced: true,
              }),
            )
          }
          for (const ev of appliedEvents) {
            await this.fanOut(() =>
              this.emit('room.event', v.room_id, {
                actor,
                host_node_id: v.host_node_id,
                event: ev,
                room: v.name,
                synced: true,
              }),
            )
          }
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
        await this.fanOut(() =>
          this.deliver(
            [from],
            'peer.room.action_ack',
            {
              action_id: req.sync_id,
              room_id: req.room_id,
              ok: false,
              error_code: resultCode(error),
            },
            Boolean(this.options.sendTransient),
          ),
        )
      }
      return true
    }
  }
}
