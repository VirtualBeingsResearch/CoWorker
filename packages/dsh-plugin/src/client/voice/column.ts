/*
 * What the collaboration space's column shows of a call, and what it lets the
 * person do about it.
 *
 * The call is the conversation panel's to make — it has the room, the roster
 * and every control. The space's column shows that it is going on, and offers
 * the controls a person at a document wants without going back: the
 * microphone, the camera, the screen, and the way out.
 *
 * Nothing of the page or of the call engine is imported here: a call is taken
 * by its shape, so that this is read where no browser's types are.
 */

/** The person's own media that a call sends. */
export type CallKind = 'microphone' | 'camera' | 'screen'

/** A call as it stands, as far as the column is concerned: where it is, what it sends, and how it is asked. */
export interface CallStanding {
  session: { call: { roomId: string; toggle(kind: CallKind): unknown } }
  call: {
    peers: readonly unknown[]
    preview: { microphone?: unknown; camera?: unknown; screen?: unknown }
    canSpeak: boolean
  }
}

/** A call as the column shows it: the shape the interface's own `VoiceCall` has. */
export interface CallShown {
  room: string
  participants: number
  controls: {
    /** Which of the person's own media are being sent. */
    on: { microphone: boolean; camera: boolean; screen: boolean }
    /** Whether the person may send anything at all in this call. */
    mayShare: boolean
    /** Starts or stops one of them. */
    toggle(kind: CallKind): void
  }
}

export function callShownAs(snapshot: CallStanding, name?: string): CallShown {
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
