import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Bot, InputFile } from 'grammy'
import { tr, type ConnectionSummary, type IncomingAttachment } from '@coworker/core'
import { ChannelAccessDeniedError, inboundAccessDeniedMessage } from './access.js'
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
  ChannelAccessController,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundChannelMessage,
  InboundHandler,
  OutboundChannelMessage,
  ProgressTransport,
} from './types.js'

const TELEGRAM_TEXT_LIMIT = 4096
/** Pause before a failed update or poll is tried again (Python `_RETRY_SECONDS`). */
export const TELEGRAM_RETRY_SECONDS = 5
const TELEGRAM_ALLOWED_UPDATES = ['message', 'channel_post']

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
  /** Inbound access policy; normally installed by the registry or the managing runner. */
  accessController?: ChannelAccessController
  /** Pause between polling retries in seconds; defaults to 5 like Python. */
  retrySeconds?: number
}

export interface TelegramFilePayload {
  file_id: string
  file_unique_id?: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramChatLike {
  id: number
  type?: string
  title?: string
  username?: string
  first_name?: string
  last_name?: string
}

export interface TelegramUserLike {
  id?: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

export interface TelegramMessageLike {
  message_id?: number
  text?: string
  caption?: string
  message_thread_id?: number
  chat?: TelegramChatLike
  from?: TelegramUserLike
  sender_chat?: TelegramChatLike
  photo?: TelegramFilePayload[]
  animation?: TelegramFilePayload
  video?: TelegramFilePayload
  video_note?: TelegramFilePayload
  audio?: TelegramFilePayload
  voice?: TelegramFilePayload
  document?: TelegramFilePayload
  sticker?: Record<string, unknown>
  contact?: Record<string, unknown>
  location?: Record<string, unknown>
  venue?: Record<string, unknown>
  poll?: Record<string, unknown>
  dice?: Record<string, unknown>
  story?: Record<string, unknown>
  forward_origin?: Record<string, unknown>
  is_automatic_forward?: boolean
  reply_to_message?: TelegramMessageLike
  external_reply?: Record<string, unknown>
  reply_to_story?: Record<string, unknown>
  quote?: Record<string, unknown>
}

export interface TelegramUpdateLike {
  update_id?: number
  message?: TelegramMessageLike
  channel_post?: TelegramMessageLike
}

export interface TelegramHandlerContext {
  chat: TelegramChatLike
  from?: TelegramUserLike
  message: TelegramMessageLike
  update_id?: number
}

export interface TelegramBotLike {
  on(
    filter: 'message' | 'message:text',
    handler: (ctx: TelegramHandlerContext) => Promise<void> | void,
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
    /** Present on grammY bots; enables the channel's own offset-tracking long poll. */
    getUpdates?(
      args: { offset: number; timeout: number; allowed_updates?: string[] },
      signal?: AbortSignal,
    ): Promise<unknown>
    getMe?(signal?: AbortSignal): Promise<unknown>
  }
  start(options?: {
    onStart?: () => void
    timeout?: number
    allowed_updates?: string[]
  }): Promise<void> | void
  stop(): Promise<void> | void
  catch?(errorHandler: (err: unknown) => void | Promise<void>): void
}

/** An inbound update cannot become a valid Coworker event; it is dropped instead of retried. */
export class TelegramUpdateFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TelegramUpdateFormatError'
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Resolve after `ms`, or as soon as `signal` aborts. Yields `true` when aborted. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function updateMessage(update: TelegramUpdateLike): TelegramMessageLike | null {
  for (const key of ['message', 'channel_post'] as const) {
    const message = update[key]
    if (message && typeof message === 'object') return message
  }
  return null
}

interface PreparedTelegramAttachment {
  kind: 'photo' | 'video' | 'document'
  absPath: string
  filename: string
}

export type TelegramChatKind = 'private' | 'group' | 'channel'

/** A chat the Bot instance has already heard from (Python `telegram/state.py::TelegramContact`). */
export interface TelegramContact {
  chatId: number
  kind: TelegramChatKind
  displayName: string
  username: string
  participantId(instanceId: string): string
  lastSentAt: string | null
  lastReceivedAt: string | null
}

export function telegramParticipantId(instanceId: string, chatId: number | string): string {
  return `tg:${instanceId}:${chatId}`
}

/** Split `tg:{instance}:{chat_id}`; legacy `telegram:{chat_id}` maps onto the `default` instance. */
export function parseTelegramParticipant(participantId: string): {
  instanceId: string
  chatId: number
} {
  const parts = participantId.split(':')
  if (parts[0] === 'tg' && parts.length === 3 && parts[1] && parts[2]) {
    const chatId = Number(parts[2])
    if (Number.isInteger(chatId)) return { instanceId: parts[1], chatId }
  }
  if (parts[0] === 'telegram' && parts.length === 2 && parts[1]) {
    const chatId = Number(parts[1])
    if (Number.isInteger(chatId)) return { instanceId: 'default', chatId }
  }
  throw new Error(tr('channel.telegram.participant_invalid', { participant: participantId }))
}

/**
 * Telegram channel powered by `grammy`, aligned with Python's `tg:{instance_id}:{chat_id}`
 * participant ID convention and topic-only `conversation_id`.
 *
 * Inbound safety mirrors Python's `telegram/runner.py`: the channel owns its
 * long-poll offset, a rejected or failed update never escapes as an unhandled
 * rejection, a sender denied by the inbound policy gets the localized notice
 * and is not remembered as a contact, and polling errors back off and retry.
 */
export class TelegramChannel implements ChannelAdapter {
  readonly name = 'telegram'
  readonly participantPrefix = 'tg:'
  readonly requiresKnownParticipant = false
  readonly instanceId: string
  private bot: TelegramBotLike | null = null
  private inboundHandler: InboundHandler | null = null
  private access: ChannelAccessController | null = null
  private running = false
  /** True while the Bot API answered the last identity/poll request. */
  private ready = false
  private offset = 0
  private announcedAllowedUpdates = false
  private pollController: AbortController | null = null
  private readonly contacts = new Map<number, TelegramContact>()
  private readonly uploads = new UploadTracker()

