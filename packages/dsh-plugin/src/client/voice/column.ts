/*
 * What the collaboration space's column shows of a call, and what it lets the
 * person do about it.
 *
 * The call is the conversation panel's to make — it has the room, the roster
 * and every control. The space's column shows that it is going on, and offers
 * the controls a person at a document wants without going back: the
 * microphone, the camera, the screen, and the way out.
 */
import type { VoiceCall } from '@coworker/platform-ui/dsh'
import type { VoiceSessionSnapshot } from './sessions.js'

/**
 * A call as the column shows it: named after its room, counting who is in
 * it, and with its own controls — each saying whether it is on, and each
 * asking the call itself.
 */
export function callShownAs(snapshot: VoiceSessionSnapshot, name?: string): VoiceCall {
  const { session, call } = snapshot
  return {
    room: name || session.call.roomId,
    participants: call.peers.length + 1,
    controls: {
      on: {
        microphone: call.preview.microphone !== undefined,
        camera: call.preview.camera !== undefined,
        screen: call.preview.screen !== undefined,
      },
      // Whoever may send nothing in the call listens, and is offered no control that would do nothing.
      mayShare: call.canSpeak,
      toggle: (kind) => void session.call.toggle(kind),
    },
  }
}
