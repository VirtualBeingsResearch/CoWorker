import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Bot, InputFile } from 'grammy'
import { getLogger } from '@coworker/logging'
import { tr as trCore } from '@coworker/i18n'
import { trTelegram as tr } from '../i18n.js'
import {
  ChannelAccessDeniedError,
  ChannelDeliveryError,
  attachmentDisplayName,
  channelStateDir,
  describeSendError,
  deliveryCutPoint,
  tailDeliveryComplete,
  type ChannelCapabilities,
  type ChannelRuntimeContext,
  type ConnectionSummary,
  type IncomingAttachment,
  type InboundChannelMessage,
  type InboundHandler,
  type OpaqueProgressHandle,
  type OutboundChannelMessage,
  type ProgressTailDelivery,
} from '@coworker/channel-contracts'
import {
  TelegramUpdateFormatError,
  contactFor,
  conversationIdFor,
  mediaFor,
  messageContent,
  messageForUpdate,
  type TelegramContactInfo,
  type TelegramMedia,
} from './telegramAdapter.js'
import { AttachmentValidationError } from '@coworker/channel-contracts'
import { TelegramStateStore, type TelegramState } from './telegramState.js'

const log = getLogger('channels.telegram')

const TELEGRAM_TEXT_LIMIT = 4096
/** Pause before a failed update or poll is tried again (Python `_RETRY_SECONDS`). */
export const TELEGRAM_RETRY_SECONDS = 5
const TELEGRAM_ALLOWED_UPDATES = ['message', 'channel_post']

/**
 * Describes a reply that stopped part-way so the model resends only what is
 * missing (Python `partial_delivery_note`). The wording is Telegram's own
 * localized notice; the cut point comes from the shared contract helper.
 */
function telegramPartialDeliveryNote(
  participantId: string,
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
): string {
  const cut = deliveryCutPoint(chunks, attachments, delivery)
  const cutText =
    cut.kind === 'text'
      ? trCore('tool_result.communicate.cut_at_text', { preview: cut.preview })
      : trCore('tool_result.communicate.cut_at_attachment', { filename: cut.filename })
  return tr('tool_result.communicate.telegram_sent_partial', {
    participant: participantId,
    chunks_sent: delivery.chunksSent + 1,
    chunks_total: delivery.chunksTotal + 1,
    attachments_sent: delivery.attachmentsSent,
    attachments_total: delivery.attachmentsTotal,
    cut: cutText,
    error: delivery.error ?? '',
  })
}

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
  /** Runtime context the host injected into the manager's adapter start. */
  context: ChannelRuntimeContext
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
  /** Pause between polling retries in seconds; defaults to 5 like Python. */
  retrySeconds?: number
}

/** `telegram/<instance>.json` under the channel state directory, like Python's `state_dir`. */
export function telegramStatePath(dataDir: string, instanceId: string, stateDir?: string): string {
  return path.join(channelStateDir(dataDir, stateDir), 'telegram', `${instanceId}.json`)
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

/** A Telegram file exceeded the download limit; the message still arrives with a note. */
export class TelegramFileTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TelegramFileTooLargeError'
  }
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

/**
 * `conversation_id` is a forum topic's `message_thread_id`, so it must be a
 * positive integer (Python `_thread_id`); anything else is a caller error.
 */
function threadIdFor(value: string | null | undefined): number | null {
  if (value === undefined || value === null || value === '') return null
  const threadId = Number(value)
  if (!Number.isInteger(threadId) || threadId <= 0) {
    throw new TelegramUpdateFormatError(
      tr('channel.telegram.conversation_invalid', { conversation: value }),
    )
  }
  return threadId
}