  constructor(private readonly options: TelegramChannelOptions) {
    this.instanceId = options.instanceId?.trim() || 'default'
    this.access = options.accessController ?? null
  }

  setAccessController(access: ChannelAccessController): void {
    this.access = access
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

  knownParticipantIds(): string[] {
    return [...this.contacts.values()].map((c) => telegramParticipantId(this.instanceId, c.chatId))
  }

  resolveParticipant(participantId: string): string | null {
    // Allow legacy `telegram:<chat_id>` or bare `<chat_id>` shorthand when known
    if (participantId.startsWith('telegram:')) {
      const chatId = participantId.slice('telegram:'.length)
      return telegramParticipantId(this.instanceId, chatId)
    }
    const candidate = telegramParticipantId(this.instanceId, participantId)
    const chatId = Number(participantId)
    if (Number.isInteger(chatId) && this.contacts.has(chatId)) return candidate
    return null
  }

  recordReceived(participantId: string): void {
    const existing = this.findContact(participantId)
    if (existing) {
      existing.lastReceivedAt = new Date().toISOString()
    }
  }

  listConnections(): ConnectionSummary[] {
    return [...this.contacts.values()].map((c) => ({
      participant_id: telegramParticipantId(this.instanceId, c.chatId),
      channel: this.name,
      kind: `telegram:${c.kind}`,
      display_name: c.displayName,
      active: this.ready,
      last_sent_at: c.lastSentAt,
      last_received_at: c.lastReceivedAt,
    }))
  }

  contactsList(): TelegramContact[] {
    return [...this.contacts.values()]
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

    bot.on('message', (ctx) => this.handleRegisteredMessage(bot, ctx, signal))
    // grammY rethrows middleware errors from its default handler, which would
    // surface as an unhandled rejection. Ours only logs; polling retries on its own.
    bot.catch?.((err) => {
      this.logPollFailure(err)
    })

    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )

    this.running = true
    this.announcedAllowedUpdates = false
    if (bot.api.getUpdates) {
      const pollController = new AbortController()
      this.pollController = pollController
      void this.runPollingLoop(bot, AbortSignal.any([signal, pollController.signal]))
      return
    }
    // A bot without `getUpdates` (custom clients, test doubles) drives the
    // registered handler itself; fall back to whatever its `start` does.
    void Promise.resolve(
      bot.start({ timeout: pollTimeoutSeconds, allowed_updates: [...TELEGRAM_ALLOWED_UPDATES] }),
    ).catch((err) => {
      this.logPollFailure(err)
    })
  }

  /**
   * Own long-poll loop. Unlike grammY's built-in one it keeps the offset on a
   * failed update (so the update is retried, never skipped), applies
   * `poll_timeout_seconds`, and turns every transport error into a logged
   * back-off instead of a rejected promise.
   */
  private async runPollingLoop(bot: TelegramBotLike, signal: AbortSignal): Promise<void> {
    let degraded = false
    let identified = false
    while (!signal.aborted) {
      try {
        if (!identified) {
          await this.identifyBot(bot, signal)
          identified = true
        }
        this.ready = true
        if (degraded) {
          degraded = false
          console.info(tr('channel.telegram.poll_recovered', { instance: this.instanceId }))
        }
        if (await this.pollBatch(bot, signal)) continue
        // An update failed mid-batch: fetch it again after a pause, offset unchanged.
        if (await pause(this.retryMs(), signal)) break
      } catch (err) {
        this.ready = false
        if (signal.aborted) break
        if (!degraded) {
          degraded = true
          console.warn(
            tr('channel.telegram.poll_failed', {
              instance: this.instanceId,
              error: describeError(err),
            }),
          )
        }
        if (await pause(this.retryMs(), signal)) break
      }
    }
    this.ready = false
  }

