import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Bot, InputFile } from 'grammy'
import { tr, type ConnectionSummary, type IncomingAttachment } from '@coworker/core'
import { resolveAttachmentMeta, saveInboundAttachment } from './attachments.js'
import {
  AttachmentValidationError,
  UploadTracker,
  attachmentDisplayName,
  formatUploadToolResult,
  pushUploadStatus,
  resolveOutboundAttachmentPath,
  safeUploadError,
} from './outboundUpload.js'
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
  let remaining = text
  const chunks: string[] = []
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining)
      break
    }
    let boundary = remaining.lastIndexOf('\n', maxLen)
    if (boundary <= 0) {
      boundary = maxLen
    }
    chunks.push(remaining.slice(0, boundary))
    remaining = remaining.slice(boundary)
    if (remaining.startsWith('\n')) {
      remaining = remaining.slice(1)
    }
  }
  return chunks
}

export interface TelegramChannelOptions {
  botToken: string
  dataDir?: string
  workspaceRoot?: string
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
    sendMessage(
      chatId: number | string,
      text: string,
      other?: Record<string, unknown>,
    ): Promise<unknown>
    sendPhoto?(
      chatId: number | string,
      photo: InputFile | string,
      other?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<unknown>
    sendDocument?(
      chatId: number | string,
      document: InputFile | string,
      other?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<unknown>
    sendVideo?(
      chatId: number | string,
      video: InputFile | string,
      other?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<unknown>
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

interface PreparedTelegramAttachment {
  kind: 'photo' | 'video' | 'document'
  absPath: string
  filename: string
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
  private inboundHandler: InboundHandler | null = null
  private running = false
  private readonly contacts = new Map<string, TelegramContact>()
  private readonly uploads = new UploadTracker()

  constructor(private readonly options: TelegramChannelOptions) {
    this.instanceId = options.instanceId?.trim() || 'default'
  }

  capabilitiesFor(participantId?: string): ChannelCapabilities {
    let progress = true
    if (participantId) {
      const chatNum = Number(this.parseChatId(participantId))
      if (Number.isFinite(chatNum) && chatNum < 0) {
        progress = false
      }
    }
    return {
      conversation_id: true,
      attachments: true,
      extra: false,
      progress,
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
    this.inboundHandler = onInbound
    const apiRoot = this.options.apiBaseUrl?.trim().replace(/\/+$/, '')
    const pollTimeoutSeconds =
      typeof this.options.pollTimeoutSeconds === 'number' && this.options.pollTimeoutSeconds > 0
        ? this.options.pollTimeoutSeconds
        : undefined
    const uploadTimeoutSeconds =
      typeof this.options.uploadTimeoutSeconds === 'number' && this.options.uploadTimeoutSeconds > 0
        ? this.options.uploadTimeoutSeconds
        : undefined
    const clientTimeoutSeconds =
      pollTimeoutSeconds !== undefined || uploadTimeoutSeconds !== undefined
        ? Math.max((pollTimeoutSeconds ?? 30) + 10, uploadTimeoutSeconds ?? 60)
        : undefined
    const clientCfg =
      apiRoot || clientTimeoutSeconds !== undefined
        ? {
            client: {
              ...(apiRoot ? { apiRoot } : {}),
              ...(clientTimeoutSeconds !== undefined
                ? { timeoutSeconds: clientTimeoutSeconds }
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
        text || (attachments.length > 0 ? attachments.map((a) => `[${a.filename}]`).join(' ') : '')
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
    await this.uploads.cancel()
    await this.bot?.stop()
    this.bot = null
  }

  async drainUploads(): Promise<void> {
    await this.uploads.drain()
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
      const baseRoot = (this.options.apiBaseUrl?.trim() || 'https://api.telegram.org').replace(
        /\/+$/,
        '',
      )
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

  private parseThreadOptions(conversationId?: string | null): Record<string, unknown> {
    const other: Record<string, unknown> = {}
    if (conversationId) {
      const parsedThread = Number(conversationId)
      if (Number.isInteger(parsedThread) && parsedThread > 0) {
        other['message_thread_id'] = parsedThread
      }
    }
    return other
  }

  private recordSentActivity(participantId: string, chatId: string): void {
    const now = new Date().toISOString()
    const existing = this.contacts.get(participantId)
    if (existing) {
      existing.lastSentAt = now
    } else {
      this.contacts.set(participantId, {
        participantId,
        chatId,
        displayName: '',
        lastSentAt: now,
        lastReceivedAt: null,
      })
    }
  }

  private prepareAttachment(attachment: Record<string, unknown>): PreparedTelegramAttachment {
    const attachmentType = String(attachment['type'] ?? 'file').trim() || 'file'
    if (attachmentType !== 'image' && attachmentType !== 'file') {
      throw new AttachmentValidationError(
        tr('channel.telegram.attachment_type_invalid', { type: attachmentType }),
      )
    }
    const rawPath = String(attachment['path'] ?? '').trim()
    const absPath = resolveOutboundAttachmentPath(rawPath, this.options.workspaceRoot)
    if (!absPath || !existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new AttachmentValidationError(
        tr('channel.telegram.attachment_missing', { path: rawPath || absPath }),
      )
    }
    const maxUploadBytes = (this.options.maxUploadMb ?? 50) * 1024 * 1024
    const size = statSync(absPath).size
    if (size > maxUploadBytes) {
      throw new AttachmentValidationError(
        tr('channel.telegram.attachment_too_large', {
          filename: path.basename(absPath),
          size,
          limit: maxUploadBytes,
        }),
      )
    }
    const rawFilename = String(attachment['filename'] ?? '').trim()
    const filename = path.basename(rawFilename || path.basename(absPath))
    const mediaType = String(attachment['media_type'] ?? '')
      .trim()
      .toLowerCase()
    const ext = path.extname(filename).toLowerCase()
    const kind: PreparedTelegramAttachment['kind'] =
      attachmentType === 'image'
        ? 'photo'
        : mediaType === 'video/mp4' || (!mediaType && ext === '.mp4')
          ? 'video'
          : 'document'
    return { kind, absPath, filename }
  }

  private async sendPreparedAttachment(
    bot: TelegramBotLike,
    chatId: string,
    item: PreparedTelegramAttachment,
    other: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const source: InputFile | string = this.options.localMode
      ? pathToFileURL(item.absPath).href
      : new InputFile(item.absPath, item.filename)
    const timeoutMs = Math.max(1, this.options.uploadTimeoutSeconds ?? 60) * 1000
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const extra = Object.keys(other).length > 0 ? other : undefined

    if (item.kind === 'photo') {
      if (!bot.api.sendPhoto) {
        throw new Error('Telegram bot API does not implement sendPhoto')
      }
      await bot.api.sendPhoto(chatId, source, extra, reqSignal)
      return
    }
    if (item.kind === 'video' && bot.api.sendVideo) {
      await bot.api.sendVideo(chatId, source, extra, reqSignal)
      return
    }
    if (!bot.api.sendDocument) {
      throw new Error('Telegram bot API does not implement sendDocument')
    }
    await bot.api.sendDocument(chatId, source, extra, reqSignal)
  }

  private scheduleAttachmentUploads(
    bot: TelegramBotLike,
    participantId: string,
    chatId: string,
    conversationId: string | null,
    other: Record<string, unknown>,
    attachments: Array<Record<string, unknown>>,
  ): { started: string[]; rejected: Array<[string, string]> } {
    const prepared: PreparedTelegramAttachment[] = []
    const rejected: Array<[string, string]> = []
    for (const attachment of attachments) {
      if (!attachment || typeof attachment !== 'object') {
        rejected.push(['attachment', tr('channel.upload.failed')])
        continue
      }
      try {
        prepared.push(this.prepareAttachment(attachment))
      } catch (err) {
        rejected.push([attachmentDisplayName(attachment), safeUploadError(err)])
      }
    }

    if (prepared.length > 0) {
      const label = tr('channel.upload.label_telegram')
      this.uploads.schedule(async (trackerSignal) => {
        for (const item of prepared) {
          if (trackerSignal.aborted) return
          let notice: string
          try {
            await this.sendPreparedAttachment(bot, chatId, item, other, trackerSignal)
            this.recordSentActivity(participantId, chatId)
            notice = tr('channel.upload.succeeded_notice', { filename: item.filename })
          } catch (err) {
            if (trackerSignal.aborted) return
            notice = tr('channel.upload.failed_notice', {
              filename: item.filename,
              error: safeUploadError(err),
            })
            try {
              if (Object.keys(other).length > 0) {
                await bot.api.sendMessage(chatId, notice, other)
              } else {
                await bot.api.sendMessage(chatId, notice)
              }
            } catch (deliveryErr) {
              const errorType =
                deliveryErr instanceof Error ? deliveryErr.name || 'Error' : typeof deliveryErr
              console.warn(tr('channel.upload.status_delivery_failed', { error_type: errorType }))
            }
          }
          await pushUploadStatus(this.inboundHandler, {
            channel: this.name,
            participantId,
            conversationId,
            notice,
            label,
          })
        }
      })
    }

    return {
      started: prepared.map((p) => p.filename),
      rejected,
    }
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    if (!this.bot) throw new Error('TelegramChannel is not started')
    const attachments = message.attachments ?? []
    if (!message.content.trim() && attachments.length === 0) {
      throw new Error(tr('tool_result.communicate.message_empty'))
    }
    const chatId = this.parseChatId(message.participant_id)
    const other = this.parseThreadOptions(message.conversation_id)
    const chunks = message.content.trim() ? splitTelegramText(message.content) : []
    let textSent = false
    for (const chunk of chunks) {
      if (Object.keys(other).length > 0) {
        await this.bot.api.sendMessage(chatId, chunk, other)
      } else {
        await this.bot.api.sendMessage(chatId, chunk)
      }
      textSent = true
    }
    if (textSent) {
      this.recordSentActivity(message.participant_id, chatId)
    }

    if (attachments.length > 0) {
      const { started, rejected } = this.scheduleAttachmentUploads(
        this.bot,
        message.participant_id,
        chatId,
        message.conversation_id ?? null,
        other,
        attachments,
      )
      const outcome = formatUploadToolResult({
        participant: message.participant_id,
        textSent,
        started,
        rejected,
        sentKey: 'tool_result.communicate.telegram_sent',
        failedKey: 'tool_result.communicate.telegram_failed',
      })
      if (outcome.isError) {
        throw new Error(outcome.content)
      }
      return outcome.content
    }

    return tr('tool_result.communicate.telegram_sent', { participant: message.participant_id })
  }

  async openProgress(
    event: InboundChannelMessage,
    text: string,
  ): Promise<ProgressTransport | null> {
    if (!this.bot) return null
    const chatId = this.parseChatId(event.participant_id)
    const other = this.parseThreadOptions(event.conversation_id)
    const res =
      Object.keys(other).length > 0
        ? await this.bot.api.sendMessage(chatId, text, other)
        : await this.bot.api.sendMessage(chatId, text)
    const msgId =
      res &&
      typeof res === 'object' &&
      typeof (res as { message_id?: unknown }).message_id === 'number'
        ? (res as { message_id: number }).message_id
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
    const attachments = message.attachments ?? []
    const chatId = String(transport.telegram_chat_id)
    const other = this.parseThreadOptions(message.conversation_id)

    if (chunks.length === 0) {
      await this.closeProgress(transport, '')
      if (attachments.length === 0) {
        return { ok: false }
      }
      const { started, rejected } = this.scheduleAttachmentUploads(
        this.bot,
        message.participant_id,
        chatId,
        message.conversation_id ?? null,
        other,
        attachments,
      )
      const outcome = formatUploadToolResult({
        participant: message.participant_id,
        textSent: false,
        started,
        rejected,
        sentKey: 'tool_result.communicate.telegram_sent',
        failedKey: 'tool_result.communicate.telegram_failed',
      })
      if (outcome.isError) {
        return { ok: false }
      }
      return { ok: true, result: outcome.content }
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

    for (const extra of chunks.slice(1)) {
      if (Object.keys(other).length > 0) {
        await this.bot.api.sendMessage(transport.telegram_chat_id, extra, other)
      } else {
        await this.bot.api.sendMessage(transport.telegram_chat_id, extra)
      }
    }

    this.recordSentActivity(message.participant_id, chatId)

    if (attachments.length > 0) {
      const { started, rejected } = this.scheduleAttachmentUploads(
        this.bot,
        message.participant_id,
        chatId,
        message.conversation_id ?? null,
        other,
        attachments,
      )
      const outcome = formatUploadToolResult({
        participant: message.participant_id,
        textSent: true,
        started,
        rejected,
        sentKey: 'tool_result.communicate.telegram_sent',
        failedKey: 'tool_result.communicate.telegram_failed',
      })
      return { ok: true, result: outcome.content }
    }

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
