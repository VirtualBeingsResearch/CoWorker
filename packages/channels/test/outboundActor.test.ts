import { describe, expect, it } from 'vitest'
import {
  ChannelAccessPolicy,
  ChannelRegistry,
  ChannelTrafficStore,
  DEFAULT_CAPABILITIES,
  filterOutboundByCapabilities,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelStatusSnapshot,
  type OutboundChannelMessage,
} from '../src/index.js'

function adapter(
  sent: OutboundChannelMessage[],
  capabilities: ChannelCapabilities = {
    ...DEFAULT_CAPABILITIES,
    conversation_id: true,
    extra: true,
  },
): ChannelAdapter {
  return {
    name: 'test',
    participantPrefix: 'test:',
    requiresKnownParticipant: false,
    async start() {},
    async stop() {},
    capabilitiesFor: () => capabilities,
    async send(message) {
      sent.push(message)
      return 'sent'
    },
    status(): ChannelStatusSnapshot {
      return { name: 'test', running: true }
    },
  }
}

describe('outbound actor attribution', () => {
  it('forwards top-level actor and actor_name through ChannelRegistry.send', async () => {
    const sent: OutboundChannelMessage[] = []
    const registry = new ChannelRegistry(new ChannelAccessPolicy(), new ChannelTrafficStore())
    registry.register(adapter(sent))

    await registry.send('test', {
      participant_id: 'test:alice',
      content: 'hello',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      participant_id: 'test:alice',
      content: 'hello',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
    expect(registry.traffic.recent(10)[0]).toMatchObject({
      direction: 'outbound',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
  })

  it('forwards actor fields through dispatch and keeps them after capability filtering', async () => {
    const sent: OutboundChannelMessage[] = []
    const registry = new ChannelRegistry(new ChannelAccessPolicy(), new ChannelTrafficStore())
    registry.register(adapter(sent, { ...DEFAULT_CAPABILITIES }))

    const result = await registry.dispatch({
      participant_id: 'test:alice',
      conversation_id: 'conv-1',
      message: 'hello',
      extra: { handoff: true },
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
    expect(result).toContain('conversation_id')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      participant_id: 'test:alice',
      content: 'hello',
      conversation_id: null,
      extra: undefined,
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
    })
  })

  it('preserves actor fields when a capability is stripped', () => {
    const { filtered } = filterOutboundByCapabilities(
      { ...DEFAULT_CAPABILITIES },
      {
        participant_id: 'test:alice',
        content: 'hello',
        conversation_id: 'conv-1',
        extra: { request_id: 'r1' },
        actor: 'bubble:bbl_1',
        actor_name: 'Scout',
      },
    )
    expect(filtered).toMatchObject({
      actor: 'bubble:bbl_1',
      actor_name: 'Scout',
      conversation_id: null,
      extra: undefined,
    })
  })
})
