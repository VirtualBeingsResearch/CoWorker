import { describe, expect, it, vi } from 'vitest'
import {
  CHANNEL_ID_PATTERN,
  CHANNEL_SERVICE,
  CHANNEL_SERVICE_SHORTCUT,
  DEFAULT_CAPABILITIES,
  ChannelDeliveryError,
  filterOutboundByCapabilities,
  invokeInboundSafely,
  type ChannelAdapter,
  type ChannelDescriptor,
  type InboundChannelMessage,
  type OpaqueProgressHandle,
} from '../src/index.js'

describe('@coworker/channel-contracts', () => {
  it('accepts well-formed channel ids and rejects malformed ones', () => {
    expect(CHANNEL_ID_PATTERN.test('tg')).toBe(true)
    expect(CHANNEL_ID_PATTERN.test('channel-stream')).toBe(true)
    expect(CHANNEL_ID_PATTERN.test('wecom_2')).toBe(true)
    expect(CHANNEL_ID_PATTERN.test('Stream')).toBe(false)
    expect(CHANNEL_ID_PATTERN.test('9channel')).toBe(false)
    expect(CHANNEL_ID_PATTERN.test('has space')).toBe(false)
    expect(CHANNEL_ID_PATTERN.test('')).toBe(false)
    expect(CHANNEL_ID_PATTERN.test('a'.repeat(49))).toBe(false)
  })

  it('keeps the service token stable and typed', () => {
    expect(CHANNEL_SERVICE.id).toBe('channels:registry')
    expect(CHANNEL_SERVICE_SHORTCUT).toBe('channels')
  })

  it('filters outbound fields the channel cannot carry and keeps attribution', () => {
    const message = {
      participant_id: 'tg:alice',
      conversation_id: 'c-1',
      content: 'hello',
      attachments: [{ filename: 'a.png' }],
      extra: { parse_mode: 'markdown' },
      actor: 'sprite:ops',
      actor_name: 'Ops',
    }
    const { filtered, omitted } = filterOutboundByCapabilities(DEFAULT_CAPABILITIES, message)
    expect(omitted).toEqual(['conversation_id', 'attachments', 'extra'])
    expect(filtered.conversation_id).toBeNull()
    expect(filtered.attachments).toBeUndefined()
    expect(filtered.extra).toBeUndefined()
    expect(filtered.actor).toBe('sprite:ops')
    expect(filtered.actor_name).toBe('Ops')
    expect(filtered.content).toBe('hello')
  })

  it('returns the message untouched when every capability is supported', () => {
    const message = {
      participant_id: 'p',
      content: 'x',
      conversation_id: 'c',
      attachments: [{ filename: 'a' }],
      extra: { k: 1 },
    }
    const { filtered, omitted } = filterOutboundByCapabilities(
      { conversation_id: true, attachments: true, extra: true, progress: false },
      message,
    )
    expect(omitted).toEqual([])
    expect(filtered).toBe(message)
  })

  it('routes synchronous throws and rejections of an inbound handler to onError', async () => {
    const syncThrow: InboundChannelMessage = {
      channel: 'probe',
      participant_id: 'p1',
      conversation_id: null,
      content: 'x',
    }
    const errors: unknown[] = []
    invokeInboundSafely(
      () => {
        throw new Error('sync boom')
      },
      syncThrow,
      (err) => errors.push(err),
    )
    invokeInboundSafely(
      async () => {
        throw new Error('async boom')
      },
      syncThrow,
      (err) => errors.push(err),
    )
    invokeInboundSafely(vi.fn(), syncThrow, () => errors.push('should not fire'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(errors.map((err) => (err as Error).message)).toEqual(['sync boom', 'async boom'])
  })

  it('marks a delivery error as already-described so relays never retry it', () => {
    const err = new ChannelDeliveryError('part delivered')
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ChannelDeliveryError')
    expect(err.message).toBe('part delivered')
  })

  it('lets a descriptor-typed adapter compile against the runtime-context start signature', async () => {
    const descriptor: ChannelDescriptor = {
      id: 'probe',
      displayName: { 'zh-CN': '探针', en: 'Probe' },
      prefixes: ['probe:'],
      defaultHandoffTransparency: false,
    }
    const opened: OpaqueProgressHandle[] = []
    const adapter: ChannelAdapter = {
      async start(ctx) {
        expect(ctx.channelId).toBe(descriptor.id)
        ctx.reportHealth({ state: 'healthy', summary: 'ready' })
      },
      async stop() {},
      async send() {
        return 'sent'
      },
      status: () => ({ name: 'probe', running: true, health: 'healthy' }),
      progress: {
        async open(event, text) {
          opened.push({
            channel: event.channel,
            participant_id: event.participant_id,
            state: { text },
            restorable: false,
          })
          return opened[opened.length - 1]!
        },
        async overwrite() {
          return { ok: true }
        },
        async close() {},
      },
    }
    expect(descriptor.prefixes).toEqual(['probe:'])
    expect(adapter.progress).toBeDefined()
    expect(opened).toEqual([])
  })
})
