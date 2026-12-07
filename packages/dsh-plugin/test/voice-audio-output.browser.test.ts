import { afterEach, expect, it, vi } from 'vitest'
import { VoiceAudioOutput } from '../src/client/voice/audioOutput.js'

function speaker(rejected?: string) {
  const state = {
    muted: false,
    sinkId: '',
    async setSinkId(id: string) {
      if (id === rejected) throw new Error('device unavailable')
      state.sinkId = id
    },
  }
  return { state, audio: state as unknown as HTMLAudioElement }
}

afterEach(() => vi.unstubAllGlobals())

it('validates a speaker in an empty call and routes new peers there before unmuting', async () => {
  const probe = speaker()
  vi.stubGlobal('document', { createElement: () => probe.audio })
  const output = new VoiceAudioOutput(vi.fn())
  expect(await output.select('headphones')).toBe(true)
  expect(probe.state.sinkId).toBe('headphones')
  const peer = speaker()
  output.attach(peer.audio)
  expect(peer.state.muted).toBe(true)
  await vi.waitFor(() => expect(peer.state.muted).toBe(false))
  expect(peer.state.sinkId).toBe('headphones')
  output.close()
  expect(peer.state.muted).toBe(true)
})

it('restores the previous speaker after a partial failure and accepts a retry', async () => {
  const first = speaker()
  const second = speaker('unavailable')
  const output = new VoiceAudioOutput(vi.fn())
  output.attach(first.audio)
  output.attach(second.audio)
  expect(await output.select('headphones')).toBe(true)
  expect(await output.select('unavailable')).toBe(false)
  expect(first.state).toMatchObject({ sinkId: 'headphones', muted: false })
  expect(second.state).toMatchObject({ sinkId: 'headphones', muted: false })
  expect(await output.select('')).toBe(true)
  expect(first.state).toMatchObject({ sinkId: '', muted: false })
  expect(second.state).toMatchObject({ sinkId: '', muted: false })
  output.close()
})

it('keeps a new peer muted if its selected speaker is unavailable and recovers on default', async () => {
  const probe = speaker()
  vi.stubGlobal('document', { createElement: () => probe.audio })
  const failed = vi.fn()
  const output = new VoiceAudioOutput(failed)
  expect(await output.select('headphones')).toBe(true)
  const peer = speaker('headphones')
  output.attach(peer.audio)
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  expect(peer.state).toMatchObject({ sinkId: '', muted: true })
  expect(await output.select('')).toBe(true)
  expect(peer.state.muted).toBe(false)
  output.close()
})
