import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { ImRuntime } from './runtime.js'
import {
  formatImAddress,
  parseImAddress,
  type ImAddress,
  type PeerEnvelope,
} from '@virtualbeings/im-proto/wire'
import {
  isImAttachmentManifest,
  type ImAttachmentManifest,
  type NodeEvent,
  type RoomInvite,
  type RoomMessage,
  type RoomView,
} from '@virtualbeings/im-proto/node'
import type { IncomingAttachment } from '../context/incomingContent.js'
import { shortLocalTime } from '../runtime/localTime.js'
import type { AttentionMode } from '../attention/types.js'
import type { ImTrafficEvent, ImTrafficRecorder } from './tools.js'
import type {
  AttentionChannelAccess,
  AttentionRouter,
  TrayInviteItem,
  TrayNoticeItem,
} from '../attention/router.js'
import {
  matchesOwnerMention,
  type MailboxMessage,
  type MailboxStore,
} from '../attention/mailbox.js'

const MAX_INLINE_ATTACHMENT_BYTES = 10 * 1024 * 1024
const PUSH_WAIT_MS = 250
const PUSH_POLL_MS = 25

function safeReceivedFilename(raw: string): string {
  const cleaned = [...path.basename(raw)]
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .filter((ch) => !'<>:"|?*'.includes(ch) && ch !== '/' && ch !== '\\')
    .join('')
    .trim()
  return cleaned.slice(0, 120) || 'attachment'
}

export interface ImAttentionBridgeOptions {
  runtime: ImRuntime
  router: AttentionRouter
  mailbox: MailboxStore
  now?: () => Date
  /** Optional directory where decrypted IM DM attachments are materialized for the agent. */
  receivedAttachmentsDir?: string
  /** Optional metadata-only traffic recorder for the administration audit. */
  traffic?: ImTrafficRecorder
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function roomChannel(roomId: string, hostNodeId: string): string {
  return `room:${roomId}@${hostNodeId}`
}

function roomDmChannel(roomId: string, hostNodeId: string, actors: readonly string[]): string {
  return `room_dm:${roomId}@${hostNodeId}:${[...actors].sort().map(encodeURIComponent).join(':')}`
}

function peerChannel(nodeId: string, actor: string): string {
  return `peer:${nodeId}:${actor}`
}

type ExactRoomDmAddress = Extract<ImAddress, { participants: unknown }>

type ParsedRoomAddress =
  | { kind: 'room'; roomId: string; hostNodeId: string }
  | { kind: 'room_dm'; roomId: string; hostNodeId: string; actors: string[] }
  | ExactRoomDmAddress

function parseRoomAddress(channel: string): ParsedRoomAddress | null {
  const room = roomAddress(channel)
  if (room) return { kind: 'room', ...room }
  const roomDm = roomDmAddress(channel)
  if (roomDm) return { kind: 'room_dm', ...roomDm }
  try {
    const address = parseImAddress(channel)
    return address.kind === 'room_dm' && 'participants' in address ? address : null
  } catch {
    return null
  }
}

function scopedDmId(
  kind: 'msg' | 'event',
  channel: string,
  origin: string,
  actor: string,
  id: string,
): string {
  const key = createHash('sha256')
    .update(JSON.stringify([channel, origin, actor, id]))
    .digest('hex')
  return `im_room_dm_${kind}_${key}`
}

function roomAddress(channel: string): { roomId: string; hostNodeId: string } | null {
  const match = /^room:([^@]+)@([^@]+)$/.exec(channel)
  return match ? { roomId: match[1]!, hostNodeId: match[2]! } : null
}

function roomDmAddress(
  channel: string,
): { roomId: string; hostNodeId: string; actors: string[] } | null {
  const match = /^room_dm:([^@]+)@([^@:]+):([^:]+):([^:]+)$/.exec(channel)
  if (!match) return null
  try {
    return {
      roomId: match[1]!,
      hostNodeId: match[2]!,
      actors: [decodeURIComponent(match[3]!), decodeURIComponent(match[4]!)],
    }
  } catch {
    return null
  }
}

function speakerKind(actor: string): MailboxMessage['speaker_kind'] {
  if (actor === 'main') return 'main'
  if (actor.startsWith('sprite:')) return 'sprite'
  return 'peer'
}

function isMentioned(message: RoomMessage, owner: string, localNodeId: string): boolean {
  if (message.mention_all) return true
  return matchesOwnerMention(message.mentions, owner, localNodeId)
}

function roomInfo(room: RoomView): Record<string, unknown> {
  return {
    announcement: room.announcement ?? null,
    read_receipts_enabled: room.read_receipts_enabled,
  }
}

/** Bridges authenticated IM traffic into the per-actor attention mailbox. */
export class ImAttentionBridge {
  private readonly runtime: ImRuntime
  private readonly router: AttentionRouter
  private readonly mailbox: MailboxStore
  private readonly now: () => Date
  private readonly receivedAttachmentsDir?: string
  private readonly traffic: ImTrafficRecorder | null
  private readonly notices = new Map<string, TrayNoticeItem[]>()
  private nextNoticeSeq = 1
  private readonly autoHopCounts = new Map<string, number>()
  private readonly pendingDeliveries = new Set<Promise<void>>()
  private readonly pendingRoomDeliveries = new Map<string, Promise<void>>()
  private readonly unsubscribe: Array<() => void> = []
  private readonly unbind: () => void
  private closed = false

