import { Bot } from 'grammy'
import type {
  ChannelAdapter,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

export interface TelegramChannelOptions {
  botToken: string
  /** Optional custom bot factory for tests / custom API root. */
  createBot?: (token: string) => TelegramBotLike
}

export interface TelegramBotLike {
  on(
    filter: 'message:text',
    handler: (ctx: {
      chat: { id: number }
      from?: { id: number }
      message: { text: string; message_thread_id?: number }
    }) => Promise<void> | void,
  ): void
  api: {
    sendMessage(chatId: number | string, text: string, other?: Record<string, unknown>): Promise<unknown>
  }
  start(options?: { onStart?: () => void }): Promise<void> | void
  stop(): Promise<void> | void
}

/**
 * Telegram channel powered by the official/mature `grammy` TypeScript Bot SDK.
 */
export class TelegramChannel implements ChannelAdapter {
  readonly name = 'telegram'
  private bot: TelegramBotLike | null = null
  private running = false

  constructor(private readonly options: TelegramChannelOptions) {}

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    const bot =
      this.options.createBot?.(this.options.botToken) ??
      (new Bot(this.options.botToken) as unknown as TelegramBotLike)
    this.bot = bot

    bot.on('message:text', async (ctx) => {
      const chatId = String(ctx.chat.id)
      const threadId = ctx.message.message_thread_id
      await onInbound({
        channel: this.name,
        participant_id: `telegram:${chatId}`,
        conversation_id: threadId !== undefined ? `${chatId}:${threadId}` : chatId,
        content: ctx.message.text,
        metadata: { from_id: ctx.from?.id },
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

  async send(message: OutboundChannelMessage): Promise<void> {
    if (!this.bot) throw new Error('TelegramChannel is not started')
    const chatId = message.participant_id.replace(/^telegram:/, '')
    await this.bot.api.sendMessage(chatId, message.content)
  }

  status(): ChannelStatusSnapshot {
    return { name: this.name, running: this.running }
  }
}
