import { ChannelAccessPolicy } from './access.js'
import type {
  ChannelAdapter,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export class ChannelRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>()
  private readonly controllers = new Map<string, AbortController>()
  readonly access: ChannelAccessPolicy

  constructor(access = new ChannelAccessPolicy()) {
    this.access = access
  }

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.name, adapter)
  }

  get(name: string): ChannelAdapter | undefined {
    return this.adapters.get(name)
  }

  listStatus(): ChannelStatusSnapshot[] {
    return [...this.adapters.values()].map((a) => a.status())
  }

  async startAll(onInbound: InboundHandler): Promise<void> {
    for (const adapter of this.adapters.values()) {
      const controller = new AbortController()
      this.controllers.set(adapter.name, controller)
      await adapter.start(async (msg) => {
        this.access.assertAllowed(msg.channel, msg.participant_id)
        await onInbound(msg)
      }, controller.signal)
    }
  }

  async send(channelName: string, message: OutboundChannelMessage): Promise<void> {
    const adapter = this.adapters.get(channelName)
    if (!adapter) throw new Error(`Unknown channel: ${channelName}`)
    this.access.assertAllowed(channelName, message.participant_id)
    await adapter.send(message)
  }

  async stopAll(): Promise<void> {
    for (const [name, controller] of this.controllers.entries()) {
      controller.abort(new Error('channel registry stopping'))
      const adapter = this.adapters.get(name)
      if (adapter) await adapter.stop()
    }
    this.controllers.clear()
  }
}