  constructor(options: ImAttentionBridgeOptions) {
    this.runtime = options.runtime
    this.router = options.router
    this.mailbox = options.mailbox
    this.mailbox.setLocalImNodeId(this.runtime.identity.node_id)
    this.now = options.now ?? (() => new Date())
    this.receivedAttachmentsDir =
      options.receivedAttachmentsDir ??
      (options.runtime.attachments?.rootDir
        ? path.join(options.runtime.attachments.rootDir, '..', 'received')
        : undefined)
    this.traffic = options.traffic ?? null
    this.unbind = this.router.bindIm(
      this.getChannelAccess,
      {
        getInvites: (owner) => this.trayInvites(owner),
        getNotices: (owner) => this.trayNotices(owner),
        consumeNotices: (owner, ids) => this.consumeNotices(owner, ids),
      },
      (owner, message) => this.renderInbound(owner, message),
    )
    this.unsubscribe.push(this.runtime.onEvent((event) => this.onEvent(event)))
    this.unsubscribe.push(this.runtime.onEnvelope((envelope) => this.onEnvelope(envelope)))
    this.unsubscribe.push(
      this.router.onDeliveredRead((ownerId, channel, messages) =>
        this.syncReadReceipt(ownerId, channel, messages),
      ),
    )
  }

  /** Emits one traffic metadata event; recording must never break message delivery. */
  private recordTraffic(event: ImTrafficEvent): void {
    if (!this.traffic) return
    try {
      this.traffic(event)
    } catch {
      // Traffic metadata must never break message delivery.
    }
  }

  /**
   * Syncs a local read cursor back to an IM room when the room has
   * `read_receipts_enabled` turned on. Wired to both automatic deliveries
   * (`onDeliveredRead`) and explicit `read_unread` calls (`AttentionControl.onRead`).
   */
  async syncReadReceipt(
    ownerId: string,
    channel: string,
    messages: readonly MailboxMessage[],
  ): Promise<void> {
    if (this.closed || messages.length === 0 || !channel.startsWith('room:')) return
    if (typeof this.runtime.rooms.action !== 'function') return
    const address = roomAddress(channel)
    if (!address) return
    const room = this.runtime.rooms.peek(address.roomId, address.hostNodeId, ownerId)
    if (!room || !room.read_receipts_enabled || room.archived) return
    let maxSeq = 0
    for (const item of messages) {
      if (item.seq > maxSeq) maxSeq = item.seq
    }
    const clamped = Math.min(maxSeq, room.latest_seq)
    if (!Number.isSafeInteger(clamped) || clamped < room.history_visible_from_seq) return
    const selfMember = room.members?.find(
      (member) => member.node_id === this.runtime.identity.node_id && member.actor === ownerId,
    )
    if (selfMember && selfMember.last_read_seq >= clamped) return
    const result = await this.runtime.rooms.action({
      room_id: address.roomId,
      host_node_id: address.hostNodeId,
      actor: ownerId,
      action: 'read_cursor',
      params: { seq: clamped },
    })
    if (result?.status === 'rejected' && result.error_code !== 'receipts_disabled') {
      throw new Error(
        `IM read_cursor sync rejected (${String(result.error_code ?? 'unknown')}) for ${channel}`,
      )
    }
  }

