import { RoomError, type RoomView } from '@virtualbeings/im-proto/node'
import type {
  PeerEnvelope,
  PeerVoicePresencePayload,
  PeerVoiceSignalPayload,
} from '@virtualbeings/im-proto/wire'
import { HUMAN_ACTOR } from './identity.js'

export interface HumanVoicePresenceInput {
  sessionId: string
  joined: boolean
  muted: boolean
  camOn: boolean
  screenSharing: boolean
  liveStreaming: boolean
}
export interface HumanVoiceSignalInput {
  sessionId: string
  targetSessionId: string
  targetNodeId: string
  targetActor: string
  signalType: string
  data: Record<string, unknown>
}

type Presence = PeerVoicePresencePayload & { node_id: string; session_id: string }
type Signal = PeerVoiceSignalPayload & {
  node_id: string
  host_node_id: string
  target_session_id: string
  cursor: number
}
type RoomVoiceState = {
  presence: Map<string, Presence>
  departed: Map<string, number>
  signals: Signal[]
  sequence: number
}
const canSpeak = (view: RoomView, role: RoomView['role']) =>
  view.voice_speak_policy === 'all' || role === 'owner' || role === 'admin'
const TTL = 30_000
const SESSION = /^[A-Za-z0-9_-]{12,128}$/
const memberKey = (nodeId: string, actor: string) => JSON.stringify([nodeId, actor])
const roomKey = (roomId: string, host: string) => JSON.stringify([host, roomId])
const isSdp = (data: unknown): data is { sdp: string } =>
  !!data &&
  typeof data === 'object' &&
  'sdp' in data &&
  typeof data.sdp === 'string' &&
  Buffer.byteLength(data.sdp) <= 48 * 1024

export class RoomVoice {
  private readonly state = new Map<string, RoomVoiceState>()
  constructor(
    private readonly nodeId: string,
    private readonly now: () => number,
    private readonly getView: (roomId: string, host: string) => RoomView | undefined,
    private readonly sendEvent: (
      target: string,
      type: 'peer.voice.presence' | 'peer.voice.signal',
      payload: unknown,
    ) => Promise<void>,
    private readonly isPaired: (nodeId: string) => boolean,
  ) {}

  async setPresence(roomId: string, host: string, presence: HumanVoicePresenceInput) {
    const view = this.view(roomId, host)
    if (view.archived && presence.joined) throw new RoomError('room_archived')
    if (!SESSION.test(presence.sessionId)) throw new RoomError('invalid_voice_session')
    const state = this.getState(roomId, host)
    const id = memberKey(this.nodeId, HUMAN_ACTOR)
    if (!presence.joined && state.presence.get(id)?.session_id !== presence.sessionId) return
    const mayShare = presence.joined && canSpeak(view, view.role)
    const payload: Presence = {
      room_id: roomId,
      host_node_id: host,
      actor_id: HUMAN_ACTOR,
      node_id: this.nodeId,
      session_id: presence.sessionId,
      joined: presence.joined,
      muted: !mayShare || presence.muted,
      cam_on: mayShare && presence.camOn,
      screen_sharing: mayShare && presence.screenSharing,
      live_streaming: mayShare && presence.liveStreaming,
      timestamp: new Date(this.now()).toISOString(),
    }
    if (payload.joined) state.presence.set(id, payload)
    else state.presence.delete(id)
    const targets = [...new Set(view.members.map((member) => member.node_id))].filter(
      (node) => node !== this.nodeId && this.isPaired(node),
    )
    void Promise.allSettled(
      targets.map((target) => this.sendEvent(target, 'peer.voice.presence', payload)),
    )
  }

  async sendSignal(roomId: string, host: string, signal: HumanVoiceSignalInput) {
    const view = this.view(roomId, host)
    if (view.archived) throw new RoomError('room_archived')
    const state = this.getState(roomId, host)
    if (
      !this.hasSession(state, this.nodeId, HUMAN_ACTOR, signal.sessionId) ||
      !this.hasSession(state, signal.targetNodeId, signal.targetActor, signal.targetSessionId)
    )
      throw new RoomError('invalid_voice_session')
    if (
      !view.members.some(
        (member) => member.node_id === signal.targetNodeId && member.actor === signal.targetActor,
      ) ||
      signal.targetNodeId === this.nodeId
    )
      throw new RoomError('not_room_member')
    if (!['offer', 'answer'].includes(signal.signalType) || !isSdp(signal.data))
      throw new RoomError('invalid_voice_signal')
    await this.sendEvent(signal.targetNodeId, 'peer.voice.signal', {
      room_id: roomId,
      host_node_id: host,
      session_id: signal.sessionId,
      target_session_id: signal.targetSessionId,
      from_actor: HUMAN_ACTOR,
      to_actor: signal.targetActor,
      signal_type: signal.signalType,
      data: { sdp: signal.data.sdp },
    } satisfies PeerVoiceSignalPayload)
  }