  /** Bind the persisted offset and contacts to the Bot behind this token (Python `reset_for_bot`). */
  private async identifyBot(bot: TelegramBotLike, signal: AbortSignal): Promise<void> {
    if (!bot.api.getMe) return
    const me = (await bot.api.getMe(signal)) as { id?: unknown } | null
    const botUserId = me?.id
    if (typeof botUserId !== 'number') {
      throw new Error(tr('channel.telegram.bot_identity_invalid'))
    }
  }

  /** Fetch and deliver one batch. Resolves `false` when an update must be retried. */
  private async pollBatch(bot: TelegramBotLike, signal: AbortSignal): Promise<boolean> {
    const getUpdates = bot.api.getUpdates!
    const allowedUpdates = this.announcedAllowedUpdates ? undefined : [...TELEGRAM_ALLOWED_UPDATES]
    const updates = (await getUpdates(
      {
        offset: this.offset,
        timeout: this.pollTimeoutSeconds(),
        ...(allowedUpdates ? { allowed_updates: allowedUpdates } : {}),
      },
      signal,
    )) as unknown
    this.announcedAllowedUpdates = true
    if (!Array.isArray(updates)) return true
    for (const raw of updates) {
      const update = (raw ?? {}) as TelegramUpdateLike
      const updateId = update.update_id
      if (typeof updateId !== 'number' || updateId < this.offset) continue
      if (!(await this.consumeUpdate(bot, update, updateId, signal))) return false
      this.offset = updateId + 1
    }
    return true
  }

  /** Deliver one update; resolves `false` unless polling may advance past it. */
  private async consumeUpdate(
    bot: TelegramBotLike,
    update: TelegramUpdateLike,
    updateId: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const message = updateMessage(update)
    if (!message) return true
    const ctx = this.contextFor(message, updateId)
    try {
      await this.publishMessage(bot, ctx, signal)
      return true
    } catch (err) {
      if (signal.aborted) return false
      if (err instanceof TelegramUpdateFormatError) {
        // The update can never become a valid event: log it and move on.
        console.warn(
          tr('channel.telegram.update_invalid', {
            instance: this.instanceId,
            update: updateId,
            error: describeError(err),
          }),
        )
        return true
      }
      console.warn(
        tr('channel.telegram.update_retrying', {
          instance: this.instanceId,
          update: updateId,
          error: describeError(err),
        }),
      )
      return false
    }
  }

  /** Entry used by the handler registered through `bot.on`: it never rejects. */
  private async handleRegisteredMessage(
    bot: TelegramBotLike,
    ctx: TelegramHandlerContext,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.publishMessage(bot, ctx, signal)
    } catch (err) {
      if (!signal.aborted) this.logPollFailure(err)
    }
  }

  private contextFor(message: TelegramMessageLike, updateId?: number): TelegramHandlerContext {
    const chat = message.chat
    if (!chat) {
      throw new TelegramUpdateFormatError(tr('channel.telegram.chat_invalid'))
    }
    return { chat, from: message.from, message, update_id: updateId }
  }

  private pollTimeoutSeconds(): number {
    return typeof this.options.pollTimeoutSeconds === 'number' &&
      this.options.pollTimeoutSeconds > 0
      ? this.options.pollTimeoutSeconds
      : 30
  }

  private retryMs(): number {
    const seconds = this.options.retrySeconds
    return (typeof seconds === 'number' && seconds >= 0 ? seconds : TELEGRAM_RETRY_SECONDS) * 1000
  }

  private logPollFailure(err: unknown): void {
    console.warn(
      tr('channel.telegram.poll_failed', {
        instance: this.instanceId,
        error: describeError(err),
      }),
    )
  }

  private contactFor(ctx: TelegramHandlerContext): TelegramContact {
    const chat = ctx.chat
    if (!chat || typeof chat.id !== 'number') {
      throw new TelegramUpdateFormatError(tr('channel.telegram.chat_invalid'))
    }
    const username = String(chat.username ?? '')
    const displayName =
      chat.title ||
      [String(chat.first_name ?? '').trim(), String(chat.last_name ?? '').trim()]
        .filter(Boolean)
        .join(' ') ||
      (username ? `@${username}` : ctx.from?.first_name || ctx.from?.username || '')
    const kind: TelegramChatKind =
      chat.type === 'private' ? 'private' : chat.type === 'channel' ? 'channel' : 'group'
    return {
      chatId: chat.id,
      kind,
      displayName,
      username,
      participantId: (instanceId) => telegramParticipantId(instanceId, chat.id),
      lastSentAt: null,
      lastReceivedAt: null,
    }
  }