  private readonly getChannelAccess: AttentionChannelAccess = (owner, channel, publicSummary) => {
    if (channel.startsWith('peer:')) {
      const suffix = channel.slice('peer:'.length)
      const colon = suffix.indexOf(':')
      if (colon < 1 || suffix.slice(colon + 1) !== owner) return null
      const floor = this.mailbox.getRecipientVisibilityFloor(owner, channel)
      return { minSeq: floor ?? 1 }
    }
    const address = parseRoomAddress(channel)
    if (!address) return null
    if ('participants' in address) {
      const local = this.runtime.identity.node_id
      const [left, right] = address.participants
      const own = (endpoint: typeof left) => endpoint.node_id === local && endpoint.actor === owner
      if (own(left) === own(right)) return null
      const other = own(left) ? right : left
      const room = this.runtime.rooms.memberDmRoomView(
        address.room_id,
        other.node_id,
        local,
        other.actor,
        owner,
        address.host_node_id,
      )
      if (!room) return null
      // A private DM has its own mailbox sequence, independent of the public room timeline.
      const floor = this.mailbox.getRecipientVisibilityFloor(owner, channel)
      return { minSeq: floor ?? 1, room: roomInfo(room) }
    }
    if (address.kind === 'room_dm' && !address.actors.includes(owner)) return null
    const room = this.runtime.rooms.peek(address.roomId, address.hostNodeId, owner)
    if (!room) return null
    if (address.kind === 'room_dm' && !room.allow_member_dm) return null
    if (publicSummary && !channel.startsWith('room:') && !channel.startsWith('room_dm:'))
      return null
    return {
      minSeq: room.history_visible_from_seq,
      room: roomInfo(room),
    }
  }

  private trayInvites(owner: string): TrayInviteItem[] {
    return this.runtime.rooms.peekInvites(owner).map((invite) => ({
      id: invite.ticket.invite_id,
      line: this.inviteLine(invite),
    }))
  }

  private trayNotices(owner: string): TrayNoticeItem[] {
    return [...(this.notices.get(owner) ?? [])]
  }

  private consumeNotices(owner: string, ids: readonly string[]): void {
    if (ids.length === 0) return
    const existing = this.notices.get(owner)
    if (!existing || existing.length === 0) return
    const consumed = new Set(ids)
    const remaining = existing.filter((item) => !consumed.has(item.id))
    if (remaining.length === 0) this.notices.delete(owner)
    else this.notices.set(owner, remaining)
  }

  private roomAttentionMode(owner: string, channel: string): AttentionMode {
    let cursor = this.mailbox.getCursor(owner, channel)
    if (cursor.updated_at === '') {
      cursor = this.mailbox.setChannelMode(owner, channel, 'mention_or_badge')
    }
    return cursor.attention_mode
  }

  private inviteLine(invite: RoomInvite): string {
    const ticket = invite.ticket
    return tr('im.tray_invite_line', {
      invite_id: ticket.invite_id,
      room: ticket.room_name,
      kind: ticket.room_kind,
      host: ticket.host.node_id,
      inviter: ticket.inviter_actor ?? ticket.inviter_node_id,
      note: invite.inviter_note ?? '',
      expires_local: shortLocalTime(ticket.expires_at),
    })
  }

  private pushNotice(owner: string, line: string): void {
    const items = this.notices.get(owner) ?? []
    const id = `notice_${this.nextNoticeSeq++}`
    items.push({ id, text: line })
    this.notices.set(owner, items.slice(-20))
    this.router.refreshTray(owner)
  }