/** Quote each path segment of a Bot API file path, like Python's `_encoded_file_url`. */
function encodeFilePath(filePath: string): string {
  return filePath
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/**
 * The raw message as the adapter reads it. grammY lifts `chat` and `from` onto
 * the context, so they are folded back in when the message itself lacks them.
 */
function rawMessage(ctx: TelegramHandlerContext): TelegramMessageLike {
  const message = ctx.message
  if (message.chat) return message
  const from = message.from ?? ctx.from
  return { ...message, chat: ctx.chat, ...(from ? { from } : {}) }
}

interface PreparedTelegramAttachment {
  kind: 'photo' | 'video' | 'document'
  absPath: string
  filename: string
}

/** A chat the Bot instance has already heard from (Python `telegram/state.py::TelegramContact`). */
export type TelegramContact = TelegramContactInfo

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
export class TelegramChannel {
  readonly name = 'telegram'
  readonly participantPrefix = 'tg:'
  /**
   * Only a chat this Bot has heard from may be written to (Python's
   * `TelegramChannel.requires_known_participant`), so the agent cannot
   * message an arbitrary chat id. The manager that registers several Bots
   * carries the same guarantee for all of them.
   */
  readonly requiresKnownParticipant = true
  readonly instanceId: string
  private bot: TelegramBotLike | null = null
  private inboundHandler: InboundHandler | null = null
  private running = false
  /** True while the Bot API answered the last identity/poll request. */
  private ready = false
  private announcedAllowedUpdates = false
  private pollController: AbortController | null = null
  private pollTask: Promise<void> | null = null
  private stopPromise: Promise<void> | null = null
  /** Update offset and known chats; persisted per Bot instance when a data directory is set. */
  private readonly state: TelegramState
  private readonly stateStore: TelegramStateStore | null
  private readonly uploads: ReturnType<ChannelRuntimeContext['uploads']['createTracker']>

  constructor(private readonly options: TelegramChannelOptions) {
    this.instanceId = options.instanceId?.trim() || 'default'
    const dataDir = options.context.storage.pluginDataDir?.trim()
    const stateDir = options.context.storage.legacyStateDir
    this.stateStore = new TelegramStateStore(
      dataDir ? telegramStatePath(dataDir, this.instanceId, stateDir || undefined) : null,
    )
    this.state = this.stateStore.load()
    this.uploads = options.context.uploads.createTracker()
  }

  /**
   * Offer placeholders in private chats only (Python `capabilities_for`).
   *
   * A group message cannot be overwritten in place without deciding which
   * member it belongs to, so those chats keep the normal send path.
   */
  capabilitiesFor(participantId?: string): ChannelCapabilities {
    return {
      conversation_id: true,
      attachments: true,
      extra: false,
      progress: this.isPrivateChat(participantId ?? ''),
    }
  }

  private isPrivateChat(participantId: string): boolean {
    const contact = this.findContact(participantId)
    if (contact) return contact.kind === 'private'
    // A chat's first update is published before its contact is recorded, so
    // fall back to Telegram's ID convention: users are positive, groups,
    // supergroups and channels are negative.
    try {
      return parseTelegramParticipant(participantId).chatId > 0
    } catch {
      return false
    }
  }

  knownParticipantIds(): string[] {
    return [...this.state.contacts.values()].map((c) =>
      telegramParticipantId(this.instanceId, c.chatId),
    )
  }

  /**
   * Resolve a shorthand against the chats this Bot knows (Python
   * `resolve_participant`): a bare `<chat_id>`, or `<instance>:<chat_id>`
   * naming this instance. The legacy `telegram:<chat_id>` is an alias for the
   * `default` instance. A chat nothing has been heard from does not resolve.
   */
  resolveParticipant(participantId: string): string | null {
    let instanceHint = ''
    let chatHint = participantId.trim()
    const separator = chatHint.indexOf(':')
    if (separator >= 0) {
      instanceHint = chatHint.slice(0, separator)
      chatHint = chatHint.slice(separator + 1)
    }
    if (instanceHint === 'telegram') instanceHint = 'default'
    if (instanceHint && instanceHint !== this.instanceId) return null
    if (!/^[+-]?\d+$/.test(chatHint)) return null
    const chatId = Number(chatHint)
    if (!Number.isSafeInteger(chatId) || !this.state.contacts.has(chatId)) return null
    return telegramParticipantId(this.instanceId, chatId)
  }

  recordReceived(participantId: string): void {
    this.options.context.activity.recordReceived(participantId)
  }

  listConnections(): ConnectionSummary[] {
    return [...this.state.contacts.values()].map((c) => {
      const participantId = telegramParticipantId(this.instanceId, c.chatId)
      const activity = this.options.context.activity.get(participantId)
      return {
        participant_id: participantId,
        channel: this.name,
        kind: `telegram:${c.kind}`,
        display_name: c.displayName,
        active: this.ready,
        last_sent_at: activity.last_sent_at,
        last_received_at: activity.last_received_at,
      }
    })
  }

  contactsList(): TelegramContact[] {
    return [...this.state.contacts.values()]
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
      this.pollTask = this.runPollingLoop(bot, AbortSignal.any([signal, pollController.signal]))
        .catch(() => {})
        .finally(() => {
          if (this.pollController === pollController) {
            this.pollController = null
          }
        })
      return
    }
    // A bot without `getUpdates` (custom clients, test doubles) drives the
    // registered handler itself; fall back to whatever its `start` does.
    this.ready = true
    void Promise.resolve(
      bot.start({ timeout: pollTimeoutSeconds, allowed_updates: [...TELEGRAM_ALLOWED_UPDATES] }),
    ).catch((err) => {
      this.ready = false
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
          log.info(tr('channel.telegram.poll_recovered', { instance: this.instanceId }))
        }
        if (await this.pollBatch(bot, signal)) continue
        // An update failed mid-batch: fetch it again after a pause, offset unchanged.
        if (await pause(this.retryMs(), signal)) break
      } catch (err) {
        this.ready = false
        if (signal.aborted) break
        if (!degraded) {
          degraded = true
          // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
          log.warn(
            tr('channel.telegram.poll_failed', { instance: this.instanceId, error: '' }),
            err,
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
    // Another Bot behind the same instance id must not resume the old offset or chats.
    if (this.state.resetForBot(botUserId)) this.stateStore?.save(this.state)
  }

  /** Fetch and deliver one batch. Resolves `false` when an update must be retried. */
  private async pollBatch(bot: TelegramBotLike, signal: AbortSignal): Promise<boolean> {
    const allowedUpdates = this.announcedAllowedUpdates ? undefined : [...TELEGRAM_ALLOWED_UPDATES]
    // grammY's `bot.api` is an `Api` class instance: the method must be called
    // on its receiver, or `this` is lost and every poll attempt fails with
    // "Cannot read properties of undefined (reading 'raw')".
    const updates = (await bot.api.getUpdates!(
      {
        offset: this.state.offset,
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
      if (typeof updateId !== 'number' || updateId < this.state.offset) continue
      if (!(await this.consumeUpdate(bot, update, updateId, signal))) return false
      this.state.offset = updateId + 1
      this.stateStore?.save(this.state)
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
    const message = messageForUpdate(update)
    if (!message) return true
    try {
      await this.publishMessage(bot, this.contextFor(message, updateId), signal)
      return true
    } catch (err) {
      if (signal.aborted) return false
      if (err instanceof TelegramUpdateFormatError) {
        // The update can never become a valid event: log it and move on.
        log.warn(
          tr('channel.telegram.update_invalid', {
            instance: this.instanceId,
            update: updateId,
            error: '',
          }),
          err,
        )
        return true
      }
      log.warn(
        tr('channel.telegram.update_retrying', {
          instance: this.instanceId,
          update: updateId,
          error: '',
        }),
        err,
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
    log.warn(tr('channel.telegram.poll_failed', { instance: this.instanceId, error: '' }), err)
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
    const message = rawMessage(ctx)
    const contact = contactFor(message)
    const participantId = telegramParticipantId(this.instanceId, contact.chatId)
    const conversationId = conversationIdFor(message)
    const other = this.parseThreadOptions(conversationId)
    if (!this.options.context.access.allows('inbound', participantId, this.name)) {
      await this.rejectInbound(bot, participantId, String(contact.chatId), other)
      return
    }
    const inboundHandler = this.inboundHandler
    if (!inboundHandler) {
      throw new Error(tr('channel.telegram.inbound_unhandled', { instance: this.instanceId }))
    }

    // The media summary is part of the text, so a photo without a caption, or
    // one that could not be downloaded, is never dropped silently.
    const media = mediaFor(message)
    const attachments: IncomingAttachment[] = []
    let content = messageContent(message, media)
    if (media) {
      try {
        const saved = await this.downloadMedia(bot, media, signal)
        attachments.push(saved)
        content = messageContent(message, media, saved)
      } catch (err) {
        if (signal.aborted) throw err
        if (err instanceof TelegramFileTooLargeError) {
          content = `${content}\n${tr('channel.telegram.attachment_skipped', { filename: media.filename })}`
        } else {
          log.warn(
            tr('channel.telegram.download_failed', {
              instance: this.instanceId,
              filename: media.filename,
              error: '',
            }),
            err,
          )
          content = `${content}\n${tr('channel.telegram.attachment_unavailable', { filename: media.filename })}`
        }
      }
    }

    try {
      await inboundHandler({
        channel: this.name,
        participant_id: participantId,
        conversation_id: conversationId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        metadata: { from_id: message.from?.id, instance_id: this.instanceId },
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
      this.options.context.traffic.record({
        direction: 'inbound',
        participant_id: participantId,
        status: 'denied',
        source: this.name,
        reason: 'policy',
      })
      log.info(
        trCore('channel.access.inbound_denied', {
          channel: this.name,
          participant: participantId,
        }),
      )
    }
    const notice = trCore('channel.access.inbound_denied_reply')
    try {
      await this.sendText(bot, chatId, notice, other)
      this.options.context.traffic.record({
        direction: 'outbound',
        participant_id: participantId,
        status: 'sent',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
    } catch (error) {
      this.options.context.traffic.record({
        direction: 'outbound',
        participant_id: participantId,
        status: 'failed',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
      log.warn(
        trCore('channel.access.inbound_denied_reply_failed', {
          channel: this.name,
          participant: participantId,
          error: '',
        }),
        error,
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

  /** Remember an admitted chat once its message was accepted (Python `_publish_update`). */
  private rememberContact(contact: TelegramContactInfo): void {
    this.state.contacts.set(contact.chatId, contact)
    this.stateStore?.save(this.state)
    this.options.context.activity.recordReceived(
      telegramParticipantId(this.instanceId, contact.chatId),
    )
  }

  private findContact(participantId: string): TelegramContact | null {
    try {
      const { chatId } = parseTelegramParticipant(participantId)
      return this.state.contacts.get(chatId) ?? null
    } catch {
      return null
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    if (!this.running && !this.pollTask && !this.bot) return
    const run = (async () => {
      this.running = false
      this.ready = false
      this.pollController?.abort(new Error('Telegram polling stopped'))
      this.pollController = null
      const pollTask = this.pollTask
      this.pollTask = null
      await this.uploads.cancel()
      await this.bot?.stop()
      this.bot = null
      if (pollTask) {
        await pollTask
      }
    })()
    const tracked = run.finally(() => {
      if (this.stopPromise === tracked) {
        this.stopPromise = null
      }
    })
    this.stopPromise = tracked
    return tracked
  }

  async drainUploads(): Promise<void> {
    await this.uploads.drain()
  }

  /**
   * Fetch one media item to disk (Python `client.download_file`).
   *
   * Rejects with `TelegramFileTooLargeError` when the declared or the received
   * size exceeds `max_download_mb`. A local Bot API server hands out paths on
   * this machine; those are copied instead of downloaded.
   */
  private async downloadMedia(
    bot: TelegramBotLike,
    media: TelegramMedia,
    signal: AbortSignal,
  ): Promise<IncomingAttachment> {
    const maxBytes = (this.options.maxDownloadMb ?? 20) * 1024 * 1024
    const tooLarge = (size: number) =>
      new TelegramFileTooLargeError(
        tr('channel.telegram.download_too_large', { size, limit: maxBytes }),
      )
    if (typeof media.fileSize === 'number' && media.fileSize > maxBytes) {
      throw tooLarge(media.fileSize)
    }
    if (!bot.api.getFile) throw new Error(tr('channel.telegram.file_path_missing'))
    const fileInfo = await bot.api.getFile(media.fileId)
    if (typeof fileInfo?.file_size === 'number' && fileInfo.file_size > maxBytes) {
      throw tooLarge(fileInfo.file_size)
    }
    const filePath = String(fileInfo?.file_path ?? '').trim()
    if (!filePath) throw new Error(tr('channel.telegram.file_path_missing'))

    let buf: Buffer
    let contentDisposition: string | null = null
    let contentType: string | null = null
    if (existsSync(filePath)) {
      // Mirror python-telegram-bot's local Bot API Server path detection.
      buf = readFileSync(filePath)
      if (buf.byteLength > maxBytes) throw tooLarge(buf.byteLength)
    } else {
      const baseRoot = (this.options.apiBaseUrl?.trim() || 'https://api.telegram.org').replace(
        /\/+$/,
        '',
      )
      const fileUrl = `${baseRoot}/file/bot${this.options.botToken}/${encodeFilePath(filePath)}`
      const fetchFn = this.options.fetchImpl ?? globalThis.fetch
      const timeoutMs = Math.max(10_000, (this.options.uploadTimeoutSeconds ?? 60) * 1000)
      const res = await fetchFn(fileUrl, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
      if (!res.ok) {
        throw new Error(tr('channel.telegram.download_http_failed', { status: res.status }))
      }
      contentDisposition = res.headers.get('content-disposition')
      contentType = res.headers.get('content-type')
      const declaredLen = Number(res.headers.get('content-length') ?? '')
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) throw tooLarge(declaredLen)
      buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) throw tooLarge(buf.byteLength)
    }

    // Prefer the name the sender gave. Photos always keep Telegram's generated
    // name; for an unnamed file a real extension on the stored path is kept and
    // the declared media type repairs a missing one.
    const remoteBasename = path.posix.basename(filePath)
    const remoteExt = path.extname(remoteBasename).toLowerCase()
    const keepRemoteName =
      media.kind !== 'photo' && remoteBasename && remoteExt && remoteExt !== '.bin'
    const preferredFilename =
      media.declaredName || (keepRemoteName ? remoteBasename : media.filename)
    const { filename, mediaType } = this.options.context.attachments.resolveMeta({
      buffer: buf,
      preferredFilename,
      contentDisposition,
      contentType,
      fallbackBasename: media.filename,
      fallbackExt: path.extname(media.filename),
      fallbackMime: media.mediaType,
    })

    return this.options.context.attachments.saveInbound({ buffer: buf, filename, mediaType })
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
    const threadId = threadIdFor(conversationId)
    if (threadId !== null) other['message_thread_id'] = threadId
    return other
  }

  private recordSentActivity(participantId: string): void {
    this.options.context.activity.recordSent(participantId)
  }

  private prepareAttachment(attachment: Record<string, unknown>): PreparedTelegramAttachment {
    const attachmentType = String(attachment['type'] ?? 'file').trim() || 'file'
    if (attachmentType !== 'image' && attachmentType !== 'file') {
      throw new AttachmentValidationError(
        tr('channel.telegram.attachment_type_invalid', { type: attachmentType }),
      )
    }
    const rawPath = String(attachment['path'] ?? '').trim()
    const absPath = this.options.context.attachments.resolveOutboundPath(rawPath)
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
        rejected.push(['attachment', trCore('channel.upload.failed')])
        continue
      }
      try {
        prepared.push(this.prepareAttachment(attachment))
      } catch (err) {
        rejected.push([
          attachmentDisplayName(attachment),
          this.options.context.uploads.safeError(err),
        ])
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
            notice = trCore('channel.upload.succeeded_notice', { filename: item.filename })
          } catch (err) {
            if (trackerSignal.aborted) return
            notice = trCore('channel.upload.failed_notice', {
              filename: item.filename,
              error: this.options.context.uploads.safeError(err),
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
              log.warn(trCore('channel.upload.status_delivery_failed', { error_type: errorType }))
            }
          }
          await this.options.context.uploads.pushStatus({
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

  /**
   * Deliver text now and upload attachments in the background (Python
   * `TelegramChannel.send`). A failed send is reported with the localized
   * `telegram_failed` text and its reason.
   */
  async send(message: OutboundChannelMessage): Promise<string> {
    if (!message.content.trim() && (message.attachments ?? []).length === 0) {
      throw new Error(trCore('tool_result.communicate.message_empty'))
    }
    try {
      return await this.deliver(message)
    } catch (err) {
      if (err instanceof ChannelDeliveryError) throw err
      throw new ChannelDeliveryError(
        tr('tool_result.communicate.telegram_failed', { error: describeSendError(err) }),
      )
    }
  }

  /** The delivery itself; `send` wraps whatever this throws. */
  private async deliver(message: OutboundChannelMessage): Promise<string> {
    if (!this.bot || !this.ready) {
      throw new Error(tr('channel.telegram.bot_unavailable', { instance: this.instanceId }))
    }
    const attachments = message.attachments ?? []
    const chatId = this.parseChatId(message.participant_id)
    const other = this.parseThreadOptions(message.conversation_id)
    const chunks = message.content.trim() ? splitTelegramText(message.content) : []
    let textSent = false
    for (const chunk of chunks) {
      await this.sendText(this.bot, chatId, chunk, other)
      textSent = true
    }
    if (textSent) {
      this.recordSentActivity(message.participant_id)
    }

    if (attachments.length > 0) {
      return this.uploadToolResult(
        message.participant_id,
        textSent,
        this.scheduleAttachmentUploads(
          this.bot,
          message.participant_id,
          chatId,
          message.conversation_id ?? null,
          other,
          attachments,
        ),
      )
    }

    return tr('tool_result.communicate.telegram_sent', { participant: message.participant_id })
  }

  /** `communicate` result for a send whose files continue in the background (Python `upload_tool_result`). */
  private uploadToolResult(
    participantId: string,
    textSent: boolean,
    scheduled: { started: string[]; rejected: Array<[string, string]> },
  ): string {
    const outcome = this.options.context.uploads.formatToolResult({
      participant: participantId,
      textSent,
      started: scheduled.started,
      rejected: scheduled.rejected,
      sentKey: 'tool_result.communicate.telegram_sent',
      failedKey: 'tool_result.communicate.telegram_failed',
      translate: tr,
    })
    if (outcome.isError) throw new ChannelDeliveryError(outcome.content)
    return outcome.content
  }

  async openProgress(
    event: InboundChannelMessage,
    text: string,
  ): Promise<OpaqueProgressHandle | null> {
    if (!this.bot || !this.ready) return null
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
      state: { chat_id: chatId, message_id: msgId },
      restorable: true,
    }
  }

  /** Reads the chat/message pair out of a handle's opaque state. */
  private handleIds(handle: OpaqueProgressHandle): { chatId: string; messageId: number } | null {
    const chatId = handle.state['chat_id']
    const messageId = handle.state['message_id']
    if (chatId == null || typeof messageId !== 'number') return null
    return { chatId: String(chatId), messageId }
  }

  async overwriteProgress(
    handle: OpaqueProgressHandle,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }> {
    const ids = this.handleIds(handle)
    if (!this.bot || !ids) {
      return { ok: false }
    }
    const chunks = message.content.trim() ? splitTelegramText(message.content) : []
    const attachments = message.attachments ?? []
    const chatId = ids.chatId
    const other = this.parseThreadOptions(message.conversation_id)

    if (chunks.length === 0) {
      // 没有正文就没什么可覆盖的：撤掉占位，再按普通发送的语义回报。
      await this.discardPlaceholder(handle)
      if (attachments.length === 0) {
        return { ok: false }
      }
      return {
        ok: true,
        result: this.uploadToolResult(
          message.participant_id,
          false,
          this.scheduleAttachmentUploads(
            this.bot,
            message.participant_id,
            chatId,
            message.conversation_id ?? null,
            other,
            attachments,
          ),
        ),
      }
    }
    if (!this.bot.api.editMessageText) {
      await this.discardPlaceholder(handle)
      return { ok: false }
    }
    try {
      await this.bot.api.editMessageText(chatId, ids.messageId, chunks[0]!)
    } catch {
      // 正文没能写进占位，用户什么也没收到：撤掉占位后交给协调器降级为普通发送。
      await this.discardPlaceholder(handle)
      return { ok: false }
    }

    this.recordSentActivity(message.participant_id)

    const delivery = await this.sendProgressTail(chatId, other, chunks.slice(1))
    if (!tailDeliveryComplete(delivery)) {
      // 正文开头已经在原占位消息里：删掉它等于撤回已送达的回复，整条重发又会
      // 重复。如实报告送到了哪一块、从哪一段起没送到，让模型只补发缺的部分。
      // 正文中断时附件还没开始上传。
      return {
        ok: true,
        result: telegramPartialDeliveryNote(message.participant_id, chunks, attachments, {
          ...delivery,
          attachmentsSent: 0,
          attachmentsTotal: attachments.length,
        }),
      }
    }

    if (attachments.length > 0) {
      return {
        ok: true,
        result: this.uploadToolResult(
          message.participant_id,
          true,
          this.scheduleAttachmentUploads(
            this.bot,
            message.participant_id,
            chatId,
            message.conversation_id ?? null,
            other,
            attachments,
          ),
        ),
      }
    }

    return {
      ok: true,
      result: tr('tool_result.communicate.telegram_sent', { participant: message.participant_id }),
    }
  }

  /**
   * Send what did not fit into the placeholder, one chunk at a time, and
   * report how far it got instead of throwing (Python `send_progress_tail`):
   * the reply already began in the placeholder, so a plain failure would make
   * the caller resend everything. Setup failures are the caller's problem.
   */
  private async sendProgressTail(
    chatId: string,
    other: Record<string, unknown>,
    extraChunks: readonly string[],
  ): Promise<ProgressTailDelivery> {
    const delivery: ProgressTailDelivery = {
      chunksSent: 0,
      chunksTotal: extraChunks.length,
      attachmentsSent: 0,
      attachmentsTotal: 0,
    }
    try {
      for (const chunk of extraChunks) {
        await this.sendText(this.bot!, chatId, chunk, other)
        delivery.chunksSent += 1
      }
    } catch (err) {
      delivery.error = describeSendError(err)
    }
    return delivery
  }

  /** Remove a placeholder whose reply goes out another way (Python `_discard_placeholder`). */
  private async discardPlaceholder(handle: OpaqueProgressHandle): Promise<void> {
    try {
      await this.closeProgress(handle, '')
    } catch (err) {
      log.warn(`placeholder cleanup failed participant=${handle.participant_id}:`, err)
    }
  }

  /** Rewords the placeholder in place; it stays open for the reply. */
  async updateProgress(handle: OpaqueProgressHandle, text: string): Promise<void> {
    if (!this.bot?.api.editMessageText) {
      throw new Error('telegram placeholder cannot be edited')
    }
    const ids = this.handleIds(handle)
    if (!ids) {
      throw new Error('telegram placeholder has no message to edit')
    }
    await this.bot.api.editMessageText(
      ids.chatId,
      ids.messageId,
      splitTelegramText(text)[0] ?? text,
    )
  }

  async closeProgress(handle: OpaqueProgressHandle, text: string): Promise<void> {
    const ids = this.handleIds(handle)
    if (!this.bot || !ids) {
      return
    }
    if (text && this.bot.api.editMessageText) {
      try {
        await this.bot.api.editMessageText(ids.chatId, ids.messageId, text)
        return
      } catch {
        // fall through to delete
      }
    }
    if (this.bot.api.deleteMessage) {
      await this.bot.api.deleteMessage(ids.chatId, ids.messageId).catch(() => {})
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

  status(): { name: string; running: boolean; details?: Record<string, unknown> } {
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
