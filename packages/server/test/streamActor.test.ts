import { describe, expect, it } from 'vitest'
import { StreamChannelAdapter, StreamHub, type StreamOutboundPayload } from '../src/streamHub.js'

describe('StreamChannelAdapter actor attribution', () => {
  it('forwards top-level actor and actor_name onto the outbound stream payload', async () => {
    const hub = new StreamHub()
    const received: StreamOutboundPayload[] = []
    const unsubscribe = hub.registerSse('w:alice', (payload) => {
      received.push(payload)
    })!
    const adapter = new StreamChannelAdapter(hub)

    await adapter.send({
      participant_id: 'w:alice',
      conversation_id: 'sprite:spr_atlas',
      content: 'hello',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
    unsubscribe()

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      type: 'chat.reply',
      participant_id: 'w:alice',
      conversation_id: 'sprite:spr_atlas',
      content: 'hello',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
    expect(typeof received[0]!.timestamp).toBe('string')
  })

  it('omits empty actor fields and keeps extra channel metadata separate', async () => {
    const hub = new StreamHub()
    const received: StreamOutboundPayload[] = []
    const unsubscribe = hub.registerSse('w:alice', (payload) => {
      received.push(payload)
    })!
    const adapter = new StreamChannelAdapter(hub)

    await adapter.send({
      participant_id: 'w:alice',
      content: 'notice',
      extra: { connection_status: { channel: 'weixin', status: 'connected' } },
    })
    unsubscribe()

    const payload = received[0]!
    expect(payload).not.toHaveProperty('actor')
    expect(payload).not.toHaveProperty('actor_name')
    expect(payload.extra).toEqual({
      connection_status: { channel: 'weixin', status: 'connected' },
    })
  })
})