  private async onEnvelope(envelope: PeerEnvelope): Promise<void> {
    if (this.closed || envelope.type !== 'peer.dm') return
    const payload = envelope.payload
    const local = this.runtime.identity.node_id
    const exact = payload.to_node_id !== undefined
    if (exact && (payload.to_node_id !== local || !payload.room_id || !payload.host_node_id)) return
    if (!payload || typeof payload.content !== 'string' || !payload.from_actor || !payload.to_actor)
      return
    const owner = payload.to_actor
    if (!this.runtime.actors().includes(owner)) return
    const direct = !payload.room_id
    let channel: string
    let label: string
    let directSpeakerId: string | undefined
    if (payload.room_id) {
      const room = this.runtime.rooms.memberDmRoomView(
        payload.room_id,
        envelope.from_node_id,
        this.runtime.identity.node_id,
        payload.from_actor,
        payload.to_actor,
        payload.host_node_id,
      )
      if (!room) return
      if (exact) {
        try {
          channel = formatImAddress({
            kind: 'room_dm',
            room_id: room.room_id,
            host_node_id: room.host_node_id,
            participants: [
              { node_id: envelope.from_node_id, actor: payload.from_actor },
              { node_id: local, actor: owner },
            ],
          })
        } catch {
          return
        }
      } else {
        channel = roomDmChannel(room.room_id, room.host_node_id, [payload.from_actor, owner])
      }
      label = tr('im.room_dm_label', { room: room.name })
    } else {
      try {
        directSpeakerId = formatImAddress({
          kind: 'peer',
          node_id: envelope.from_node_id,
          actor: payload.from_actor,
        })
      } catch {
        return
      }
      channel = peerChannel(envelope.from_node_id, owner)
      label = tr('im.peer_summary', { name: payload.from_name, state: tr('im.online') })
    }
    const createdAt =
      typeof envelope.timestamp === 'string' ? envelope.timestamp : this.now().toISOString()
    const eventId = exact
      ? scopedDmId('event', channel, envelope.from_node_id, payload.from_actor, envelope.event_id)
      : envelope.event_id
    if (exact && this.mailbox.getMessageByEventId(eventId)) return
    const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : []
    const manifests = rawAttachments.filter((item): item is ImAttachmentManifest =>
      isImAttachmentManifest(item),
    )
    const deliver = async () => {
      if (this.closed) return
      const { attachments, unavailable } = await this.materializeAttachments(manifests)
      if (this.closed) return
      const fallbackText = unavailable
        .map((filename) => tr('im.dm_attachment_unavailable', { filename }))
        .join('\n')
      const content =
        payload.content && fallbackText
          ? `${payload.content}\n${fallbackText}`
          : payload.content || fallbackText
      if (!content.trim() && attachments.length === 0) return
      const message = this.mailbox.appendMessage({
        channel_key: channel,
        channel_label: label,
        speaker_kind: 'peer',
        // The router uses speaker_id as the inbound reply address.
        speaker_id: exact
          ? channel
          : (directSpeakerId ?? `${envelope.from_node_id}:${payload.from_actor}`),
        speaker_name: payload.from_name || payload.from_actor,
        content,
        attachments,
        recipient_owner_ids: [owner],
        message_id: exact
          ? scopedDmId('msg', channel, envelope.from_node_id, payload.from_actor, payload.dm_id)
          : payload.dm_id,
        event_id: eventId,
        created_at: createdAt,
        extra: {
          ...(payload.extra ?? {}),
          im: true,
          ...(direct ? {} : { room_dm: true, room_id: payload.room_id }),
          ...(exact
            ? { sender_node_id: envelope.from_node_id, sender_actor: payload.from_actor }
            : {}),
        },
      })
      if (message.event_id !== eventId) return
      await this.router.routeInbound(owner, message, {
        is_mention: true,
        is_direct: true,
        attention_mode: this.roomAttentionMode(owner, channel),
        source: 'im',
        ...(payload.room_id ? { room_id: payload.room_id, reply_participant_id: channel } : {}),
      })
      this.recordTraffic({ direction: 'inbound', participant_id: channel, status: 'received' })
    }
    // Detach only when attachments need chunk reception/decryption so the HTTP 202
    // ACK for `peer.dm` returns immediately and lets the sender push `peer.blob.chunk`.
    if (manifests.length > 0 && this.runtime.attachments && this.receivedAttachmentsDir) {
      const job = deliver()
        .catch(() => undefined)
        .finally(() => {
          this.pendingDeliveries.delete(job)
        })
      this.pendingDeliveries.add(job)
      return
    }
    await deliver()
  }

  private async materializeAttachments(
    manifests: readonly ImAttachmentManifest[],
  ): Promise<{ attachments: IncomingAttachment[]; unavailable: string[] }> {
    const service = this.runtime.attachments
    const dir = this.receivedAttachmentsDir
    if (!manifests.length) return { attachments: [], unavailable: [] }
    if (!service || !dir) {
      return { attachments: [], unavailable: manifests.map((item) => item.filename) }
    }
    mkdirSync(dir, { recursive: true })
    const attachments: IncomingAttachment[] = []
    const unavailable: string[] = []
    for (const manifest of manifests) {
      if (this.closed) break
      const destPath = path.join(
        dir,
        `${manifest.attachment_id}_${safeReceivedFilename(manifest.filename)}`,
      )
      try {
        if (!existsSync(destPath)) {
          // Give the sender a short window to push chunks after receiving 202 before pulling.
          const deadline = Date.now() + PUSH_WAIT_MS
          while (
            !this.closed &&
            service.cachedBytes(manifest) < manifest.size &&
            Date.now() < deadline
          ) {
            await new Promise((resolve) => setTimeout(resolve, PUSH_POLL_MS))
          }
          if (this.closed) break
          await service.readToFile(manifest, destPath)
        }
        const inlineable =
          manifest.size <= MAX_INLINE_ATTACHMENT_BYTES &&
          (manifest.media_type.startsWith('image/') || manifest.media_type === 'application/pdf')
        const data = inlineable ? readFileSync(destPath).toString('base64') : null
        attachments.push({
          filename: manifest.filename,
          media_type: manifest.media_type,
          saved_path: destPath,
          data,
        })
      } catch {
        unavailable.push(manifest.filename)
      }
    }
    return { attachments, unavailable }
  }