  poll(roomId: string, host: string, cursor = 0) {
    const view = this.view(roomId, host)
    const members = new Set(view.members.map((member) => memberKey(member.node_id, member.actor)))
    const state = this.getState(roomId, host)
    const presence = [...state.presence.values()].filter((item) =>
      members.has(memberKey(item.node_id, item.actor_id)),
    )
    const local = state.presence.get(memberKey(this.nodeId, HUMAN_ACTOR))
    const signals = state.signals.filter(
      (item) =>
        item.cursor > (cursor > state.sequence ? 0 : cursor) &&
        item.target_session_id === local?.session_id &&
        members.has(memberKey(item.node_id, item.from_actor)),
    )
    return {
      cursor: state.sequence,
      presence: structuredClone(presence),
      signals: structuredClone(signals),
    }
  }

  receive(envelope: PeerEnvelope) {
    const payload = envelope.payload as (PeerVoicePresencePayload | PeerVoiceSignalPayload) & {
      host_node_id: string
    }
    const actor =
      envelope.type === 'peer.voice.presence'
        ? String(payload.actor_id)
        : String(payload.from_actor)
    const view = this.view(payload.room_id, payload.host_node_id)
    if (view.archived && (envelope.type !== 'peer.voice.presence' || (payload as Presence).joined))
      return
    const member = view.members.find(
      (entry) => entry.node_id === envelope.from_node_id && entry.actor === actor,
    )
    if (!member) throw new RoomError('not_room_member')
    if (typeof payload.session_id !== 'string' || !SESSION.test(payload.session_id))
      throw new RoomError('invalid_voice_session')
    const state = this.getState(payload.room_id, payload.host_node_id)
    const id = memberKey(envelope.from_node_id, actor)
    if (envelope.type === 'peer.voice.presence') {
      const p = payload as Presence
      const timestamp = Date.parse(envelope.timestamp)
      const previous = state.presence.get(id)
      const departedKey = memberKey(id, p.session_id)
      if (
        !Number.isFinite(timestamp) ||
        Math.abs(timestamp - this.now()) > TTL ||
        (previous && timestamp < Date.parse(previous.timestamp))
      )
        return
      if (p.joined) {
        if ((state.departed.get(departedKey) ?? -1) >= timestamp) return
        const mayShare = canSpeak(view, member.role)
        state.presence.set(id, {
          room_id: p.room_id,
          host_node_id: p.host_node_id,
          actor_id: actor,
          node_id: envelope.from_node_id,
          session_id: p.session_id,
          joined: true,
          muted: !mayShare || p.muted,
          cam_on: mayShare && p.cam_on,
          screen_sharing: mayShare && p.screen_sharing,
          live_streaming: mayShare && p.live_streaming,
          timestamp: new Date(timestamp).toISOString(),
        })
      } else {
        state.departed.set(departedKey, timestamp)
        if (previous?.session_id === p.session_id) state.presence.delete(id)
      }
      return
    }
    const p = payload as Signal
    if (
      p.to_actor !== HUMAN_ACTOR ||
      !this.hasSession(state, this.nodeId, HUMAN_ACTOR, p.target_session_id) ||
      !this.hasSession(state, envelope.from_node_id, actor, p.session_id)
    )
      throw new RoomError('invalid_voice_session')
    if (!['offer', 'answer'].includes(p.signal_type) || !isSdp(p.data))
      throw new RoomError('invalid_voice_signal')
    state.signals.push({
      room_id: p.room_id,
      host_node_id: p.host_node_id,
      session_id: p.session_id,
      target_session_id: p.target_session_id,
      from_actor: actor,
      to_actor: HUMAN_ACTOR,
      signal_type: p.signal_type,
      data: { sdp: p.data.sdp },
      node_id: envelope.from_node_id,
      cursor: ++state.sequence,
    })
    if (state.signals.length > 128) state.signals.shift()
  }

  private hasSession(state: RoomVoiceState, nodeId: string, actor: string, sessionId: string) {
    return (
      SESSION.test(sessionId) &&
      state.presence.get(memberKey(nodeId, actor))?.session_id === sessionId
    )
  }

  private getState(roomId: string, host: string) {
    const key = roomKey(roomId, host)
    let room = this.state.get(key)
    if (!room) {
      room = { presence: new Map(), departed: new Map(), signals: [], sequence: 0 }
      this.state.set(key, room)
    }
    for (const [id, presence] of room.presence)
      if (Date.parse(presence.timestamp) < this.now() - TTL) room.presence.delete(id)
    for (const [id, timestamp] of room.departed)
      if (timestamp < this.now() - TTL) room.departed.delete(id)
    room.signals = room.signals.filter((signal) =>
      this.hasSession(room, signal.node_id, signal.from_actor, signal.session_id),
    )
    return room
  }

  private view(roomId: string, host: string) {
    const view = this.getView(roomId, host)
    if (!view || view.kind !== 'voice') throw new RoomError('not_voice_room')
    return view
  }
}
