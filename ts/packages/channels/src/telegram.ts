import path from 'node:path'
import { Bot } from 'grammy'
import { tr, type ConnectionSummary, type IncomingAttachment } from '@coworker/core'
import { resolveAttachmentMeta, saveInboundAttachment } from './attachments.js'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundChannelMessage,
  InboundHandler,
  OutboundChannelMessage,
  ProgressTransport,
} from './types.js'

const TELEGRAM_TEXT_LIMIT = 4096

export function splitTelegramText(text: string, maxLen = TELEGRAM_TEXT_LIMIT): string[] {
  if (!text) return []
  if (text.length <= maxLen) return [text]
  const chunks: string[] = []
  let pos = 0
  while (pos < text.length) {
    chunks.push(text.slice(pos, pos + maxLen))
    pos += maxLen
  }
  return chunks
}

export interface TelegramChannelOptions {
  botToken: string
  dataDir?: string
  instanceId?: string
  displayName?: string
  apiBaseUrl?: string
  localMode?: boolean
  maxDownloadMb?: number
  maxUploadMb?: number
  uploadTimeoutSeconds?: number
  pollTimeoutSeconds?: number
  fetchImpl?: typeof fetch
  /** Optional custom bot factory for tests / custom API root. */
  createBot?: (token: string) => TelegramBotLike
}