  private async onEvent(event: NodeEvent): Promise<void> {
    if (this.closed) return
    const details = record(event.details)
    if (event.type === 'room.message' && event.room_id) {
      await this.onRoomMessage(event.room_id, details)
      return
    }
    if (event.type === 'room.event' && event.room_id) {
      this.onRoomEvent(event.room_id, details)
      return
    }
    if (event.type === 'room.invite' || event.type === 'room.invite.result') {
      const owner = typeof details['actor'] === 'string' ? details['actor'] : ''
      if (!owner) return
      const status = String(details['status'] ?? '')
      if (status === 'expired' || status === 'rejected' || status === 'revoked') {
        const ticket = record(details['ticket'])
        this.pushNotice(
          owner,
          tr('im.invite_failed', {
            invite_id: String(ticket['invite_id'] ?? details['invite_id'] ?? ''),
            room: String(ticket['room_name'] ?? ''),
            reason: tr(`im.invite_status_${status}`),
          }),
        )
      } else {
        this.router.refreshTray(owner)
        if (status === 'joined' && details['autoJoined'] === true) {
          const ticket = record(details['ticket'])
          this.pushNotice(
            owner,
            tr('im.joined_silently', {
              kind: String(ticket['room_kind'] ?? ''),
              room: String(ticket['room_name'] ?? ''),
              inviter: String(ticket['inviter_actor'] ?? ticket['inviter_node_id'] ?? ''),
              channel_id: roomChannel(
                event.room_id ?? String(ticket['room_id'] ?? ''),
                String(record(ticket['host'])['node_id'] ?? ''),
              ),
            }),
          )
        }
      }
      return
    }
    if (event.type === 'room.result') this.onRoomResult(event, details)
  }

