/**
 * What the collaboration space's column shows of a call, and what it lets the
 * person do about it: the call's own controls, each saying whether it is on.
 */
import { describe, expect, it, vi } from 'vitest'
import { callShownAs } from '../src/client/voice/column.js'
import type { VoiceSessionSnapshot } from '../src/client/voice/sessions.js'

const snapshotOf = (call: Partial<VoiceSessionSnapshot['call']> = {}): VoiceSessionSnapshot =>
  ({
    session: {
      call: {
        roomId: 'voice_1',
        hostNodeId: 'im_ABCDEFGH1234',
        toggle: vi.fn(async () => undefined),
      },
      output: {},
      memberId: 'default@im_ABCDEFGH1234',
    },
    call: { joining: false, canSpeak: true, peers: [], preview: {}, ...call },
  }) as VoiceSessionSnapshot

describe('what the column shows of a call', () => {
  it('is named after its room, counts who is in it, and says which of the person’s own media are on', () => {
    const stream = {} as MediaStream
    const shown = callShownAs(
      snapshotOf({ preview: { microphone: stream }, peers: [{}, {}] }),
      'Studio',
    )
    expect(shown).toMatchObject({
      room: 'Studio',
      participants: 3,
      controls: { on: { microphone: true, camera: false, screen: false }, mayShare: true },
    })
  })

  it('is named by its id until its room is read', () => {
    expect(callShownAs(snapshotOf()).room).toBe('voice_1')
    expect(callShownAs(snapshotOf(), '').room).toBe('voice_1')
  })

  it('offers no control that would do nothing to whoever may send nothing in the call', () => {
    expect(callShownAs(snapshotOf({ canSpeak: false }), 'Studio').controls?.mayShare).toBe(false)
  })

  it('asks the call itself to start or stop one of them', () => {
    const snapshot = snapshotOf()
    callShownAs(snapshot, 'Studio').controls!.toggle('camera')
    expect(snapshot.session.call.toggle).toHaveBeenCalledWith('camera')
  })
})
