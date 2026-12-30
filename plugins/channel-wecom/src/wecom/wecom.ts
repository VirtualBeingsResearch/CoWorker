import { getLogger } from '@coworker/logging'
import { tr } from '@coworker/i18n'
import {
  ChannelDeliveryError,
  describeSendError,
  invokeInboundSafely,
  type ChannelCapabilities,
  type ConnectionSummary,
  type InboundHandler,
  type OutboundChannelMessage,
} from '@coworker/channel-contracts'

const log = getLogger('channels.wecom')

export interface WeComSdkClientLike {
  connect(
    onMessage: (event: {
      senderId: string
      chatId?: string
      chatType?: 'single' | 'group'
      conversationId?: string | null
      text: string
    }) => void,
  ): Promise<void> | void
  disconnect(): Promise<void> | void
  sendText(targetId: string, text: string, conversationId?: string | null): Promise<void>
}

export interface WeComChannelOptions {
  instanceId?: string
  createClient: () => WeComSdkClientLike
}

interface WeComContact {
  participantId: string
  targetId: string
  chatType: 'single' | 'group'
  lastSentAt: string | null
  lastReceivedAt: string | null
}

/**
 * WeCom AI Bot channel adapter aligned with Python's
 * `wecom:{instance}:single|group:{id}` participant ID convention.
 */
export class WeComChannel {
  readonly name = 'wecom'
  readonly participantPrefix = 'wecom:'
  /** Only a chat this Bot has already heard from may be written to. */
  readonly requiresKnownParticipant = true
  readonly instanceId: string
  private client: WeComSdkClientLike | null = null
  private running = false
  private readonly contacts = new Map<string, WeComContact>()

  constructor(private readonly options: WeComChannelOptions) {
    this.instanceId = options.instanceId?.trim() || 'default'
  }

  capabilitiesFor(): ChannelCapabilities {
    return {
      conversation_id: true,
      attachments: true,
      extra: false,
      progress: true,
    }
  }

  agentInstructions(): string {
    return tr('prompt.channel.wecom')
  }

  resolveParticipant(participantId: string): string | null {
    for (const c of this.contacts.values()) {
      if (c.targetId === participantId) return c.participantId
    }
    return null
  }

  listConnections(): ConnectionSummary[] {
    return [...this.contacts.values()].map((c) => ({
      participant_id: c.participantId,
      channel: this.name,
      kind: `wecom:${c.chatType}`,
      active: this.running,
      last_sent_at: c.lastSentAt,
      last_received_at: c.lastReceivedAt,
    }))
  }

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
      const isGroup = evt.chatType === 'group' || Boolean(evt.chatId && evt.chatId !== evt.senderId)
      const chatType: 'single' | 'group' = isGroup ? 'group' : 'single'
      const targetId = isGroup ? (evt.chatId ?? evt.senderId) : evt.senderId
      const participantId = `wecom:${this.instanceId}:${chatType}:${targetId}`
      const now = new Date().toISOString()
      const existing = this.contacts.get(participantId)
      if (existing) {
        existing.lastReceivedAt = now
      } else {
        this.contacts.set(participantId, {
          participantId,
          targetId,
          chatType,
          lastSentAt: null,
          lastReceivedAt: now,
        })
      }
      // The SDK invokes this callback on its own: a rejected handler promise
      // would be unhandled, so failures are logged instead of thrown.
      invokeInboundSafely(
        onInbound,
        {
          channel: this.name,
          participant_id: participantId,
          conversation_id: evt.conversationId ?? null,
          content: evt.text,
        },
        (err) => {
          // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
          log.error(
            tr('channel.wecom.inbound_handler_failed', { instance: this.instanceId, error: '' }),
            err,
          )
        },
      )
    })
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    await this.client?.disconnect()
    this.client = null
  }

  private parseTarget(participantId: string): string {
    if (participantId.startsWith('wecom:')) {
      const parts = participantId.split(':')
      // Canonical: wecom:{instance}:single|group:{targetId}
      if (parts.length >= 4 && (parts[2] === 'single' || parts[2] === 'group')) {
        return parts.slice(3).join(':')
      }
      // Legacy fallback: wecom:{targetId}
      return parts.slice(1).join(':')
    }
    return participantId
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    if (!this.client) throw new Error('WeComChannel is not started')
    const target = this.parseTarget(message.participant_id)
    try {
      await this.client.sendText(target, message.content, message.conversation_id)
    } catch (err) {
      if (err instanceof ChannelDeliveryError) throw err
      throw new ChannelDeliveryError(
        tr('tool_result.communicate.wecom_failed', { error: describeSendError(err) }),
      )
    }
    const now = new Date().toISOString()
    const existing = this.contacts.get(message.participant_id)
    if (existing) {
      existing.lastSentAt = now
    }
    return tr('tool_result.communicate.wecom_sent', { participant: message.participant_id })
  }

  status(): { name: string; running: boolean; details?: Record<string, unknown> } {
    return { name: this.name, running: this.running, details: { instance_id: this.instanceId } }
  }
}