  private async onRoomMessage(roomId: string, details: Record<string, unknown>): Promise<void> {
    const message = details['message'] as RoomMessage | undefined
    if (!message || typeof message.message_id !== 'string' || !Number.isSafeInteger(message.seq))
      return
    const actorHint = typeof details['actor'] === 'string' ? details['actor'].trim() : ''
    const hostHint =
      typeof details['host_node_id'] === 'string' && details['host_node_id'].trim()
        ? details['host_node_id'].trim()
        : undefined
    const localActors = this.runtime.actors()
    const isLocalActor = actorHint.length > 0 && localActors.includes(actorHint)
    const resolveForOwner = (owner: string, host?: string): RoomView[] => {
      if (host) {
        const room = this.runtime.rooms.peek(roomId, host, owner)
        return room ? [room] : []
      }
      return this.runtime.rooms.list(owner).filter((candidate) => candidate.room_id === roomId)
    }

    let candidates: Array<{ owner: string; room: RoomView }>
    if (isLocalActor) {
      const host = hostHint ?? this.roomHost(roomId, actorHint)
      const room = this.runtime.rooms.peek(roomId, host, actorHint)
      if (!room) {
        candidates = []
      } else if (
        message.speaker_node_id === this.runtime.identity.node_id ||
        room.host_node_id === this.runtime.identity.node_id
      ) {
        // Fan out to every local member of a locally hosted or locally spoken room;
        // duplicate deliveries across emitted events are deduped below via `mailbox.addRecipient`.
        candidates = localActors.flatMap((owner) => {
          const ownRoom = this.runtime.rooms.peek(roomId, room.host_node_id, owner)
          return ownRoom ? [{ owner, room: ownRoom }] : []
        })
      } else {
        candidates = [{ owner: actorHint, room }]
      }
    } else {
      // Missing or remote-speaker `actor` hint (e.g. a locally hosted room receiving a remote post):
      // resolve every local actor that is a member of this room.
      candidates = localActors.flatMap((owner) =>
        resolveForOwner(owner, hostHint).map((room) => ({ owner, room })),
      )
    }
    const eligible: Array<{ owner: string; room: RoomView }> = []
    const handled = new Set<string>()
    for (const { owner, room } of candidates) {
      if (!owner || handled.has(owner)) continue
      handled.add(owner)
      if (!this.runtime.actors().includes(owner) || room.history_visible_from_seq > message.seq)
        continue
      // Suppress only the exact local speaker echo; other local actors still receive it.
      if (
        message.speaker_node_id === this.runtime.identity.node_id &&
        message.speaker_actor === owner
      )
        continue
      eligible.push({ owner, room })
    }
    if (eligible.length === 0) return

    const rawAttachments = Array.isArray(message.attachments) ? message.attachments : []
    const manifests = rawAttachments.filter((item): item is ImAttachmentManifest =>
      isImAttachmentManifest(item),
    )
    if (manifests.length > 0 && this.runtime.attachments) {
      const hostNodeId = eligible[0]!.room.host_node_id
      for (const manifest of manifests) {
        if (hostNodeId === this.runtime.identity.node_id) {
          const verified =
            this.runtime.rooms.hostedAttachment?.(
              roomId,
              manifest.attachment_id,
              message.speaker_node_id,
            ) ??
            (manifest.room_id === roomId &&
            manifest.target_node_id === hostNodeId &&
            manifest.source_node_id === message.speaker_node_id
              ? manifest
              : undefined)
          if (verified) this.runtime.attachments.registerManifest(verified)
        } else if (
          manifest.room_id === roomId &&
          manifest.target_node_id === hostNodeId &&
          manifest.source_node_id === message.speaker_node_id
        ) {
          this.runtime.attachments.registerManifest(manifest)
        }
      }
    }

    const deliver = async () => {
      if (this.closed) return
      const existingBefore = this.mailbox.getMessage(message.message_id)
      const { attachments, unavailable } =
        existingBefore || manifests.length === 0
          ? { attachments: [] as IncomingAttachment[], unavailable: [] as string[] }
          : await this.materializeAttachments(manifests)
      if (this.closed) return
      const fallbackText = unavailable
        .map((filename) => tr('im.dm_attachment_unavailable', { filename }))
        .join('\n')
      const content =
        message.content && fallbackText
          ? `${message.content}\n${fallbackText}`
          : message.content || fallbackText
      if (!existingBefore && !content.trim() && attachments.length === 0) return

      let routedOwners = 0
      for (const { owner, room } of eligible) {
        const channel = roomChannel(room.room_id, room.host_node_id)
        const existing = this.mailbox.getMessage(message.message_id)
        if (existing) {
          if (!this.mailbox.addRecipient(message.message_id, owner)) continue
        } else {
          this.mailbox.appendMessage({
            channel_key: channel,
            channel_label: room.name,
            speaker_kind: speakerKind(message.speaker_actor),
            speaker_id: `peer:${message.speaker_node_id}:${message.speaker_actor}`,
            speaker_name: message.speaker_name || message.speaker_actor,
            content,
            attachments,
            mentions: message.mentions ?? [],
            recipient_owner_ids: [owner],
            canonical_seq: message.seq,
            message_id: message.message_id,
            event_id: `im:${room.host_node_id}:${room.room_id}:${message.message_id}`,
            created_at: message.created_at,
            reply_to_id: message.reply_to_id ?? null,
            thread_root_id: message.thread_root_id ?? null,
            extra: { ...(message.extra ?? {}), im: true, mention_all: message.mention_all },
          })
        }
        const stored = this.mailbox.getMessage(message.message_id)
        if (!stored) continue
        const hopKey = `${owner}\u0000${room.room_id}`
        let forceBadge = false
        if (message.extra?.['auto_generated'] === true) {
          const hops = (this.autoHopCounts.get(hopKey) ?? 0) + 1
          this.autoHopCounts.set(hopKey, hops)
          const limit = this.runtime.settings().max_auto_hops
          if (limit > 0 && hops >= limit) forceBadge = true
        } else {
          this.autoHopCounts.delete(hopKey)
        }
        await this.router.routeInbound(owner, stored, {
          is_mention: isMentioned(message, owner, this.runtime.identity.node_id),
          is_direct: false,
          force_badge: forceBadge,
          attention_mode: this.roomAttentionMode(owner, channel),
          reply_participant_id: channel,
          source: 'im',
          room_id: room.room_id,
        })
        routedOwners += 1
      }
      // One record per room message, not per receiving owner: the audited
      // address is the room channel, and owner attribution stays with the store.
      if (routedOwners > 0) {
        this.recordTraffic({
          direction: 'inbound',
          participant_id: roomChannel(roomId, eligible[0]!.room.host_node_id),
          status: 'received',
        })
      }
    }

    // Detach only when room attachments need chunk reception/decryption so the
    // HTTP ACK / post_ack returns immediately and lets the sender push chunks.
    // Chain on any in-flight delivery for the same message to prevent duplicate fetches.
    const deliveryKey = `${eligible[0]!.room.host_node_id}:${roomId}:${message.message_id}`
    const priorJob = this.pendingRoomDeliveries.get(deliveryKey)
    if (
      priorJob ||
      (manifests.length > 0 && this.runtime.attachments && this.receivedAttachmentsDir)
    ) {
      const job = (priorJob ? priorJob.then(() => deliver()) : deliver())
        .catch(() => undefined)
        .finally(() => {
          this.pendingDeliveries.delete(job)
          if (this.pendingRoomDeliveries.get(deliveryKey) === job) {
            this.pendingRoomDeliveries.delete(deliveryKey)
          }
        })
      this.pendingDeliveries.add(job)
      this.pendingRoomDeliveries.set(deliveryKey, job)
      return
    }
    await deliver()
  }

