import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  isOfferer,
  MAX_PARTICIPANTS,
  PRESENCE_TTL_MS,
  readDescription,
  selectParticipants,
  splitMemberId,
  validDescription,
  type VoicePresence,
  type VoiceSignal,
} from '../src/client/voice/protocol.js'

const now = Date.parse('2026-01-01T00:00:00Z')
const host = 'host-example'
const room = 'room-example'
const local = { nodeId: 'alice', actorId: 'default' }
const sdp = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=fingerprint:sha-256 AA:BB:CC',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  '',
].join('\r\n')

function row(nodeId: string, overrides: Partial<VoicePresence> = {}): VoicePresence {
  return {
    room_id: room,
    host_node_id: host,
    node_id: nodeId,
    actor_id: 'default',
    session_id: `session-${nodeId}`,
    joined: true,
    muted: true,
    cam_on: false,
    screen_sharing: false,
    timestamp: new Date(now).toISOString(),
    ...overrides,
  }
}

test('converges on a bounded roster and drops expired, moved and left sessions', () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, index) => row(`b${String(index).padStart(2, '0')}`)),
    row('b00', {
      session_id: 'leave-b00',
      joined: false,
      timestamp: new Date(now + 1).toISOString(),
    }),
    row('a01', { timestamp: new Date(now - PRESENCE_TTL_MS - 1).toISOString() }),
    row('a02', { host_node_id: 'different-host' }),
    row('a03', { room_id: 'different-room' }),
    row('a04', { timestamp: new Date(now + PRESENCE_TTL_MS + 1).toISOString() }),
  ]
  const members = (input: VoicePresence[]) =>
    selectParticipants(input, room, host, now).map(({ node_id }) => node_id)
  assert.deepEqual(members(rows), ['b01', 'b02', 'b03', 'b04', 'b05', 'b06'])
  assert.deepEqual(members([...rows].reverse()), members(rows))
  assert.equal(members(rows).length, MAX_PARTICIPANTS)
})

test('chooses a single deterministic offerer and tolerates opaque actor IDs', () => {
  assert.deepEqual(splitMemberId('opaque@actor@node'), { actorId: 'opaque@actor', nodeId: 'node' })
  assert.equal(splitMemberId('@node'), undefined)
  assert.equal(isOfferer(local, row('bob')), true)
  assert.equal(isOfferer({ nodeId: 'bob', actorId: 'default' }, row('alice')), false)
})

test('accepts only the expected signal from the matching authenticated member and pair of sessions', () => {
  const peer = row('bob')
  const response: VoiceSignal = {
    room_id: room,
    host_node_id: host,
    node_id: 'bob',
    from_actor: 'default',
    to_actor: 'default',
    session_id: 'session-bob',
    target_session_id: 'session-alice',
    signal_type: 'answer',
    data: { sdp },
    cursor: 1,
  }
  assert.deepEqual(readDescription(response, peer, local, 'session-alice'), { type: 'answer', sdp })
  for (const override of [
    { room_id: 'spoof' },
    { host_node_id: 'spoof' },
    { node_id: 'spoof' },
    { from_actor: 'spoof' },
    { to_actor: 'spoof' },
    { session_id: 'stale' },
    { target_session_id: 'stale' },
    { signal_type: 'offer' },
    { data: { sdp: 'invalid' } },
  ])
    assert.equal(
      readDescription({ ...response, ...override }, peer, local, 'session-alice'),
      undefined,
    )
})

test('validates the fixed media slots and limits signaling size before WebRTC', () => {
  assert.equal(validDescription(sdp), true)
  assert.equal(
    validDescription(`${sdp}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`),
    false,
  )
  assert.equal(validDescription(sdp.replace('m=audio', 'm=video')), false)
  assert.equal(validDescription(sdp.replace('sha-256', 'sha-1')), false)
  assert.equal(validDescription(`${sdp}${'界'.repeat(21_000)}`), false)
})
