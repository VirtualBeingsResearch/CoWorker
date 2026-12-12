import { VoiceAudioOutput } from './audioOutput.js'
import { VoiceCall, type CallError, type CallSnapshot } from './call.js'
import { memberKey, type VoiceApi, type VoiceIdentity } from './protocol.js'
import type { RoomView } from '../rooms/types.js'

export interface ActiveVoiceSession {
  call: VoiceCall
  output: VoiceAudioOutput
  memberId: string
}

/** What a call asks of the room it is in, as the node keeps the room. */
export type CallRoomView = Pick<
  RoomView,
  'room_id' | 'host_node_id' | 'kind' | 'archived' | 'role' | 'voice_speak_policy'
>

/**
 * The room a call is in: a voice room the node still keeps, and a call this
 * device's own. A call in no such room — one whose room was closed, or one
 * another identity on this device started — is in none.
 */
export function callRoomOf<T extends CallRoomView>(
  session: ActiveVoiceSession,
  rooms: readonly T[],
  ownId: string,
): T | undefined {
  if (session.memberId !== ownId) return undefined
  return rooms.find(
    (room) =>
      room.kind === 'voice' &&
      !room.archived &&
      room.room_id === session.call.roomId &&
      room.host_node_id === session.call.hostNodeId,
  )
}

/** Whether the person may send anything in a call, as its room allows whoever they are in it. */
export const maySpeakIn = (room: CallRoomView): boolean =>
  room.voice_speak_policy === 'all' || room.role !== 'member'

/** A call as it stands: the session it is, and what its media and signaling say of it now. */
export type VoiceSessionSnapshot = { session: ActiveVoiceSession; call: CallSnapshot }

// The plugin owns the call, and it goes on whichever of its panels is open.
// The room and call bar subscribe to snapshots emitted by VoiceCall when its
// media or signaling changes.
export class VoiceSessions {
  private snapshot?: VoiceSessionSnapshot
  private readonly listeners = new Set<() => void>()

  getSnapshot = () => this.snapshot
  getActive = () => this.snapshot?.session

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  start(
    roomId: string,
    hostNodeId: string,
    local: VoiceIdentity,
    canSpeak: boolean,
    api: VoiceApi,
    iceServers: readonly RTCIceServer[],
    onFailure: (error: CallError) => void,
    onOutputFailure: () => void,
  ) {
    if (this.snapshot) return
    const output = new VoiceAudioOutput(onOutputFailure)
    const call = new VoiceCall(
      roomId,
      hostNodeId,
      local,
      canSpeak,
      api,
      iceServers,
      (snapshot) => this.publish({ session, call: snapshot }),
      (error) => {
        if (this.getActive() !== session) return
        this.leave(session)
        onFailure(error)
      },
    )
    const session = { call, output, memberId: memberKey(local.nodeId, local.actorId) }
    call.start()
  }

  leave(session = this.getActive()) {
    if (!session || this.getActive() !== session) return
    session.call.close()
    session.output.close()
    this.publish(undefined)
  }

  private publish(snapshot?: VoiceSessionSnapshot) {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}