  private onRoomEvent(roomId: string, details: Record<string, unknown>): void {
    const ev = record(details['event'])
    const eventType = String(ev['event_type'] ?? '')
    const messageId = typeof ev['message_id'] === 'string' ? ev['message_id'].trim() : ''
    if (!messageId) return
    const existing = this.mailbox.getMessage(messageId)
    if (!existing) return
    const hostHint =
      typeof details['host_node_id'] === 'string' && details['host_node_id'].trim()
        ? details['host_node_id'].trim()
        : undefined
    if (hostHint && existing.channel_key !== roomChannel(roomId, hostHint)) return

    if (eventType === 'edit') {
      if (existing.recalled_at) return
      const nextVersion = Number(ev['edit_version'] ?? 0)
      const content = typeof ev['content'] === 'string' ? ev['content'] : undefined
      if (
        content === undefined ||
        nextVersion <= existing.edit_version ||
        (existing.edit_version > 0 && existing.content === content)
      )
        return
      try {
        this.mailbox.editMessage(messageId, {
          content,
          editedBy: existing.speaker_id,
        })
      } catch {
        /* ignore concurrent/stale edit */
      }
      return
    }

    if (eventType === 'recall') {
      if (existing.recalled_at) return
      const recalledBy =
        typeof ev['recalled_by'] === 'string' && ev['recalled_by'].trim()
          ? ev['recalled_by'].trim()
          : 'system'
      const recalledAt =
        typeof ev['recalled_at'] === 'string' && ev['recalled_at'].trim()
          ? ev['recalled_at'].trim()
          : undefined
      try {
        this.mailbox.recallMessage(messageId, {
          recalledBy,
          ...(recalledAt ? { recalledAt } : {}),
        })
      } catch {
        /* ignore concurrent/stale recall */
      }
      for (const owner of this.runtime.actors()) {
        this.router.refreshTray(owner, { wakeOnControl: false })
      }
    }
  }

  private roomHost(roomId: string, actor: string): string {
    return (
      this.runtime.rooms.list(actor).find((room) => room.room_id === roomId)?.host_node_id ??
      this.runtime.identity.node_id
    )
  }

  private renderRoomMessage(
    owner: string,
    room: RoomView,
    message: RoomMessage,
    stored?: MailboxMessage,
  ): string {
    const pieces: string[] = []
    if (message.thread_root_id) {
      const root = room.messages.find(
        (candidate) => candidate.message_id === message.thread_root_id,
      )
      if (root)
        pieces.push(
          tr('im.room_thread', {
            root_seq: root.seq,
            root_speaker: root.speaker_name,
            root_excerpt: root.recalled_at
              ? tr('im.room_recalled_message')
              : root.content.slice(0, 160),
          }),
        )
    }
    if (message.reply_to_id) {
      const target = room.messages.find((candidate) => candidate.message_id === message.reply_to_id)
      if (target) {
        pieces.push(
          target.recalled_at
            ? tr('im.room_quote_recalled', { target_seq: target.seq })
            : tr('im.room_quote', {
                target_seq: target.seq,
                target_speaker: target.speaker_name,
                target_excerpt: target.content.slice(0, 160),
              }),
        )
      }
    }
    if (message.edit_version > 0) {
      pieces.push(tr('im.edit_notice', { seq: message.seq, version: message.edit_version }))
    }
    if (message.recalled_at) {
      pieces.push(tr('im.recall_notice', { seq: message.seq }))
    }
    const baseContent = message.recalled_at
      ? tr('im.room_recalled_message')
      : message.edit_version > 0
        ? message.content
        : stored?.content || message.content
    const hasAttachments =
      (stored?.attachments.length ?? 0) > 0 || (message.attachments?.length ?? 0) > 0
    const displayContent =
      baseContent || (!message.recalled_at && hasAttachments ? tr('im.dm_attachment_only') : '')
    pieces.push(
      tr('im.room_inbound', {
        kind: room.kind,
        room: room.name,
        time: shortLocalTime(message.created_at),
        speaker: message.speaker_name || message.speaker_actor,
        content: displayContent,
      }),
    )
    return pieces.join('\n')
  }

