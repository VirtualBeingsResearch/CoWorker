import {
  createPeerEventId,
  createPeerRelayFrame,
  decryptEnvelopeForRecipient,
  signEnvelope,
  verifyEnvelope,
  type ImNodeIdentity,
  type PeerDmPayload,
  type PeerEnvelope,
  type PeerRoomDmPayload,
} from '../wire/index.js'
import { requireRoom } from './roomState.js'
import type { RoomService } from './rooms.js'

const TTL_MS = 30_000
const MAX_TEXT_BYTES = 8_000

export interface RoomDmTarget {
  room_id: string
  host_node_id: string
  to_node_id: string
  to_actor: string
}

type DmEnvelope = Extract<PeerEnvelope, { type: 'peer.dm' }>

function validText(content: string) {
  return Boolean(content.trim()) && Buffer.byteLength(content) <= MAX_TEXT_BYTES
}

/** Routes a text DM through the named Host using two authenticated peer hops. */
export class RoomDmService {
  constructor(
    private readonly identity: ImNodeIdentity,
    private readonly rooms: RoomService,
    private readonly options: {
      now: () => number
      /** Authenticated, single-recipient, direct peer transport. No relay custody or queued success. */
      transmit: (nodeId: string, payload: PeerRoomDmPayload) => Promise<void>
      receive: (message: DmEnvelope) => boolean | Promise<boolean>
    },
  ) {}

  async send(target: RoomDmTarget, id: string, fromActor: string, name: string, text: string) {
    requireRoom(validText(text), 'invalid_message')
    const fromNode = this.identity.node_id
    requireRoom(fromNode !== target.to_node_id || fromActor !== target.to_actor, 'dm_not_allowed')
    const view = this.rooms.memberDmRoomView(
      target.room_id,
      fromNode,
      target.to_node_id,
      fromActor,
      target.to_actor,
      target.host_node_id,
    )
    const recipient = view?.members.find(
      (member) => member.node_id === target.to_node_id && member.actor === target.to_actor,
    )?.identity
    requireRoom(recipient?.node_id === target.to_node_id, 'dm_not_allowed')
    const now = this.options.now()
    const payload: PeerDmPayload = {
      ...target,
      dm_id: id,
      from_actor: fromActor,
      from_name: name,
      content: text,
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: fromNode,
        timestamp: new Date(now).toISOString(),
        type: 'peer.dm',
        payload,
      },
      this.identity,
    )
    const frame = await createPeerRelayFrame(envelope, [recipient], {
      target_node_ids: [target.to_node_id],
      priority: 'chat',
      hop_limit: 0,
      created_at: now,
      expires_at: now + TTL_MS,
    })
    const carrier: PeerRoomDmPayload = {
      ...target,
      frame,
      phase: 'submit',
      from_node_id: fromNode,
      from_actor: fromActor,
    }
    if (target.host_node_id === fromNode) await this.submit(fromNode, carrier)
    else await this.options.transmit(target.host_node_id, carrier)
    return envelope
  }

  /** Runtime must verify the external envelope and direct, paired hop before calling. */
  async receive(signer: string, payload: PeerRoomDmPayload) {
    if (payload.phase === 'submit') {
      await this.submit(signer, payload)
      return true
    }
    return this.deliver(signer, payload)
  }

  private fresh(frame: PeerRoomDmPayload['frame']) {
    const now = this.options.now()
    return (
      typeof frame.expires_at === 'number' &&
      frame.expires_at > now &&
      frame.expires_at <= now + TTL_MS * 2
    )
  }

  private async submit(signer: string, payload: PeerRoomDmPayload) {
    const { room_id, host_node_id, from_node_id, from_actor, to_node_id, to_actor, frame } = payload
    requireRoom(host_node_id === this.identity.node_id && signer === from_node_id, 'dm_not_allowed')
    requireRoom(this.fresh(frame), 'dm_not_allowed')
    requireRoom(
      this.rooms.allowsHostedMemberDm(room_id, from_node_id, from_actor, to_node_id, to_actor),
      'dm_not_allowed',
    )
    const delivery: PeerRoomDmPayload = { ...payload, phase: 'delivery' }
    if (to_node_id === this.identity.node_id) await this.deliver(host_node_id, delivery)
    else await this.options.transmit(to_node_id, delivery)
  }

  private async deliver(signer: string, payload: PeerRoomDmPayload) {
    const { room_id, host_node_id, to_node_id, to_actor, from_node_id, from_actor, frame } = payload
    requireRoom(signer === host_node_id && to_node_id === this.identity.node_id, 'dm_not_allowed')
    requireRoom(this.fresh(frame), 'dm_not_allowed')
    const findOrigin = () =>
      this.rooms
        .memberDmRoomView(room_id, from_node_id, to_node_id, from_actor, to_actor, host_node_id)
        ?.members.find((member) => member.node_id === from_node_id && member.actor === from_actor)
        ?.identity
    const origin = findOrigin()
    requireRoom(origin?.node_id === from_node_id, 'dm_not_allowed')
    const envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.identity, {
      event_id: frame.event_id,
      origin_node_id: from_node_id,
      room_id,
    })
    requireRoom(
      envelope.type === 'peer.dm' &&
        (await verifyEnvelope(envelope, origin, { nowMs: this.options.now() })),
      'dm_not_allowed',
    )
    const p = envelope.payload
    requireRoom(
      p.from_actor === from_actor &&
        p.to_actor === to_actor &&
        p.to_node_id === to_node_id &&
        p.room_id === room_id &&
        p.host_node_id === host_node_id &&
        p.dm_id.length <= 128 &&
        !p.attachments?.length &&
        validText(p.content) &&
        this.fresh(frame) &&
        findOrigin()?.public_key === origin.public_key,
      'dm_not_allowed',
    )
    return this.options.receive(envelope)
  }
}
