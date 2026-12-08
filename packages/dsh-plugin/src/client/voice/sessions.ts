import { VoiceAudioOutput } from './audioOutput.js'
import { VoiceCall, type CallError, type CallSnapshot } from './call.js'
import { memberKey, type VoiceApi, type VoiceIdentity } from './protocol.js'

export interface ActiveVoiceSession {
  call: VoiceCall
  output: VoiceAudioOutput
  memberId: string
}

type VoiceSessionSnapshot = { session: ActiveVoiceSession; call: CallSnapshot }

// The workspace owns the call across room navigation. The room and call bar
// subscribe to snapshots emitted by VoiceCall when its media or signaling changes.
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