  private renderInbound(owner: string, message: MailboxMessage): string | undefined {
    if (message.channel_key.startsWith('room:')) {
      const address = roomAddress(message.channel_key)
      if (!address) return undefined
      const room = this.runtime.rooms.peek(address.roomId, address.hostNodeId, owner)
      const source = room?.messages.find((item) => item.message_id === message.message_id)
      return room && source ? this.renderRoomMessage(owner, room, source, message) : undefined
    }
    if (message.channel_key.startsWith('room_dm:')) {
      const parsed = parseRoomAddress(message.channel_key)
      const roomName =
        parsed && parsed.kind === 'room_dm'
          ? this.runtime.rooms.peek(
              'roomId' in parsed ? parsed.roomId : parsed.room_id,
              'hostNodeId' in parsed ? parsed.hostNodeId : parsed.host_node_id,
              owner,
            )?.name
          : undefined
      const time = shortLocalTime(message.created_at)
      const content = roomName
        ? tr('im.room_dm_inbound', {
            room: roomName,
            time,
            speaker: message.speaker_name,
            content: message.content,
          })
        : tr('im.room_dm_inbound_labeled', {
            label: message.channel_label,
            time,
            speaker: message.speaker_name,
            content: message.content,
          })
      return message.speaker_id === message.channel_key
        ? `[participant_id=${JSON.stringify(message.channel_key)}]\n${content}`
        : content
    }
    if (message.channel_key.startsWith('peer:')) {
      const speaker = message.speaker_id
      const nodeId = speaker.startsWith('peer:')
        ? (speaker.slice('peer:'.length).split(':', 1)[0] ?? '')
        : (speaker.split(':', 1)[0] ?? '')
      const name = message.speaker_name.trim()
      const time = shortLocalTime(message.created_at)
      const content =
        message.content || (message.attachments.length > 0 ? tr('im.dm_attachment_only') : '')
      if (!nodeId || !name || name === nodeId) {
        return tr('im.dm_inbound_plain', {
          time,
          speaker: name || nodeId,
          content,
        })
      }
      return tr('im.dm_inbound', {
        time,
        speaker: name,
        node_id: nodeId,
        content,
      })
    }
    return undefined
  }

  private onRoomResult(event: NodeEvent, details: Record<string, unknown>): void {
    if (details['async'] !== true || details['status'] !== 'rejected') return
    const owner = typeof details['actor'] === 'string' ? details['actor'] : ''
    if (!owner) return
    const trackingId = String(details['client_msg_id'] ?? details['action_id'] ?? '')
    const isPost = typeof details['client_msg_id'] === 'string'
    const line = isPost
      ? tr('im.async_post_failed', {
          client_msg_id: trackingId,
          target: roomChannel(
            event.room_id ?? '',
            String(details['host_node_id'] ?? this.runtime.identity.node_id),
          ),
          reason: String(
            details['error_code'] ?? details['error_detail'] ?? 'upstream_unreachable',
          ),
        })
      : tr('im.async_action_failed', {
          tracking_id: trackingId,
          target: roomChannel(
            event.room_id ?? '',
            String(details['host_node_id'] ?? this.runtime.identity.node_id),
          ),
          action: String(details['action'] ?? ''),
          reason: String(
            details['error_code'] ?? details['error_detail'] ?? 'upstream_unreachable',
          ),
        })
    if (!this.runtime.actors().includes(owner)) return
    this.router.getOwner(owner)?.inbox.push(
      {
        participant_id: 'im:status',
        content: line,
        conversation_id: null,
        source: 'im',
        raw: { room_id: event.room_id, tracking_id: trackingId },
      },
      { wake: true },
    )
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const stop of this.unsubscribe.splice(0)) stop()
    this.unbind()
    if (this.mailbox.getLocalImNodeId() === this.runtime.identity.node_id) {
      this.mailbox.setLocalImNodeId(null)
    }
    this.notices.clear()
    this.autoHopCounts.clear()
    this.pendingRoomDeliveries.clear()
  }
}

export function createImAttentionBridge(options: ImAttentionBridgeOptions): ImAttentionBridge {
  return new ImAttentionBridge(options)
}

export type { ImAddress }