  /**
   * Turn one Telegram message into an inbound event (Python `_publish_update`).
   *
   * The inbound policy is checked before any protocol state is recorded, so a
   * denied sender is never remembered as a contact and never makes the Bot
   * download media. The registry repeats the check; its typed denial is caught
   * here and answered the same way.
   */
  private async publishMessage(
    bot: TelegramBotLike,
    ctx: TelegramHandlerContext,
    signal: AbortSignal,
  ): Promise<void> {
    const contact = this.contactFor(ctx)
    const participantId = telegramParticipantId(this.instanceId, contact.chatId)
    const threadId = ctx.message.message_thread_id
    const conversationId = typeof threadId === 'number' ? String(threadId) : null
    const other = this.parseThreadOptions(conversationId)
    if (this.access && !this.access.allows(this.name, participantId, 'inbound')) {
      await this.rejectInbound(bot, participantId, String(contact.chatId), other)
      return
    }
    const inboundHandler = this.inboundHandler
    if (!inboundHandler) {
      throw new Error(tr('channel.telegram.inbound_unhandled', { instance: this.instanceId }))
    }

    const attachments = await this.collectMessageAttachments(bot, ctx.message, signal)
    const text = String(ctx.message.text ?? ctx.message.caption ?? '')
    const content =
      text || (attachments.length > 0 ? attachments.map((a) => `[${a.filename}]`).join(' ') : '')
    if (!content && attachments.length === 0) return

    try {
      await inboundHandler({
        channel: this.name,
        participant_id: participantId,
        conversation_id: conversationId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        metadata: { from_id: ctx.from?.id, instance_id: this.instanceId },
      })
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) {
        await this.rejectInbound(bot, participantId, String(contact.chatId), other, {
          recordInbound: false,
        })
        return
      }
      throw err
    }
    this.rememberContact(contact)
  }

  /** Answer a policy-rejected sender with the localized notice (Python `_reject_inbound`). */
  private async rejectInbound(
    bot: TelegramBotLike,
    participantId: string,
    chatId: number | string,
    other: Record<string, unknown>,
    options: { recordInbound?: boolean } = {},
  ): Promise<void> {
    if (options.recordInbound !== false) {
      this.access?.traffic.record({
        direction: 'inbound',
        channel: this.name,
        participant_id: participantId,
        status: 'denied',
        source: this.name,
        reason: 'policy',
      })
      console.info(
        tr('channel.access.inbound_denied', {
          channel: this.name,
          participant: participantId,
        }),
      )
    }
    const notice = inboundAccessDeniedMessage()
    try {
      await this.sendText(bot, chatId, notice, other)
      this.access?.traffic.record({
        direction: 'outbound',
        channel: this.name,
        participant_id: participantId,
        status: 'sent',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
    } catch (error) {
      this.access?.traffic.record({
        direction: 'outbound',
        channel: this.name,
        participant_id: participantId,
        status: 'failed',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
      console.warn(
        tr('channel.access.inbound_denied_reply_failed', {
          channel: this.name,
          participant: participantId,
          error: describeError(error),
        }),
      )
    }
  }

  private async sendText(
    bot: TelegramBotLike,
    chatId: number | string,
    text: string,
    other: Record<string, unknown>,
  ): Promise<void> {
    if (Object.keys(other).length > 0) {
      await bot.api.sendMessage(chatId, text, other)
    } else {
      await bot.api.sendMessage(chatId, text)
    }
  }

  private rememberContact(contact: TelegramContact): void {
    const existing = this.contacts.get(contact.chatId)
    if (existing) {
      if (contact.displayName) existing.displayName = contact.displayName
      if (contact.username) existing.username = contact.username
      existing.kind = contact.kind
    } else {
      this.contacts.set(contact.chatId, contact)
    }
  }

  private findContact(participantId: string): TelegramContact | null {
    try {
      const { chatId } = parseTelegramParticipant(participantId)
      return this.contacts.get(chatId) ?? null
    } catch {
      return null
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false
    this.ready = false
    this.pollController?.abort(new Error('Telegram polling stopped'))
    this.pollController = null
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

  private recordSentActivity(participantId: string): void {
    const existing = this.findContact(participantId)
    if (existing) {
      existing.lastSentAt = new Date().toISOString()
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
            this.recordSentActivity(participantId)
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
      this.recordSentActivity(message.participant_id)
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

    this.recordSentActivity(message.participant_id)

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
