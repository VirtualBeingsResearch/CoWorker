import { describe, expect, it } from 'vitest'
import {
  PLATFORM_EVENT,
  WS_EVENT_MAX_FRAME_BYTES,
  WS_EVENT_MAX_SPACES_PER_COMMAND,
  isPlatformEventFrame,
  parseWsEventCommand,
} from '../src/events.js'
import { isPlatformError } from '../src/errors.js'

const frame = (extra: Record<string, unknown> = {}) => ({
  seq: 1,
  space_id: 'spc_core',
  event_type: PLATFORM_EVENT.WORK_ASSIGNED,
  object_uri: 'obj:work:spc_core:wrk_01JFL',
  actor_id: 'acc_01JFK',
  payload: { status: 'in_progress' },
  occurred_at: '2026-12-11T14:32:00.000Z',
  ...extra,
})

describe('/ws/events frame contract', () => {
  it('recognises the one shape the server sends', () => {
    expect(isPlatformEventFrame(frame())).toBe(true)
    expect(isPlatformEventFrame(frame({ seq: '1' }))).toBe(false)
    expect(isPlatformEventFrame(frame({ seq: 0 }))).toBe(false)
    expect(isPlatformEventFrame(frame({ payload: 'text' }))).toBe(false)
    expect(isPlatformEventFrame(frame({ payload: null }))).toBe(false)
    expect(isPlatformEventFrame(frame({ occurred_at: 'yesterday' }))).toBe(false)
    expect(isPlatformEventFrame(frame({ event_type: '' }))).toBe(false)
    expect(isPlatformEventFrame(null)).toBe(false)
    expect(isPlatformEventFrame([frame()])).toBe(false)
  })

  it('states the event types the inbox is filed by', () => {
    expect(Object.values(PLATFORM_EVENT)).toEqual(
      expect.arrayContaining([
        'proposal.requested',
        'work.assigned',
        'object.mentioned',
        'doc.suggestion.created',
        'proposal.decided',
        'federated.notice',
        'im.invite.received',
        'im.host.eviction',
        'platform.loop_breaker',
      ]),
    )
    expect(new Set(Object.values(PLATFORM_EVENT)).size).toBe(Object.values(PLATFORM_EVENT).length)
  })

  it('reads a subscription, an unsubscription and a ping', () => {
    const command = JSON.stringify({ type: 'subscribe', space_ids: ['spc_a', 'spc_b', 'spc_a'] })
    expect(parseWsEventCommand(command)).toEqual({
      type: 'subscribe',
      space_ids: ['spc_a', 'spc_b'],
    })
    expect(parseWsEventCommand(Buffer.from(command))).toEqual({
      type: 'subscribe',
      space_ids: ['spc_a', 'spc_b'],
    })
    expect(parseWsEventCommand('{"type":"unsubscribe","space_ids":["spc_a"]}')).toEqual({
      type: 'unsubscribe',
      space_ids: ['spc_a'],
    })
    expect(parseWsEventCommand('{"type":"ping"}')).toEqual({ type: 'ping' })
  })

  it('rejects a command that is malformed, unknown or oversized', () => {
    const outcome = (raw: string | Uint8Array) => {
      try {
        parseWsEventCommand(raw)
        return 'accepted'
      } catch (error) {
        return isPlatformError(error) ? error.code : 'not a platform error'
      }
    }
    expect(outcome('not json')).toBe('invalid_params')
    expect(outcome('[]')).toBe('invalid_params')
    expect(outcome('{"type":"explode"}')).toBe('invalid_params')
    expect(outcome('{"type":"subscribe"}')).toBe('invalid_params')
    expect(outcome('{"type":"subscribe","space_ids":"spc_a"}')).toBe('invalid_params')
    expect(outcome('{"type":"subscribe","space_ids":["Not A Space"]}')).toBe('invalid_params')
    const tooMany = JSON.stringify({
      type: 'subscribe',
      space_ids: Array.from({ length: WS_EVENT_MAX_SPACES_PER_COMMAND + 1 }, (_, i) => `spc_${i}`),
    })
    expect(outcome(tooMany)).toBe('invalid_params')
    expect(outcome(new Uint8Array(WS_EVENT_MAX_FRAME_BYTES + 1).fill(32))).toBe('payload_too_large')
  })
})
