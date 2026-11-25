import type {
  ChannelAdapter,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export interface WeComSdkClientLike {
  connect(onMessage: (event: { senderId: string; chatId?: string; text: string }) => void): Promise<void> | void
  disconnect(): Promise<void> | void
  sendText(targetId: string, text: string): Promise<void>
}

export interface WeComChannelOptions {
  createClient: () => WeComSdkClientLike
}

/**
 * WeCom AI Bot channel adapter with clean SDK injection boundary.
 */
export class WeComChannel implements ChannelAdapter {
  readonly name = 'wecom'
  private client: WeComSdkClientLike | null = null
  private running = false

  constructor(private readonly options: WeComChannelOptions) {}

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    const client = this.options.createClient()
    this.client = client
    this.running = true
    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    await client.connect((evt) => {
      void onInbound({
        channel: this.name,
        participant_id: `wecom:${evt.senderId}`,
        conversation_id: evt.chatId ?? evt.senderId,
        content: evt.text,
      })
    })
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    await this.client?.disconnect()
    this.client = null
  }

  async send(message: OutboundChannelMessage): Promise<void> {
    if (!this.client) throw new Error('WeComChannel is not started')
    const target = message.participant_id.replace(/^wecom:/, '')
    await this.client.sendText(target, message.content)
  }

  status(): ChannelStatusSnapshot {
    return { name: this.name, running: this.running }
  }
}
