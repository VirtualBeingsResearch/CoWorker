import assert from 'node:assert/strict'
import { test } from 'vitest'
import { updateTextPreview, type VoiceTextMessage } from '../src/client/voice/textPreview.js'

const messages = (...seqs: number[]): VoiceTextMessage[] =>
  seqs.map((seq) => ({ id: `message-${seq}`, seq, author: 'Peer', text: `Message ${seq}` }))

test('seeds history and omits messages already seen while the room chat was visible', () => {
  assert.deepEqual(updateTextPreview([], undefined, messages(1, 2), true, 0), [])
  assert.deepEqual(updateTextPreview([], 2, messages(1, 2, 3), false, 0), [])
  assert.deepEqual(
    updateTextPreview([], 3, messages(1, 2, 3, 4), true, 0).map(({ seq }) => seq),
    [4],
  )
})

test('shows at most three new messages and ignores history that arrives out of order', () => {
  const shown = updateTextPreview([], 10, messages(8, 10, 11, 12, 13, 14), true, 0)
  assert.deepEqual(
    shown.map(({ seq }) => seq),
    [12, 13, 14],
  )
  const later = updateTextPreview(shown, 14, messages(7, 12, 13, 14), true, 100)
  assert.deepEqual(
    later.map(({ seq }) => seq),
    [12, 13, 14],
  )
})

test('preserves expiry on updates and removes recalled or expired entries', () => {
  const shown = updateTextPreview([], 10, messages(11, 12), true, 0)
  const edited = updateTextPreview(
    shown,
    12,
    [{ ...messages(12)[0]!, text: 'Edited' }],
    true,
    5_000,
  )
  assert.equal(edited.length, 1)
  assert.equal(edited[0]?.text, 'Edited')
  assert.equal(edited[0]?.expiresAt, 6_500)
  assert.deepEqual(updateTextPreview(edited, 12, messages(12), true, 6_500), [])
})
