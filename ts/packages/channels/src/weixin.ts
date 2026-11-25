import type {
  ChannelAdapter,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export interface WeixinPollUpdate {
  from_user_id: string
  content: string
  context_token?: string
}

export interface WeixinChannelOptions {
  baseUrl: string
  botToken: string
  pollIntervalMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Weixin ClawBot HTTP long-polling channel runner driven by AbortSignal.
 */
export class WeixinChannel implements ChannelAdapter {
  readonly name = 'weixin'
  private running = false
  private cursor = ''
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly pollIntervalMs: number

  constructor(private readonly options: WeixinChannelOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.pollIntervalMs = options.pollIntervalMs ?? 500
  }

  async pollOnce(onInbound: InboundHandler, signal?: AbortSignal): Promise<number> {
    const res = await this.fetchImpl(`${this.baseUrl}/ilink/bot/getupdates`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.botToken}`,
      },
      body: JSON.stringify({ get_updates_buf: this.cursor }),
      signal,
    })
    if (!res.ok) throw new Error(`Weixin getupdates HTTP ${res.status}`)
    const data = (await res.json()) as {
      get_updates_buf?: string
      msgs?: WeixinPollUpdate[]
    }
    if (typeof data.get_updates_buf === 'string') {
      this.cursor = data.get_updates_buf
    }
    const msgs = data.msgs ?? []
    for (const msg of msgs) {
      await onInbound({
        channel: this.name,
        participant_id: `weixin:${msg.from_user_id}`,
        conversation_id: msg.from_user_id,
        content: msg.content,
        metadata: msg.context_token ? { context_token: msg.context_token } : undefined,
      })
    }
    return msgs.length
  }

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    this.running = true
    const loop = async () => {
      while (this.running && !signal.aborted) {
        try {
          await this.pollOnce(onInbound, signal)
        } catch {
          if (signal.aborted) break
        }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs))
      }
      this.running = false
    }
    void loop()
  }

  async stop(): Promise<void> {
    this.running = false
  }

  async send(message: OutboundChannelMessage): Promise<void> {
    const toUser = message.participant_id.replace(/^weixin:/, '')
    const res = await this.fetchImpl(`${this.baseUrl}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.botToken}`,
      },
      body: JSON.stringify({
        to_user_id: toUser,
        content: message.content,
      }),
    })
    if (!res.ok) throw new Error(`Weixin sendmessage HTTP ${res.status}`)
  }

  status(): ChannelStatusSnapshot {
    return { name: this.name, running: this.running, details: { cursor: this.cursor } }
  }
}