export interface TelegramFilePayload {
  file_id: string
  file_unique_id?: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramMessageLike {
  text?: string
  caption?: string
  message_thread_id?: number
  photo?: TelegramFilePayload[]
  animation?: TelegramFilePayload
  video?: TelegramFilePayload
  video_note?: TelegramFilePayload
  audio?: TelegramFilePayload
  voice?: TelegramFilePayload
  document?: TelegramFilePayload
}

export interface TelegramBotLike {
  on(
    filter: 'message' | 'message:text',
    handler: (ctx: {
      chat: { id: number; type?: string; title?: string; username?: string }
      from?: { id: number; first_name?: string; username?: string }
      message: TelegramMessageLike
    }) => Promise<void> | void,
  ): void
  api: {
    sendMessage(chatId: number | string, text: string, other?: Record<string, unknown>): Promise<unknown>
    editMessageText?(
      chatId: number | string,
      messageId: number,
      text: string,
      other?: Record<string, unknown>,
    ): Promise<unknown>
    deleteMessage?(chatId: number | string, messageId: number): Promise<unknown>
    getFile?(fileId: string): Promise<{ file_path?: string; file_size?: number }>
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
    const apiRoot = this.options.apiBaseUrl?.trim()
    const timeoutSeconds = this.options.pollTimeoutSeconds
    const clientCfg =
      apiRoot || (typeof timeoutSeconds === 'number' && timeoutSeconds > 0)
        ? {
            client: {
              ...(apiRoot ? { apiRoot } : {}),
              ...(typeof timeoutSeconds === 'number' && timeoutSeconds > 0
                ? { timeoutSeconds }
                : {}),
            },
          }
        : undefined
    const bot =
      this.options.createBot?.(this.options.botToken) ??
      (new Bot(this.options.botToken, clientCfg) as unknown as TelegramBotLike)
    this.bot = bot

    bot.on('message', async (ctx) => {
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

      const attachments = await this.collectMessageAttachments(bot, ctx.message, signal)
      const text = String(ctx.message.text ?? ctx.message.caption ?? '')
      const content =
        text ||
        (attachments.length > 0
          ? attachments.map((a) => `[${a.filename}]`).join(' ')
          : '')
      if (!content && attachments.length === 0) return

      await onInbound({
        channel: this.name,
        participant_id: participantId,
        conversation_id: threadId !== undefined ? String(threadId) : null,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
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

  private async collectMessageAttachments(
    bot: TelegramBotLike,
    message: TelegramMessageLike,
    signal: AbortSignal,
  ): Promise<IncomingAttachment[]> {
    const picked = pickTelegramMedia(message)
    if (!picked || !bot.api.getFile) return []

    const maxBytes = (this.options.maxDownloadMb ?? 20) * 1024 * 1024
    if (typeof picked.fileSize === 'number' && picked.fileSize > maxBytes) {
      return []
    }

    try {
      const fileInfo = await bot.api.getFile(picked.fileId)
      const filePath = String(fileInfo?.file_path ?? '').trim()
      if (!filePath) return []
      if (typeof fileInfo.file_size === 'number' && fileInfo.file_size > maxBytes) {
        return []
      }
      const baseRoot = (this.options.apiBaseUrl?.trim() || 'https://api.telegram.org').replace(/\/+$/, '')
      const fileUrl = `${baseRoot}/file/bot${this.options.botToken}/${filePath.replace(/^\/+/, '')}`
      const fetchFn = this.options.fetchImpl ?? globalThis.fetch
      const timeoutMs = Math.max(10_000, (this.options.uploadTimeoutSeconds ?? 60) * 1000)
      const res = await fetchFn(fileUrl, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
      if (!res.ok) return []
      const declaredLen = Number(res.headers.get('content-length') ?? '')
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) return []
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) return []

      const remoteBasename = path.posix.basename(filePath)
      const remoteExt = path.extname(remoteBasename).toLowerCase()
      const preferredFilename =
        picked.fileName?.trim() ||
        (remoteBasename && remoteExt && remoteExt !== '.bin' ? remoteBasename : null)

      const { filename, mediaType } = resolveAttachmentMeta({
        buffer: buf,
        preferredFilename,
        contentDisposition: res.headers.get('content-disposition'),
        contentType: res.headers.get('content-type'),
        fallbackBasename: `telegram-${picked.kind}-${picked.uniqueId}`,
        fallbackExt: picked.fallbackExt,
        fallbackMime: picked.fallbackMime,
      })

      const dataDir = this.options.dataDir ?? path.resolve('data')
      return [
        saveInboundAttachment({
          dataDir,
          buffer: buf,
          filename,
          mediaType,
        }),
      ]
    } catch {
      return []
    }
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

  async openProgress(event: InboundChannelMessage, text: string): Promise<ProgressTransport | null> {
    if (!this.bot) return null
    const chatId = this.parseChatId(event.participant_id)
    const other: Record<string, unknown> = {}
    if (event.conversation_id) {
      const parsedThread = Number(event.conversation_id)
      if (Number.isInteger(parsedThread) && parsedThread > 0) {
        other['message_thread_id'] = parsedThread
      }
    }
    const res =
      Object.keys(other).length > 0
        ? await this.bot.api.sendMessage(chatId, text, other)
        : await this.bot.api.sendMessage(chatId, text)
    const msgId =
      res && typeof res === 'object' && typeof (res as { message_id?: unknown }).message_id === 'number'
        ? ((res as { message_id: number }).message_id)
        : null
    if (msgId === null) return null
    return {
      channel: this.name,
      participant_id: event.participant_id,
      telegram_chat_id: chatId,
      telegram_message_id: msgId,
    }
  }

  async overwriteProgress(
    transport: ProgressTransport,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }> {
    if (!this.bot || transport.telegram_chat_id == null || transport.telegram_message_id == null) {
      return { ok: false }
    }
    const chunks = message.content.trim() ? splitTelegramText(message.content) : []
    if (chunks.length === 0) {
      await this.closeProgress(transport, '')
      return { ok: false }
    }
    if (!this.bot.api.editMessageText) {
      await this.closeProgress(transport, '')
      return { ok: false }
    }
    try {
      await this.bot.api.editMessageText(
        transport.telegram_chat_id,
        transport.telegram_message_id,
        chunks[0]!,
      )
    } catch {
      await this.closeProgress(transport, '')
      return { ok: false }
    }

    const other: Record<string, unknown> = {}
    if (message.conversation_id) {
      const parsedThread = Number(message.conversation_id)
      if (Number.isInteger(parsedThread) && parsedThread > 0) {
        other['message_thread_id'] = parsedThread
      }
    }
    for (const extra of chunks.slice(1)) {
      if (Object.keys(other).length > 0) {
        await this.bot.api.sendMessage(transport.telegram_chat_id, extra, other)
      } else {
        await this.bot.api.sendMessage(transport.telegram_chat_id, extra)
      }
    }

    const now = new Date().toISOString()
    const existing = this.contacts.get(message.participant_id)
    if (existing) existing.lastSentAt = now
    return {
      ok: true,
      result: tr('tool_result.communicate.telegram_sent', { participant: message.participant_id }),
    }
  }

  async closeProgress(transport: ProgressTransport, text: string): Promise<void> {
    if (!this.bot || transport.telegram_chat_id == null || transport.telegram_message_id == null) {
      return
    }
    if (text && this.bot.api.editMessageText) {
      try {
        await this.bot.api.editMessageText(
          transport.telegram_chat_id,
          transport.telegram_message_id,
          text,
        )
        return
      } catch {
        // fall through to delete
      }
    }
    if (this.bot.api.deleteMessage) {
      await this.bot.api
        .deleteMessage(transport.telegram_chat_id, transport.telegram_message_id)
        .catch(() => {})
    }
  }

  get configSnapshot() {
    return {
      instanceId: this.instanceId,
      displayName: this.options.displayName ?? '',
      apiBaseUrl: this.options.apiBaseUrl ?? 'https://api.telegram.org',
      localMode: Boolean(this.options.localMode),
      maxDownloadMb: this.options.maxDownloadMb ?? 20,
      maxUploadMb: this.options.maxUploadMb ?? 50,
      uploadTimeoutSeconds: this.options.uploadTimeoutSeconds ?? 60,
      pollTimeoutSeconds: this.options.pollTimeoutSeconds ?? 30,
    }
  }

  status(): ChannelStatusSnapshot {
    return {
      name: this.name,
      running: this.running,
      details: {
        instance_id: this.instanceId,
        api_base_url: this.options.apiBaseUrl ?? 'https://api.telegram.org',
        poll_timeout_seconds: this.options.pollTimeoutSeconds ?? 30,
      },
    }
  }
}

function pickTelegramMedia(message: TelegramMessageLike): {
  kind: string
  fileId: string
  uniqueId: string
  fileName?: string
  fileSize?: number
  fallbackMime: string
  fallbackExt: string
} | null {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1]
    if (largest?.file_id) {
      return {
        kind: 'photo',
        fileId: largest.file_id,
        uniqueId: largest.file_unique_id || largest.file_id,
        fileSize: largest.file_size,
        fallbackMime: 'image/jpeg',
        fallbackExt: '.jpg',
      }
    }
  }
  const candidates: Array<{
    key: 'animation' | 'video' | 'video_note' | 'audio' | 'voice' | 'document'
    mime: string
    ext: string
  }> = [
    { key: 'animation', mime: 'video/mp4', ext: '.mp4' },
    { key: 'video', mime: 'video/mp4', ext: '.mp4' },
    { key: 'video_note', mime: 'video/mp4', ext: '.mp4' },
    { key: 'audio', mime: 'audio/mpeg', ext: '.mp3' },
    { key: 'voice', mime: 'audio/ogg', ext: '.ogg' },
    { key: 'document', mime: 'application/octet-stream', ext: '.bin' },
  ]
  for (const spec of candidates) {
    const payload = message[spec.key]
    if (!payload?.file_id) continue
    return {
      kind: spec.key,
      fileId: payload.file_id,
      uniqueId: payload.file_unique_id || payload.file_id,
      fileName: payload.file_name,
      fileSize: payload.file_size,
      fallbackMime: payload.mime_type || spec.mime,
      fallbackExt: spec.ext,
    }
  }
  return null
}
