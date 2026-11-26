import { Bot } from 'grammy'
import { tr, type ConnectionSummary } from '@coworker/core'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export interface TelegramChannelOptions {
  botToken: string
  instanceId?: string
  /** Optional custom bot factory for tests / custom API root. */
  createBot?: (token: string) => TelegramBotLike
}

export interface TelegramBotLike {
  on(
    filter: 'message:text',
    handler: (ctx: {
      chat: { id: number; type?: string; title?: string; username?: string }
      from?: { id: number; first_name?: string; username?: string }
      message: { text: string; message_thread_id?: number }
    }) => Promise<void> | void,
  ): void
  api: {
    sendMessage(chatId: number | string, text: string, other?: Record<string, unknown>): Promise<unknown>
  }
  start(options?: { onStart?: () => void }): Promise<void> | void
  stop(): Promise<void> | void
}

interface TelegramContact {
  participantId: string
  chatId: string
  displayName: string
  lastSentAt: string | null
  lastReceivedAt: string | null
}

/**
 * Telegram channel powered by `grammy`, aligned with Python's `tg:{instance_id}:{chat_id}`
 * participant ID convention and topic-only `conversation_id`.
 */
export class TelegramChannel implements ChannelAdapter {
  readonly name = 'telegram'
  readonly participantPrefix = 'tg:'
  readonly requiresKnownParticipant = false
  readonly instanceId: string
  private bot: TelegramBotLike | null = null
  private running = false
  private readonly contacts = new Map<string, TelegramContact>()

  constructor(private readonly options: TelegramChannelOptions) {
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
    return tr('prompt.channel.telegram')
  }

  resolveParticipant(participantId: string): string | null {
    // Allow legacy `telegram:<chat_id>` or bare `<chat_id>` shorthand when known
    if (participantId.startsWith('telegram:')) {
      const chatId = participantId.slice('telegram:'.length)
      return `tg:${this.instanceId}:${chatId}`
    }
    const candidate = `tg:${this.instanceId}:${participantId}`
    if (this.contacts.has(candidate)) return candidate
    return null
  }

  recordReceived(participantId: string): void {
    const existing = this.contacts.get(participantId)
    if (existing) {
      existing.lastReceivedAt = new Date().toISOString()
    }
  }

  listConnections(): ConnectionSummary[] {
    return [...this.contacts.values()].map((c) => ({
      participant_id: c.participantId,
      channel: this.name,
      kind: 'telegram',
      display_name: c.displayName,
      active: this.running,
      last_sent_at: c.lastSentAt,
      last_received_at: c.lastReceivedAt,
    }))
  }

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    const bot =
      this.options.createBot?.(this.options.botToken) ??
      (new Bot(this.options.botToken) as unknown as TelegramBotLike)
    this.bot = bot

    bot.on('message:text', async (ctx) => {
      const chatId = String(ctx.chat.id)
      const participantId = `tg:${this.instanceId}:${chatId}`
      const threadId = ctx.message.message_thread_id
      const displayName =
        ctx.chat.title || ctx.from?.first_name || ctx.from?.username || ctx.chat.username || ''
      const now = new Date().toISOString()
      const existing = this.contacts.get(participantId)
      if (existing) {
        existing.lastReceivedAt = now
        if (displayName) existing.displayName = displayName
      } else {
        this.contacts.set(participantId, {
          participantId,
          chatId,
          displayName,
          lastSentAt: null,
          lastReceivedAt: now,
        })
      }

      await onInbound({
        channel: this.name,
        participant_id: participantId,
        conversation_id: threadId !== undefined ? String(threadId) : null,
        content: ctx.message.text,
        metadata: { from_id: ctx.from?.id, instance_id: this.instanceId },
      })
    })

    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )

    this.running = true
    void Promise.resolve(bot.start())
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    await this.bot?.stop()
    this.bot = null
  }

  private parseChatId(participantId: string): string {
    if (participantId.startsWith('tg:')) {
      const parts = participantId.split(':')
      if (parts.length >= 3 && parts[2]) return parts[2]
    }
    if (participantId.startsWith('telegram:')) {
      return participantId.slice('telegram:'.length)
    }
    return participantId
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    if (!this.bot) throw new Error('TelegramChannel is not started')
    if (!message.content.trim() && !(message.attachments && message.attachments.length > 0)) {
      throw new Error(tr('tool_result.communicate.message_empty'))
    }
    const chatId = this.parseChatId(message.participant_id)
    const other: Record<string, unknown> = {}
    if (message.conversation_id) {
      const parsedThread = Number(message.conversation_id)
      if (Number.isInteger(parsedThread) && parsedThread > 0) {
        other['message_thread_id'] = parsedThread
      }
    }
    if (Object.keys(other).length > 0) {
      await this.bot.api.sendMessage(chatId, message.content, other)
    } else {
      await this.bot.api.sendMessage(chatId, message.content)
    }
    const now = new Date().toISOString()
    const existing = this.contacts.get(message.participant_id)
    if (existing) {
      existing.lastSentAt = now
    } else {
      this.contacts.set(message.participant_id, {
        participantId: message.participant_id,
        chatId,
        displayName: '',
        lastSentAt: now,
        lastReceivedAt: null,
      })
    }
    return tr('tool_result.communicate.telegram_sent', { participant: message.participant_id })
  }

  status(): ChannelStatusSnapshot {
    return { name: this.name, running: this.running, details: { instance_id: this.instanceId } }
  }
}
