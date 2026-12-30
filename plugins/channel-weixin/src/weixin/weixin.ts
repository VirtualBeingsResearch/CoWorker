import { tr } from '@coworker/i18n'
import {
  ChannelDeliveryError,
  describeSendError,
  type ChannelCapabilities,
  type ConnectionSummary,
  type InboundHandler,
  type OutboundChannelMessage,
} from '@coworker/channel-contracts'

export interface WeixinPollUpdate {
  from_user_id: string
  content: string
  session_id?: string
  context_token?: string
}

export interface WeixinChannelOptions {
  baseUrl: string
  botToken: string
  instanceId?: string
  pollIntervalMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Weixin ClawBot HTTP long-polling channel runner driven by AbortSignal,
 * aligned with Python's `weixin:{instance_id}` participant ID and `context_token` tracking.
 */
export class WeixinChannel {
  readonly name = 'weixin'
  readonly participantPrefix = 'weixin:'
  /** Only this Bot instance's own address may be written to. */
  readonly requiresKnownParticipant = true
  readonly instanceId: string
  private running = false
  private cursor = ''
  private lastUserId = ''
  private lastSentAt: string | null = null
  private lastReceivedAt: string | null = null
  private readonly contextTokens = new Map<string, string>()
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly pollIntervalMs: number

  constructor(private readonly options: WeixinChannelOptions) {
    this.instanceId = options.instanceId?.trim() || 'default'
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.pollIntervalMs = options.pollIntervalMs ?? 500
  }

  capabilitiesFor(): ChannelCapabilities {
    return {
      conversation_id: false,
      attachments: true,
      extra: false,
    }
  }

  agentInstructions(): string {
    return tr('prompt.channel.weixin')
  }

  listConnections(): ConnectionSummary[] {
    return [
      {
        participant_id: `weixin:${this.instanceId}`,
        channel: this.name,
        kind: 'weixin:direct',
        active: this.running,
        last_sent_at: this.lastSentAt,
        last_received_at: this.lastReceivedAt,
      },
    ]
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
      this.lastUserId = msg.from_user_id
      this.lastReceivedAt = new Date().toISOString()
      if (msg.context_token) {
        this.contextTokens.set(msg.from_user_id, msg.context_token)
      }
      await onInbound({
        channel: this.name,
        participant_id: `weixin:${this.instanceId}`,
        conversation_id: msg.session_id || null,
        content: msg.content,
        metadata: {
          from_user_id: msg.from_user_id,
          ...(msg.context_token ? { context_token: msg.context_token } : {}),
        },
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

  async send(message: OutboundChannelMessage): Promise<string> {
    const rawTarget = message.participant_id.replace(/^weixin:/, '')
    const toUser = rawTarget === this.instanceId && this.lastUserId ? this.lastUserId : rawTarget
    const contextToken = this.contextTokens.get(toUser)
    const body: Record<string, unknown> = {
      to_user_id: toUser,
      content: message.content,
    }
    if (contextToken) {
      body['context_token'] = contextToken
    }
    const res = await this.fetchImpl(`${this.baseUrl}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.botToken}`,
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      throw new ChannelDeliveryError(
        tr('tool_result.communicate.weixin_failed', {
          error: describeSendError(new Error(`Weixin sendmessage HTTP ${res.status}`)),
        }),
      )
    }
    this.lastSentAt = new Date().toISOString()
    return tr('tool_result.communicate.weixin_sent', { participant: message.participant_id })
  }

  status(): { name: string; running: boolean; details?: Record<string, unknown> } {
    return {
      name: this.name,
      running: this.running,
      details: { instance_id: this.instanceId, cursor: this.cursor },
    }
  }
}
