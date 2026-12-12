/**
 * What the collaboration space's column shows of a call, and what it lets the
 * person do about it: the call's own controls, each saying whether it is on.
 *
 * A call is given by its shape, as the column takes it: nothing of the call
 * engine is needed to say what would be shown.
 */
import { describe, expect, it, vi } from 'vitest'
import { callShownAs, type CallStanding } from '../src/client/voice/column.js'

const snapshotOf = (call: Partial<CallStanding['call']> = {}): CallStanding => ({
  session: {
    call: { roomId: 'voice_1', toggle: vi.fn(async () => undefined) },
  },
  call: { canSpeak: true, peers: [], preview: {}, ...call },
})

describe('what the column shows of a call', () => {
  it('is named after its room, counts who is in it, and says which of the person’s own media are on', () => {
    const sent = { a: 'stream' }
    const shown = callShownAs(
      snapshotOf({ preview: { microphone: sent }, peers: [{}, {}] }),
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
    expect(callShownAs(snapshotOf({ canSpeak: false }), 'Studio').controls.mayShare).toBe(false)
  })

  it('asks the call itself to start or stop one of them', () => {
    const snapshot = snapshotOf()
    callShownAs(snapshot, 'Studio').controls.toggle('camera')
    expect(snapshot.session.call.toggle).toHaveBeenCalledWith('camera')
  })
})
