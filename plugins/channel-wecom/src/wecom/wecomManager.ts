import { createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getLogger } from '@coworker/logging'
import { tr } from '@coworker/i18n'
import { trWeCom } from '../i18n.js'
import {
  AttachmentValidationError,
  ChannelAccessDeniedError,
  ChannelDeliveryError,
  attachmentDisplayName,
  channelStateDir,
  describeSendError,
  deliveryCutPoint,
  hasInboundContent,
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
  downloadFailureNotice,
  frameContent,
  quotedPayload,
  withAttachmentNotices,
} from './wecomAdapter.js'

const log = getLogger('channels.wecomManager')

export const DEFAULT_WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'

export const WECOM_WS_CMD = {
  SUBSCRIBE: 'aibot_subscribe',
  HEARTBEAT: 'ping',
  RESPONSE: 'aibot_respond_msg',
  RESPONSE_WELCOME: 'aibot_respond_welcome_msg',
  RESPONSE_UPDATE: 'aibot_respond_update_msg',
  SEND_MSG: 'aibot_send_msg',
  CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
  UPLOAD_MEDIA_INIT: 'aibot_upload_media_init',
  UPLOAD_MEDIA_CHUNK: 'aibot_upload_media_chunk',
  UPLOAD_MEDIA_FINISH: 'aibot_upload_media_finish',
} as const

export type WeComMediaType = 'image' | 'voice' | 'video' | 'file'

const WECOM_MEDIA_LIMITS: Record<WeComMediaType, number> = {
  image: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
}
const WECOM_UPLOAD_CHUNK_SIZE = 512 * 1024
const WECOM_UPLOAD_MAX_CHUNKS = 100
const WECOM_MEDIA_CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** WeCom refuses files smaller than this. */
const WECOM_MIN_MEDIA_BYTES = 5

/**
 * Message types that carry something the Agent can read (Python registers one
 * handler per type). Any other `msgtype` — the `event` of an event callback, a
 * type this channel cannot read — has neither text nor attachments, so
 * publishing it would hand the model an empty message.
 */
const INBOUND_MESSAGE_TYPES = new Set(['text', 'voice', 'image', 'file', 'video', 'mixed'])

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'])
const VOICE_EXTS = new Set(['.amr'])
const VIDEO_EXTS = new Set(['.mp4'])

export function inferWeComMediaType(
  filePath: string,
  explicitType?: unknown,
  mimeType?: unknown,
): WeComMediaType {
  const mime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : ''
  if (explicitType === 'voice' || explicitType === 'video') {
    return explicitType
  }
  if (mime.startsWith('video/')) {
    return 'video'
  }
  if (explicitType === 'image') {
    return 'image'
  }
  if (explicitType === 'file') {
    return 'file'
  }
  if (mime.startsWith('image/')) {
    return 'image'
  }
  if (mime.startsWith('audio/amr')) {
    return 'voice'
  }
  const ext = path.extname(filePath).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VOICE_EXTS.has(ext)) return 'voice'
  if (VIDEO_EXTS.has(ext)) return 'video'
  return 'file'
}

const FRAME_TTL_MS = 10 * 60 * 1000
/** Longest wait between two reconnect attempts. */
const WECOM_RECONNECT_MAX_DELAY_MS = 30_000
const MARKDOWN_MAX_BYTES = 20480
const INLINE_BASE64_LIMIT = 10 * 1024 * 1024
const LEGACY_CONTACTS_FILE = 'wecom_contacts.json'

export interface WeComBotEntry {
  enabled?: boolean
  bot_id?: string
  secret?: string
  ws_url?: string
  upload_timeout_seconds?: number
}

export interface WeComWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(
    type: 'close',
    listener: (event: { code?: number; reason?: string }) => void,
  ): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
}

export interface WeComWsFrame {
  cmd?: string
  headers?: { req_id?: string }
  body?: Record<string, unknown>
  errcode?: number
  errmsg?: string
}

export function generateWeComReqId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`
}

/**
 * Split UTF-8 Markdown into <= 20,480-byte chunks along paragraph boundaries,
 * aligned with Python's `src/coworker/channels/wecom/sender.py:split_markdown`.
 */
export function splitWeComMarkdown(text: string, maxBytes = MARKDOWN_MAX_BYTES): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text]
  const chunks: string[] = []
  let buf = ''
  for (const para of text.split('\n\n')) {
    const candidate = buf ? `${buf}\n\n${para}` : para
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      buf = candidate
      continue
    }
    if (buf) chunks.push(buf)
    if (Buffer.byteLength(para, 'utf8') > maxBytes) {
      let piece = ''
      for (const ch of para) {
        if (Buffer.byteLength(piece + ch, 'utf8') > maxBytes) {
          if (piece) chunks.push(piece)
          piece = ch
        } else {
          piece += ch
        }
      }
      buf = piece
    } else {
      buf = para
    }
  }
  if (buf) chunks.push(buf)
  return chunks
}

/**
 * Decrypt a WeCom media buffer using AES-256-CBC with 32-byte-block PKCS#7 unpadding,
 * aligned with `wecom_aibot_sdk/crypto.py:decrypt_file`.
 */
export function decryptWeComFile(encryptedData: Buffer, aesKey: string): Buffer {
  if (!encryptedData || encryptedData.length === 0) {
    throw new Error('decryptWeComFile: encryptedData is empty')
  }
  const cleanKey = aesKey.trim()
  if (!cleanKey) {
    throw new Error('decryptWeComFile: aesKey must be non-empty')
  }
  const padNeeded = (4 - (cleanKey.length % 4)) % 4
  const key = Buffer.from(cleanKey + '='.repeat(padNeeded), 'base64')
  const iv = key.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()])
  if (decrypted.length === 0) {
    throw new Error('decryptWeComFile: empty decrypted output')
  }
  const padLen = decrypted[decrypted.length - 1]!
  if (padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`decryptWeComFile: invalid PKCS#7 padding ${padLen}`)
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i += 1) {
    if (decrypted[i] !== padLen) {
      throw new Error('decryptWeComFile: PKCS#7 padding mismatch')
    }
  }
  return decrypted.subarray(0, decrypted.length - padLen)
}

export function parseWeComParticipant(participantId: string): {
  instanceId: string
  chatType: 'single' | 'group'
  chatId: string
} {
  const parts = participantId.split(':')
  if (parts[0] !== 'wecom') {
    throw new Error(`Not a wecom participant_id: ${participantId}`)
  }
  if (parts.length === 3 && (parts[1] === 'single' || parts[1] === 'group') && parts[2]) {
    return { instanceId: 'default', chatType: parts[1], chatId: parts[2] }
  }
  if (
    parts.length >= 4 &&
    parts[1] &&
    (parts[2] === 'single' || parts[2] === 'group') &&
    parts.slice(3).join(':')
  ) {
    return {
      instanceId: parts[1],
      chatType: parts[2],
      chatId: parts.slice(3).join(':'),
    }
  }
  throw new Error(`Invalid wecom participant_id: ${participantId}`)
}

export interface WeComWsConnectionOptions {
  instanceId: string
  botId: string
  secret: string
  wsUrl?: string
  heartbeatIntervalMs?: number
  reconnectBaseDelayMs?: number
  ackTimeoutMs?: number
  createWebSocket?: (url: string) => WeComWebSocketLike
  onAuthenticated?: () => void
  onDisconnected?: (reason: string) => void
  onMessageFrame?: (frame: WeComWsFrame) => Promise<void> | void
  onError?: (err: Error) => void
}

interface PendingAck {
  resolve: (frame: WeComWsFrame) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Native WebSocket long-connection client for WeCom AI Bot (`wss://openws.work.weixin.qq.com`).
 * Implements `aibot_subscribe` auth, `ping` heartbeat, exponential backoff reconnect,
 * `disconnected_event` kick detection, `aibot_respond_msg` stream replies, and
 * `aibot_send_msg` proactive markdown pushes.
 */
export class WeComWsConnection {
  readonly instanceId: string
  readonly botId: string
  readonly secret: string
  readonly wsUrl: string

  private readonly heartbeatIntervalMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly ackTimeoutMs: number
  private readonly createWebSocket: (url: string) => WeComWebSocketLike
  private readonly options: WeComWsConnectionOptions

  private ws: WeComWebSocketLike | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private readonly pendingAcks = new Map<string, PendingAck>()
  private missedPongs = 0
  private reconnectAttempts = 0
  private authFailureAttempts = 0
  private lastCloseWasAuthFailure = false
  private manualClose = false
  private authenticated = false
  private kicked = false

  constructor(options: WeComWsConnectionOptions) {
    this.options = options
    this.instanceId = options.instanceId
    this.botId = options.botId
    this.secret = options.secret
    this.wsUrl = options.wsUrl?.trim() || DEFAULT_WECOM_WS_URL
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000
    this.ackTimeoutMs = options.ackTimeoutMs ?? 5000
    this.createWebSocket =
      options.createWebSocket ??
      ((url: string) => {
        const WsCtor = (
          globalThis as unknown as {
            WebSocket?: new (u: string) => WeComWebSocketLike
          }
        ).WebSocket
        if (!WsCtor) {
          throw new Error('Global WebSocket is not available in this Node.js runtime')
        }
        return new WsCtor(url)
      })
  }

  get isAuthenticated(): boolean {
    return this.authenticated && this.ws !== null && this.ws.readyState === 1
  }

  get isKicked(): boolean {
    return this.kicked
  }

  connect(): void {
    this.manualClose = false
    this.kicked = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.cleanupSocketOnly()

    let socket: WeComWebSocketLike
    try {
      socket = this.createWebSocket(this.wsUrl)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.options.onError?.(error)
      this.scheduleReconnect()
      return
    }
    this.ws = socket

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return
      this.missedPongs = 0
      this.sendRaw({
        cmd: WECOM_WS_CMD.SUBSCRIBE,
        headers: { req_id: generateWeComReqId(WECOM_WS_CMD.SUBSCRIBE) },
        body: {
          bot_id: this.botId,
          secret: this.secret,
        },
      })
    })

    socket.addEventListener('message', (evt) => {
      if (this.ws !== socket) return
      const text =
        typeof evt.data === 'string'
          ? evt.data
          : evt.data instanceof ArrayBuffer
            ? Buffer.from(evt.data).toString('utf8')
            : Buffer.isBuffer(evt.data)
              ? evt.data.toString('utf8')
              : String(evt.data ?? '')
      let frame: WeComWsFrame
      try {
        frame = JSON.parse(text) as WeComWsFrame
      } catch {
        return
      }
      // An inbound frame is delivered on the socket's own event turn: a rejected
      // promise here would be unhandled, so route failures to `onError` instead.
      this.handleFrame(socket, frame).catch((err: unknown) => {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)))
      })
    })

    socket.addEventListener('error', (evt) => {
      if (this.ws !== socket) return
      const err =
        evt instanceof Error
          ? evt
          : new Error(`WeCom WebSocket error (instance=${this.instanceId})`)
      this.options.onError?.(err)
    })

    socket.addEventListener('close', (evt) => {
      if (this.ws !== socket) return
      this.ws = null
      this.authenticated = false
      this.stopHeartbeat()
      const reason = evt.reason || `code=${evt.code ?? 'unknown'}`
      this.rejectAllPending(new Error(`WeCom WebSocket closed (${reason})`))
      this.options.onDisconnected?.(reason)
      if (!this.manualClose && !this.kicked) {
        this.scheduleReconnect()
      }
    })
  }

  disconnect(): void {
    this.manualClose = true
    this.authenticated = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.stopHeartbeat()
    this.rejectAllPending(new Error('WeCom connection manually closed'))
    this.cleanupSocketOnly()
  }

  private cleanupSocketOnly(): void {
    if (this.ws) {
      try {
        this.ws.close(1000, 'Manual disconnect')
      } catch (err) {
        log.debug('disconnect error:', err)
      }
      this.ws = null
    }
  }

  private sendRaw(frame: WeComWsFrame): void {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error('WeCom WebSocket is not connected')
    }
    this.ws.send(JSON.stringify(frame))
  }

  private async sendWithAck(
    reqId: string,
    cmd: string,
    body: Record<string, unknown>,
    timeoutMs = this.ackTimeoutMs,
  ): Promise<WeComWsFrame> {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error('WeCom WebSocket is not connected')
    }
    return new Promise<WeComWsFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId)
        reject(new Error(`WeCom reply ack timeout (${timeoutMs}ms) for ${reqId}`))
      }, timeoutMs)
      timer.unref?.()
      this.pendingAcks.set(reqId, { resolve, reject, timer })
      try {
        this.sendRaw({ cmd, headers: { req_id: reqId }, body })
      } catch (err) {
        clearTimeout(timer)
        this.pendingAcks.delete(reqId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  async uploadMedia(
    fileData: Buffer,
    mediaType: WeComMediaType,
    filename: string,
    timeoutMs = Math.max(this.ackTimeoutMs, 60_000),
  ): Promise<{ type: WeComMediaType; media_id: string; created_at: string }> {
    const totalSize = fileData.byteLength
    if (totalSize === 0) {
      throw new Error(`Attachment "${filename}" is empty`)
    }
    const maxBytes = WECOM_MEDIA_LIMITS[mediaType]
    if (totalSize > maxBytes) {
      throw new Error(
        `Attachment "${filename}" (${totalSize} bytes) exceeds WeCom ${mediaType} limit (${maxBytes} bytes)`,
      )
    }
    const totalChunks = Math.ceil(totalSize / WECOM_UPLOAD_CHUNK_SIZE)
    if (totalChunks > WECOM_UPLOAD_MAX_CHUNKS) {
      throw new Error(
        `File too large: ${totalChunks} chunks exceeds maximum of ${WECOM_UPLOAD_MAX_CHUNKS}`,
      )
    }
    const md5 = createHash('md5').update(fileData).digest('hex')

    const initReqId = generateWeComReqId(WECOM_WS_CMD.UPLOAD_MEDIA_INIT)
    const initResp = await this.sendWithAck(
      initReqId,
      WECOM_WS_CMD.UPLOAD_MEDIA_INIT,
      {
        type: mediaType,
        filename,
        total_size: totalSize,
        total_chunks: totalChunks,
        md5,
      },
      timeoutMs,
    )
    const uploadId = String((initResp.body ?? {})['upload_id'] ?? '').trim()
    if (!uploadId) {
      throw new Error('WeCom upload init failed: no upload_id returned')
    }

    const maxRetries = 2
    const maxConcurrency = totalChunks <= 4 ? totalChunks : totalChunks <= 10 ? 3 : 2
    const uploadChunk = async (chunkIndex: number): Promise<void> => {
      const start = chunkIndex * WECOM_UPLOAD_CHUNK_SIZE
      const end = Math.min(start + WECOM_UPLOAD_CHUNK_SIZE, totalSize)
      const base64Data = fileData.subarray(start, end).toString('base64')
      let lastError: unknown
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          const chunkReqId = generateWeComReqId(WECOM_WS_CMD.UPLOAD_MEDIA_CHUNK)
          await this.sendWithAck(
            chunkReqId,
            WECOM_WS_CMD.UPLOAD_MEDIA_CHUNK,
            {
              upload_id: uploadId,
              chunk_index: chunkIndex,
              base64_data: base64Data,
            },
            timeoutMs,
          )
          return
        } catch (err) {
          lastError = err
          if (attempt < maxRetries) {
            await new Promise<void>((r) => setTimeout(r, 200 * (attempt + 1)))
          }
        }
      }
      throw new Error(
        `WeCom chunk ${chunkIndex} upload failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      )
    }

    if (totalChunks <= 1) {
      await uploadChunk(0)
    } else {
      let nextIdx = 0
      const workers = Array.from({ length: Math.min(maxConcurrency, totalChunks) }, async () => {
        while (nextIdx < totalChunks) {
          const idx = nextIdx
          nextIdx += 1
          await uploadChunk(idx)
        }
      })
      await Promise.all(workers)
    }

    const finishReqId = generateWeComReqId(WECOM_WS_CMD.UPLOAD_MEDIA_FINISH)
    const finishResp = await this.sendWithAck(
      finishReqId,
      WECOM_WS_CMD.UPLOAD_MEDIA_FINISH,
      { upload_id: uploadId },
      timeoutMs,
    )
    const finishBody = finishResp.body ?? {}
    const mediaId = String(finishBody['media_id'] ?? '').trim()
    if (!mediaId) {
      throw new Error('WeCom upload finish failed: no media_id returned')
    }
    return {
      type: (finishBody['type'] as WeComMediaType | undefined) ?? mediaType,
      media_id: mediaId,
      created_at: String(finishBody['created_at'] ?? ''),
    }
  }

  async replyMedia(
    inboundFrame: WeComWsFrame,
    mediaType: WeComMediaType,
    mediaId: string,
    options?: { videoTitle?: string; videoDescription?: string },
  ): Promise<WeComWsFrame> {
    const reqId = String(inboundFrame.headers?.req_id ?? '').trim()
    if (!reqId) {
      throw new Error('WeCom inbound frame missing headers.req_id')
    }
    const mediaContent: Record<string, unknown> = { media_id: mediaId }
    if (mediaType === 'video') {
      if (options?.videoTitle) mediaContent['title'] = options.videoTitle
      if (options?.videoDescription) mediaContent['description'] = options.videoDescription
    }
    return this.sendWithAck(reqId, WECOM_WS_CMD.RESPONSE, {
      msgtype: mediaType,
      [mediaType]: mediaContent,
    })
  }

  async sendMediaMessage(
    chatId: string,
    mediaType: WeComMediaType,
    mediaId: string,
    options?: { videoTitle?: string; videoDescription?: string },
  ): Promise<WeComWsFrame> {
    const reqId = generateWeComReqId(WECOM_WS_CMD.SEND_MSG)
    const mediaContent: Record<string, unknown> = { media_id: mediaId }
    if (mediaType === 'video') {
      if (options?.videoTitle) mediaContent['title'] = options.videoTitle
      if (options?.videoDescription) mediaContent['description'] = options.videoDescription
    }
    return this.sendWithAck(reqId, WECOM_WS_CMD.SEND_MSG, {
      chatid: chatId,
      msgtype: mediaType,
      [mediaType]: mediaContent,
    })
  }

  async replyStream(
    inboundFrame: WeComWsFrame,
    content: string,
    finish = true,
  ): Promise<WeComWsFrame> {
    return this.replyStreamWithId(inboundFrame, generateWeComReqId('stream'), content, finish)
  }

  async replyStreamWithId(
    inboundFrame: WeComWsFrame,
    streamId: string,
    content: string,
    finish = true,
  ): Promise<WeComWsFrame> {
    const reqId = String(inboundFrame.headers?.req_id ?? '').trim()
    if (!reqId) {
      throw new Error('WeCom inbound frame missing headers.req_id')
    }
    return this.sendWithAck(reqId, WECOM_WS_CMD.RESPONSE, {
      msgtype: 'stream',
      stream: {
        id: streamId,
        finish,
        content,
      },
    })
  }

  async sendMarkdown(chatId: string, content: string): Promise<WeComWsFrame> {
    const reqId = generateWeComReqId(WECOM_WS_CMD.SEND_MSG)
    return this.sendWithAck(reqId, WECOM_WS_CMD.SEND_MSG, {
      chatid: chatId,
      msgtype: 'markdown',
      markdown: { content },
    })
  }

  private async handleFrame(socket: WeComWebSocketLike, frame: WeComWsFrame): Promise<void> {
    const cmd = frame.cmd ?? ''
    const reqId = String(frame.headers?.req_id ?? '')

    if (cmd === WECOM_WS_CMD.CALLBACK) {
      await this.options.onMessageFrame?.(frame)
      return
    }

    if (cmd === WECOM_WS_CMD.EVENT_CALLBACK) {
      const body = frame.body ?? {}
      const event =
        body['event'] && typeof body['event'] === 'object' && !Array.isArray(body['event'])
          ? (body['event'] as Record<string, unknown>)
          : {}
      if (event['eventtype'] === 'disconnected_event') {
        log.warn(`bot ${this.instanceId} kicked by a newer connection; will not auto-reconnect`)
        this.kicked = true
        this.manualClose = true
        this.authenticated = false
        this.stopHeartbeat()
        this.rejectAllPending(new Error('Server disconnected due to newer WeCom connection'))
        try {
          socket.close(1000, 'Kicked by newer connection')
        } catch {
          // ignore
        }
        return
      }
      // Every other event (a user entering the chat, a template-card click, a
      // rating of a reply) is a notification, not a message: WeCom sends it on
      // the same socket, but it carries no text and no attachments. Passing it
      // on would deliver an empty message to the Agent, so it is only noted.
      log.debug(
        `ignoring WeCom event instance=${this.instanceId}: ${String(event['eventtype'] ?? '') || 'unknown'}`,
      )
      return
    }

    if (reqId.startsWith(WECOM_WS_CMD.SUBSCRIBE)) {
      const errcode = frame.errcode ?? -1
      if (errcode !== 0) {
        this.lastCloseWasAuthFailure = true
        this.options.onError?.(
          new Error(`WeCom auth failed (code=${errcode}): ${frame.errmsg ?? ''}`),
        )
        try {
          socket.close()
        } catch {
          // ignore
        }
        return
      }
      this.reconnectAttempts = 0
      this.authFailureAttempts = 0
      this.authenticated = true
      this.startHeartbeat()
      this.options.onAuthenticated?.()
      return
    }

    if (reqId.startsWith(WECOM_WS_CMD.HEARTBEAT)) {
      if ((frame.errcode ?? -1) === 0) {
        this.missedPongs = 0
      }
      return
    }

    const pending = this.pendingAcks.get(reqId)
    if (pending) {
      this.pendingAcks.delete(reqId)
      clearTimeout(pending.timer)
      const errcode = frame.errcode ?? -1
      if (errcode !== 0) {
        pending.reject(new Error(`WeCom ack error (code=${errcode}): ${frame.errmsg ?? 'unknown'}`))
      } else {
        pending.resolve(frame)
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return
      if (this.missedPongs >= 2) {
        this.stopHeartbeat()
        try {
          this.ws.close()
        } catch {
          // ignore
        }
        return
      }
      this.missedPongs += 1
      try {
        this.sendRaw({
          cmd: WECOM_WS_CMD.HEARTBEAT,
          headers: { req_id: generateWeComReqId(WECOM_WS_CMD.HEARTBEAT) },
        })
      } catch {
        // ignore send errors; close handler triggers reconnect
      }
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * The runtime is long-lived, so a lost connection is retried for as long as
   * the instance exists rather than abandoned after a fixed number of tries.
   * The wait doubles from the base delay up to `WECOM_RECONNECT_MAX_DELAY_MS`
   * and starts over once a subscribe succeeds. Only `disconnect()` and being
   * kicked by a newer connection end it.
   */
  private scheduleReconnect(): void {
    if (this.manualClose || this.kicked) return
    if (this.reconnectTimer) return

    let delayMs: number
    if (this.lastCloseWasAuthFailure) {
      this.lastCloseWasAuthFailure = false
      this.authFailureAttempts += 1
      delayMs = Math.min(
        this.reconnectBaseDelayMs * 2 ** (this.authFailureAttempts - 1),
        WECOM_RECONNECT_MAX_DELAY_MS,
      )
    } else {
      this.reconnectAttempts += 1
      delayMs = Math.min(
        this.reconnectBaseDelayMs * 2 ** (this.reconnectAttempts - 1),
        WECOM_RECONNECT_MAX_DELAY_MS,
      )
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.manualClose && !this.kicked) {
        this.connect()
      }
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private rejectAllPending(err: Error): void {
    for (const [reqId, pending] of this.pendingAcks.entries()) {
      clearTimeout(pending.timer)
      pending.reject(err)
      this.pendingAcks.delete(reqId)
    }
  }
}

interface WeComContactEntry {
  chatType: 'single' | 'group'
}

interface CachedFrame {
  frame: WeComWsFrame
  chatId: string
  cachedAt: number
}

/** What one inbound frame yielded: saved attachments and a notice per failure. */
interface FrameAttachmentCollection {
  attachments: IncomingAttachment[]
  failureNotices: string[]
}

/** An outbound attachment validated and queued for a background upload. */
interface PendingWeComUpload {
  participantId: string
  attachment: Record<string, unknown>
  chatId: string
  /** Inbound frame reserved for a passive reply; only the first upload may use it. */
  frame: WeComWsFrame | null
  filename: string
}

/** Attachments of one send: the files queued and the ones refused up front. */
interface ScheduledWeComUploads {
  started: string[]
  rejected: Array<[string, string]>
}

interface CachedMediaUpload {
  mediaId: string
  mediaType: WeComMediaType
  size: number
  mtimeMs: number
  cachedAt: number
}

interface ManagedWeComInstance {
  instanceId: string
  botId: string
  secret: string
  wsUrl: string
  uploadTimeoutSeconds: number
  conn: WeComWsConnection
  contactsPath: string
  contacts: Map<string, WeComContactEntry>
  frameCache: Map<string, CachedFrame>
  mediaCache: Map<string, CachedMediaUpload>
  uploads: ReturnType<ChannelRuntimeContext['uploads']['createTracker']>
}

export interface WeComChannelManagerOptions {
  bots?: Record<string, WeComBotEntry>
  heartbeatIntervalMs?: number
  reconnectBaseDelayMs?: number
  ackTimeoutMs?: number
  createWebSocket?: (url: string, instanceId: string) => WeComWebSocketLike
  fetchImpl?: typeof fetch
}

/**
 * Multi-bot WeCom AI Bot manager matching Python's `WeComRunner` + `WeComChannel`:
 * maintains independent persistent WebSocket connections per `bots.<instance_id>`,
 * routes `wecom:{instance}:single|group:{chatId}`, persists contact chat types,
 * caches inbound frames for passive stream replies (`aibot_respond_msg`), falls back
 * to proactive `aibot_send_msg` markdown, and supports live `reconfigure()`.
 */
export class WeComChannelManager {
  readonly name = 'wecom'

  private configuredBots: Record<string, WeComBotEntry> = {}
  private readonly instances = new Map<string, ManagedWeComInstance>()
  private inboundHandler: InboundHandler | null = null
  private context: ChannelRuntimeContext | null = null
  private started = false
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: WeComChannelManagerOptions) {
    this.configuredBots = normalizeBotMap(options.bots ?? {})
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    // Said once when the runtime is created (Python `create_wecom_module`).
    const ready = Object.values(this.configuredBots).filter((entry) =>
      isBotConfigured(entry),
    ).length
    if (ready > 0) log.info(trWeCom('channel.wecom.prepared', { count: ready }))
  }

  capabilitiesFor(participantId?: string): ChannelCapabilities {
    let isSingle = true
    if (participantId) {
      try {
        isSingle = parseWeComParticipant(participantId).chatType === 'single'
      } catch {
        isSingle = true
      }
    }
    return {
      conversation_id: true,
      attachments: true,
      extra: false,
      progress: isSingle,
    }
  }

  private stopPromise: Promise<void> | null = null

  private publishHealth(lastError?: string): void {
    if (!this.context) return
    const accounts = Object.keys(this.configuredBots).length
    const active = this.instances.size
    const authenticated = [...this.instances.values()].filter((i) => i.conn.isAuthenticated).length
    let state: 'healthy' | 'degraded' | 'error' | 'stopped'
    if (!this.started || active === 0) {
      state = 'stopped'
    } else if (authenticated === active) {
      state = 'healthy'
    } else if (authenticated > 0) {
      state = 'degraded'
    } else {
      state = lastError ? 'error' : 'degraded'
    }
    this.context.reportHealth({
      state,
      ...(lastError && state !== 'healthy' ? { error: lastError } : {}),
      metrics: { accounts, active, authenticated },
    })
  }

  async start(context: ChannelRuntimeContext): Promise<void> {
    this.stopPromise = null
    this.context = context
    this.inboundHandler = (msg) => context.publishInbound(msg)
    this.started = true
    context.signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    for (const [instanceId, entry] of Object.entries(this.configuredBots)) {
      this.startInstance(instanceId, entry)
    }
    this.publishHealth()
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const run = (async () => {
      const ctx = this.context
      this.started = false
      this.inboundHandler = null
      this.context = null
      const ids = [...this.instances.keys()]
      await Promise.all(ids.map((instanceId) => this.stopInstance(instanceId)))
      ctx?.reportHealth({
        state: 'stopped',
        metrics: {
          accounts: Object.keys(this.configuredBots).length,
          active: 0,
          authenticated: 0,
        },
      })
    })()
    const tracked = run.finally(() => {
      if (this.stopPromise === tracked) {
        this.stopPromise = null
      }
    })
    this.stopPromise = tracked
    return tracked
  }

  /** Wait until every background attachment upload of every Bot instance finished. */
  async drainUploads(): Promise<void> {
    await Promise.all([...this.instances.values()].map((inst) => inst.uploads.drain()))
  }

  async reconfigure(bots: Record<string, WeComBotEntry>): Promise<void> {
    this.configuredBots = normalizeBotMap(bots)
    if (!this.started || !this.inboundHandler) return

    const desiredIds = new Set(
      Object.entries(this.configuredBots)
        .filter(([, cfg]) => isBotConfigured(cfg))
        .map(([id]) => id),
    )

    for (const activeId of [...this.instances.keys()]) {
      if (!desiredIds.has(activeId)) {
        await this.stopInstance(activeId)
      }
    }

    for (const instanceId of desiredIds) {
      if (!this.started || !this.inboundHandler) return
      const cfg = this.configuredBots[instanceId]!
      const running = this.instances.get(instanceId)
      const botId = String(cfg.bot_id ?? '').trim()
      const secret = String(cfg.secret ?? '').trim()
      const wsUrl = String(cfg.ws_url ?? '').trim() || DEFAULT_WECOM_WS_URL
      const uploadTimeoutSeconds =
        typeof cfg.upload_timeout_seconds === 'number' ? cfg.upload_timeout_seconds : 60
      if (
        running &&
        running.botId === botId &&
        running.secret === secret &&
        running.wsUrl === wsUrl &&
        running.uploadTimeoutSeconds === uploadTimeoutSeconds &&
        !running.conn.isKicked
      ) {
        continue
      }
      if (running) {
        await this.stopInstance(instanceId)
      }
      if (!this.started || !this.inboundHandler) return
      this.startInstance(instanceId, cfg)
    }
    this.publishHealth()
  }

  /** The channel state directory (Python `memory.db_path`), from the host context. */
  private stateDir(): string {
    const storage = this.context?.storage
    return channelStateDir(storage?.pluginDataDir ?? '', storage?.legacyStateDir || undefined)
  }

  private contactsFileFor(instanceId: string): string {
    return path.join(this.stateDir(), `wecom_contacts_${instanceId}.json`)
  }

  private loadContacts(instanceId: string): Map<string, WeComContactEntry> {
    const filePath = this.contactsFileFor(instanceId)
    const legacyPath = path.join(this.stateDir(), LEGACY_CONTACTS_FILE)
    const target = existsSync(filePath)
      ? filePath
      : instanceId === 'default' && existsSync(legacyPath)
        ? legacyPath
        : null
    const map = new Map<string, WeComContactEntry>()
    if (!target) return map
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [chatId, rawType] of Object.entries(parsed as Record<string, unknown>)) {
          const chatType =
            rawType === 'group' || rawType === 2
              ? 'group'
              : rawType === 'single' || rawType === 1
                ? 'single'
                : null
          if (chatType) {
            map.set(chatId, { chatType })
          }
        }
      }
    } catch (err) {
      log.warn('contacts load failed:', err)
    }
    return map
  }

  private saveContacts(inst: ManagedWeComInstance): void {
    try {
      mkdirSync(path.dirname(inst.contactsPath), { recursive: true })
      const plain: Record<string, 'single' | 'group'> = {}
      for (const [chatId, entry] of inst.contacts.entries()) {
        plain[chatId] = entry.chatType
      }
      writeFileSync(inst.contactsPath, JSON.stringify(plain, null, 2), 'utf8')
    } catch (err) {
      log.warn('contacts save failed:', err)
    }
  }

  private startInstance(instanceId: string, entry: WeComBotEntry): void {
    if (!isBotConfigured(entry)) return
    const botId = String(entry.bot_id ?? '').trim()
    const secret = String(entry.secret ?? '').trim()
    const wsUrl = String(entry.ws_url ?? '').trim() || DEFAULT_WECOM_WS_URL
    const uploadTimeoutSeconds =
      typeof entry.upload_timeout_seconds === 'number' ? entry.upload_timeout_seconds : 60
    const contactsPath = this.contactsFileFor(instanceId)
    const contacts = this.loadContacts(instanceId)
    const frameCache = new Map<string, CachedFrame>()
    const mediaCache = new Map<string, CachedMediaUpload>()
    const uploads = this.context!.uploads.createTracker()

    // Assigned after the connection object whose handlers close over it.
    // eslint-disable-next-line prefer-const
    let inst: ManagedWeComInstance
    const conn = new WeComWsConnection({
      instanceId,
      botId,
      secret,
      wsUrl,
      heartbeatIntervalMs: this.options.heartbeatIntervalMs,
      reconnectBaseDelayMs: this.options.reconnectBaseDelayMs,
      ackTimeoutMs: this.options.ackTimeoutMs,
      createWebSocket: this.options.createWebSocket
        ? (url) => this.options.createWebSocket!(url, instanceId)
        : undefined,
      onAuthenticated: () => {
        log.info(`authenticated instance=${instanceId} bot=${botId}`)
        this.publishHealth()
      },
      onDisconnected: (reason) => {
        log.warn(`disconnected instance=${instanceId}: ${reason}`)
        this.publishHealth()
      },
      onError: (err) => {
        log.error(`error instance=${instanceId}:`, err)
        this.publishHealth(err.message)
      },
      onMessageFrame: async (frame) => {
        await this.handleInboundFrame(inst, frame)
      },
    })

    inst = {
      instanceId,
      botId,
      secret,
      wsUrl,
      uploadTimeoutSeconds,
      conn,
      contactsPath,
      contacts,
      frameCache,
      mediaCache,
      uploads,
    }
    this.instances.set(instanceId, inst)
    conn.connect()
  }

  private async stopInstance(instanceId: string): Promise<void> {
    const inst = this.instances.get(instanceId)
    if (!inst) return
    this.instances.delete(instanceId)
    inst.conn.disconnect()
    await inst.uploads.cancel().catch(() => {})
  }

  private async handleInboundFrame(inst: ManagedWeComInstance, frame: WeComWsFrame): Promise<void> {
    const inboundHandler = this.inboundHandler
    if (!inboundHandler) {
      log.warn('Dropping inbound event: no channel handler is configured')
      return
    }
    const body =
      frame.body && typeof frame.body === 'object' && !Array.isArray(frame.body)
        ? (frame.body as Record<string, unknown>)
        : null
    if (!body) return
    const msgtype = String(body['msgtype'] ?? '')
    if (!msgtype) return
    if (!INBOUND_MESSAGE_TYPES.has(msgtype)) {
      // Nothing in this frame is a message the Agent could read; publishing it
      // would only leave it looking at an empty message.
      log.debug(`ignoring WeCom callback instance=${inst.instanceId}: msgtype=${msgtype}`)
      return
    }

    const chattype = body['chattype'] === 'group' ? 'group' : 'single'
    const fromRec =
      body['from'] && typeof body['from'] === 'object' && !Array.isArray(body['from'])
        ? (body['from'] as Record<string, unknown>)
        : {}
    const fromUserId = String(fromRec['userid'] ?? '').trim()
    const chatId = chattype === 'group' ? String(body['chatid'] ?? fromUserId).trim() : fromUserId
    if (!chatId) return

    const participantId = `wecom:${inst.instanceId}:${chattype}:${chatId}`
    const conversationId =
      chattype === 'group'
        ? String(frame.headers?.req_id ?? body['msgid'] ?? '').trim() || null
        : null

    // The inbound policy runs before any protocol state (contact, reply frame)
    // is recorded, so a denied sender never becomes a known participant.
    if (!this.context!.access.allows('inbound', participantId, this.name)) {
      await this.rejectInbound(inst, frame, participantId)
      return
    }

    const existing = inst.contacts.get(chatId)
    if (existing) {
      existing.chatType = chattype
    } else {
      inst.contacts.set(chatId, { chatType: chattype })
      this.saveContacts(inst)
    }
    this.context!.activity.recordReceived(participantId)

    // Cache inbound frame for passive stream reply
    this.sweepFrames(inst.frameCache)
    inst.frameCache.set(frameCacheKey(chatId, conversationId), {
      frame,
      chatId,
      cachedAt: Date.now(),
    })

    // Text first (sender, quoted message, body), then one line for every
    // attachment that could not be downloaded.
    const collected = await this.collectFrameAttachments(
      body,
      Math.max(1, inst.uploadTimeoutSeconds) * 1000,
    )
    const content = withAttachmentNotices(frameContent(body), collected.failureNotices)
    // A frame that says nothing and brings no attachment is not a message:
    // delivering it would make the model answer an empty turn.
    if (!hasInboundContent(content, collected.attachments)) {
      log.debug(
        `Dropped empty WeCom message instance=${inst.instanceId}: msgtype=${msgtype} msgid=${String(body['msgid'] ?? '')}`,
      )
      return
    }

    try {
      await inboundHandler({
        channel: this.name,
        participant_id: participantId,
        conversation_id: conversationId,
        content,
        attachments: collected.attachments.length > 0 ? collected.attachments : undefined,
        metadata: { instance_id: inst.instanceId, chat_type: chattype, from_userid: fromUserId },
      })
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) {
        await this.rejectInbound(inst, frame, participantId, { recordInbound: false })
        return
      }
      // A failed delivery is logged and dropped; it must not take the process down.
      // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
      log.error(
        trWeCom('channel.wecom.inbound_handler_failed', { instance: inst.instanceId, error: '' }),
        err,
      )
    }
  }

  /** Answer a policy-rejected sender on the inbound stream (Python `_allows_inbound`). */
  private async rejectInbound(
    inst: ManagedWeComInstance,
    frame: WeComWsFrame,
    participantId: string,
    options: { recordInbound?: boolean } = {},
  ): Promise<void> {
    const traffic = this.context!.traffic
    if (options.recordInbound !== false) {
      traffic.record({
        direction: 'inbound',
        participant_id: participantId,
        status: 'denied',
        source: this.name,
        reason: 'policy',
      })
      log.info(
        tr('channel.access.inbound_denied', { channel: this.name, participant: participantId }),
      )
    }
    try {
      await inst.conn.replyStreamWithId(
        frame,
        generateWeComReqId('stream'),
        tr('channel.access.inbound_denied_reply'),
        true,
      )
      traffic.record({
        direction: 'outbound',
        participant_id: participantId,
        status: 'sent',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
    } catch (error) {
      traffic.record({
        direction: 'outbound',
        participant_id: participantId,
        status: 'failed',
        source: 'access_policy',
        reason: 'rejection_notice',
      })
      log.warn(
        tr('channel.access.inbound_denied_reply_failed', {
          channel: this.name,
          participant: participantId,
          error: '',
        }),
        error,
      )
    }
  }

  /**
   * Download the attachments of a frame and of the message it quotes
   * (Python `collect_attachments`). Whatever cannot be fetched is reported as
   * a notice in the text instead of vanishing.
   */
  private async collectFrameAttachments(
    body: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<FrameAttachmentCollection> {
    const collected: FrameAttachmentCollection = { attachments: [], failureNotices: [] }
    const msgId = String(body['msgid'] ?? 'wecom')
    await this.collectPayloadAttachments(body, msgId, timeoutMs, collected, false)
    const quote = quotedPayload(body)
    if (quote) {
      await this.collectPayloadAttachments(quote, `${msgId}_quote`, timeoutMs, collected, true)
    }
    return collected
  }

  private async collectPayloadAttachments(
    payload: Record<string, unknown>,
    msgId: string,
    timeoutMs: number,
    collected: FrameAttachmentCollection,
    quoted: boolean,
  ): Promise<void> {
    const msgtype = String(payload['msgtype'] ?? '')
    const mediaDefaults: Record<string, [string, string]> = {
      image: ['jpg', 'image/jpeg'],
      file: ['bin', 'application/octet-stream'],
      video: ['mp4', 'video/mp4'],
    }
    const spec = mediaDefaults[msgtype]
    if (spec) {
      const media = recordOf(payload[msgtype]) ?? {}
      const url = String(media['url'] ?? '').trim()
      if (!url) {
        collected.failureNotices.push(downloadFailureNotice(msgtype, media, { quoted }))
        return
      }
      const declaredName = String(media['name'] || media['filename'] || '').trim()
      const saved = await this.downloadFrameAttachment(
        url,
        media['aeskey'],
        declaredName || null,
        msgId,
        spec[0],
        spec[1],
        timeoutMs,
      )
      if (saved) collected.attachments.push(saved)
      else collected.failureNotices.push(downloadFailureNotice(msgtype, media, { quoted }))
      return
    }
    if (msgtype !== 'mixed') return
    const items = Array.isArray(recordOf(payload['mixed'])?.['msg_item'])
      ? (recordOf(payload['mixed'])!['msg_item'] as unknown[])
      : []
    let imageIndex = 0
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = recordOf(items[idx])
      if (item?.['msgtype'] !== 'image') continue
      imageIndex += 1
      const image = recordOf(item['image']) ?? {}
      const url = String(image['url'] ?? '').trim()
      if (!url) {
        collected.failureNotices.push(
          downloadFailureNotice('image', image, { quoted, index: imageIndex }),
        )
        continue
      }
      const saved = await this.downloadFrameAttachment(
        url,
        image['aeskey'],
        null,
        `${msgId}_${idx}`,
        'jpg',
        'image/jpeg',
        timeoutMs,
      )
      if (saved) collected.attachments.push(saved)
      else {
        collected.failureNotices.push(
          downloadFailureNotice('image', image, { quoted, index: imageIndex }),
        )
      }
    }
  }

  /**
   * Fetch and decrypt one attachment. Resolves `null` when it cannot be read,
   * so the caller can say so in the message.
   */
  private async downloadFrameAttachment(
    url: string,
    aeskey: unknown,
    preferredFilename: string | null,
    fallbackBasename: string,
    fallbackExt: string,
    fallbackMime: string,
    timeoutMs: number,
  ): Promise<IncomingAttachment | null> {
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
      // Python's SDK raises for an HTTP error, so it is logged like any other failure.
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      let buf: Buffer = Buffer.from(await res.arrayBuffer())
      if (typeof aeskey === 'string' && aeskey) {
        buf = decryptWeComFile(buf, aeskey)
      }
      const { filename, mediaType } = this.context!.attachments.resolveMeta({
        buffer: buf,
        preferredFilename,
        contentDisposition: res.headers.get('content-disposition'),
        contentType: res.headers.get('content-type'),
        fallbackBasename,
        fallbackExt,
        fallbackMime,
      })
      return this.context!.attachments.saveInbound({
        buffer: buf,
        filename,
        mediaType,
        inlineBase64LimitBytes: INLINE_BASE64_LIMIT,
      })
    } catch (err) {
      log.error(`download failed url=${url.slice(0, 60)}...:`, err)
      return null
    }
  }

  private sweepFrames(cache: Map<string, CachedFrame>): void {
    const cutoff = Date.now() - FRAME_TTL_MS
    for (const [k, v] of cache.entries()) {
      if (v.cachedAt < cutoff) cache.delete(k)
    }
  }

  private takeFreshFrame(
    inst: ManagedWeComInstance,
    chatId: string,
    conversationId: string | null,
  ): WeComWsFrame | null {
    this.sweepFrames(inst.frameCache)
    const exactKey = frameCacheKey(chatId, conversationId)
    const exact = inst.frameCache.get(exactKey)
    if (exact) {
      inst.frameCache.delete(exactKey)
      return exact.frame
    }
    if (!conversationId) {
      const prefix = `${chatId}:`
      for (const [k, v] of inst.frameCache.entries()) {
        if (k.startsWith(prefix)) {
          inst.frameCache.delete(k)
          return v.frame
        }
      }
    }
    return null
  }

  /**
   * Resolve a known chat id, optionally preceded by an instance id
   * (`<instance>:<chat_id>`, Python `resolve_participant`). It resolves only
   * when exactly one Bot knows that chat; a chat two Bots know needs the full id.
   */
  resolveParticipant(participantId: string): string | null {
    const trimmed = participantId.trim()
    let instanceHint = ''
    let chatHint = trimmed
    const separator = trimmed.indexOf(':')
    if (separator >= 0) {
      const candidate = trimmed.slice(0, separator)
      if (this.instances.has(candidate)) {
        instanceHint = candidate
        chatHint = trimmed.slice(separator + 1)
      }
    }
    const matches: string[] = []
    for (const inst of this.instances.values()) {
      if (instanceHint && inst.instanceId !== instanceHint) continue
      const contact = inst.contacts.get(chatHint)
      if (contact) matches.push(`wecom:${inst.instanceId}:${contact.chatType}:${chatHint}`)
    }
    return matches.length === 1 ? (matches[0] ?? null) : null
  }

  recordReceived(participantId: string): void {
    this.context!.activity.recordReceived(participantId)
  }

  knownParticipantIds(): string[] {
    const out: string[] = []
    for (const inst of this.instances.values()) {
      for (const [chatId, entry] of inst.contacts.entries()) {
        out.push(`wecom:${inst.instanceId}:${entry.chatType}:${chatId}`)
      }
    }
    return out
  }

  listConnections(): ConnectionSummary[] {
    const out: ConnectionSummary[] = []
    const now = Date.now()
    for (const inst of this.instances.values()) {
      // A chat is active while WeCom still lets its latest inbound message be
      // answered by stream (10 minutes), not merely while the Bot is connected.
      this.sweepFrames(inst.frameCache)
      const answerable = new Set<string>()
      for (const cached of inst.frameCache.values()) {
        if (now - cached.cachedAt < FRAME_TTL_MS) answerable.add(cached.chatId)
      }
      for (const [chatId, entry] of inst.contacts.entries()) {
        const participantId = `wecom:${inst.instanceId}:${entry.chatType}:${chatId}`
        const activity = this.context!.activity.get(participantId)
        out.push({
          participant_id: participantId,
          channel: this.name,
          kind: `wecom:${entry.chatType}`,
          active: answerable.has(chatId),
          last_sent_at: activity.last_sent_at,
          last_received_at: activity.last_received_at,
        })
      }
    }
    return out
  }

  /**
   * Deliver text now and queue the attachments (Python `WeComRunner.send`).
   *
   * A single chat, or any chat with a group `conversation_id`, answers the
   * inbound frame by stream the first time; later messages go out proactively.
   * The files upload in the background, so the result reports what started.
   */
  /**
   * Deliver text now and upload attachments in the background (Python
   * `WeComChannel.send`). A failed send is reported with the localized
   * `wecom_failed` text and its reason.
   */
  async send(message: OutboundChannelMessage): Promise<string> {
    if (!message.content.trim() && !(message.attachments && message.attachments.length > 0)) {
      throw new Error(tr('tool_result.communicate.message_empty'))
    }
    try {
      return await this.deliver(message)
    } catch (err) {
      if (err instanceof ChannelDeliveryError) throw err
      throw new ChannelDeliveryError(
        trWeCom('tool_result.communicate.wecom_failed', { error: describeSendError(err) }),
      )
    }
  }

  /** The delivery itself; `send` wraps whatever this throws. */
  private async deliver(message: OutboundChannelMessage): Promise<string> {
    const { instanceId, chatType, chatId } = parseWeComParticipant(message.participant_id)
    const inst = this.instances.get(instanceId)
    if (!inst) {
      throw new Error(trWeCom('channel.wecom.instance_unknown', { instance: instanceId }))
    }

    const convId = message.conversation_id ?? null
    let frame =
      chatType === 'single' || convId !== null ? this.takeFreshFrame(inst, chatId, convId) : null

    const chunks = message.content.trim() ? splitWeComMarkdown(message.content) : []
    let textSent = false
    for (const chunk of chunks) {
      if (frame) {
        await inst.conn.replyStream(frame, chunk, true)
        frame = null
      } else {
        await inst.conn.sendMarkdown(chatId, chunk)
      }
      textSent = true
    }

    const scheduled = this.scheduleAttachmentUploads(
      inst,
      message.participant_id,
      chatId,
      convId,
      frame,
      message.attachments ?? [],
    )
    if (textSent || scheduled.started.length > 0) this.recordSent(inst, chatId)
    return this.uploadToolResult(message.participant_id, textSent, scheduled)
  }

  /**
   * Validate the attachments and upload the usable ones in the background
   * (Python `WeComSender.send` + `_deliver_uploads`). Each file is delivered
   * on its own, so one failure neither stops the others nor fails the text
   * that already went out; a failure is announced in the chat and to the agent.
   */
  private scheduleAttachmentUploads(
    inst: ManagedWeComInstance,
    participantId: string,
    chatId: string,
    conversationId: string | null,
    frame: WeComWsFrame | null,
    attachments: Array<Record<string, unknown>>,
  ): ScheduledWeComUploads {
    const pending: PendingWeComUpload[] = []
    const rejected: Array<[string, string]> = []
    let heldFrame = frame
    for (const att of attachments) {
      if (!att || typeof att !== 'object') {
        rejected.push(['attachment', tr('channel.upload.failed')])
        continue
      }
      try {
        const { title } = this.describeOutboundAttachment(att)
        pending.push({
          participantId,
          attachment: att,
          chatId,
          frame: heldFrame,
          filename: title,
        })
        heldFrame = null
      } catch (err) {
        rejected.push([attachmentDisplayName(att), this.context!.uploads.safeError(err)])
      }
    }

    if (pending.length > 0) {
      const label = trWeCom('channel.upload.label_wecom')
      inst.uploads.schedule(async (signal) => {
        for (const item of pending) {
          if (signal.aborted) return
          let notice: string
          let delivered = false
          try {
            await this.deliverMedia(inst, item)
            delivered = true
            notice = tr('channel.upload.succeeded_notice', { filename: item.filename })
          } catch (err) {
            if (signal.aborted) return
            notice = tr('channel.upload.failed_notice', {
              filename: item.filename,
              error: this.context!.uploads.safeError(err),
            })
            await this.sendUploadNotice(inst, item.chatId, notice)
          }
          if (delivered) this.recordSent(inst, item.chatId)
          await this.context!.uploads.pushStatus({
            channel: this.name,
            participantId: item.participantId,
            conversationId,
            notice,
            label,
          })
        }
      })
    }
    return { started: pending.map((item) => item.filename), rejected }
  }

  /** Validate one outbound attachment without uploading it (Python `_validate_attachment`). */
  private describeOutboundAttachment(att: Record<string, unknown>): {
    mediaType: WeComMediaType
    title: string
  } {
    const declared = att['type']
    const declaredType = declared === undefined || declared === null ? '' : String(declared).trim()
    if (declaredType && !(declaredType in WECOM_MEDIA_LIMITS)) {
      throw new AttachmentValidationError(
        `unsupported attachment type: ${JSON.stringify(declaredType)}`,
      )
    }
    const rawPath = String(att['path'] ?? '').trim()
    const rawBase64 = String(att['data_base64'] ?? '').trim()
    const title =
      typeof att['filename'] === 'string' && att['filename'].trim()
        ? this.context!.attachments.safeFilename(att['filename'].trim(), 'attachment.bin')
        : rawPath
          ? path.basename(rawPath)
          : 'attachment.bin'
    let absPath: string | null = null
    let size: number
    if (rawPath) {
      absPath = this.context!.attachments.resolveOutboundPath(rawPath)
      if (!absPath || !existsSync(absPath)) {
        throw new AttachmentValidationError(`Attachment not found: ${rawPath}`)
      }
      const st = statSync(absPath)
      if (!st.isFile()) {
        throw new AttachmentValidationError(`Attachment is not a file: ${rawPath}`)
      }
      size = st.size
    } else if (rawBase64) {
      size = Buffer.from(rawBase64, 'base64').byteLength
    } else {
      throw new AttachmentValidationError('Attachment missing path and data_base64')
    }
    const mediaType = inferWeComMediaType(absPath ?? title, declared, att['media_type'])
    if (size < WECOM_MIN_MEDIA_BYTES) {
      throw new AttachmentValidationError(`attachment too small (<5 bytes): ${title}`)
    }
    const limit = WECOM_MEDIA_LIMITS[mediaType]
    if (size > limit) {
      throw new AttachmentValidationError(
        `Attachment "${title}" (${size} bytes) exceeds WeCom ${mediaType} limit (${limit} bytes)`,
      )
    }
    return { mediaType, title }
  }

  private async deliverMedia(inst: ManagedWeComInstance, item: PendingWeComUpload): Promise<void> {
    const { mediaType, mediaId, title } = await this.ensureUploadedMedia(inst, item.attachment)
    const videoOpts = mediaType === 'video' && title ? { videoTitle: title } : undefined
    if (item.frame) {
      await inst.conn.replyMedia(item.frame, mediaType, mediaId, videoOpts)
    } else {
      await inst.conn.sendMediaMessage(item.chatId, mediaType, mediaId, videoOpts)
    }
  }

  /** Tell the chat that one of its files failed; only a transport failure is logged. */
  private async sendUploadNotice(
    inst: ManagedWeComInstance,
    chatId: string,
    text: string,
  ): Promise<void> {
    try {
      await inst.conn.sendMarkdown(chatId, text)
    } catch (deliveryErr) {
      log.warn(
        tr('channel.upload.status_delivery_failed', {
          error_type:
            deliveryErr instanceof Error ? deliveryErr.name || 'Error' : typeof deliveryErr,
        }),
      )
    }
  }

  /** `communicate` result for a send whose files continue in the background (Python `upload_tool_result`). */
  private uploadToolResult(
    participantId: string,
    textSent: boolean,
    scheduled: ScheduledWeComUploads,
  ): string {
    const outcome = this.context!.uploads.formatToolResult({
      participant: participantId,
      textSent,
      started: scheduled.started,
      rejected: scheduled.rejected,
      sentKey: 'tool_result.communicate.wecom_sent',
      failedKey: 'tool_result.communicate.wecom_failed',
      translate: trWeCom,
    })
    if (outcome.isError) throw new ChannelDeliveryError(outcome.content)
    return outcome.content
  }

  /** Note a successful send for a chat that is already a contact. */
  private recordSent(inst: ManagedWeComInstance, chatId: string): void {
    const contact = inst.contacts.get(chatId)
    if (contact) {
      this.context!.activity.recordSent(`wecom:${inst.instanceId}:${contact.chatType}:${chatId}`)
    }
  }

  private async ensureUploadedMedia(
    inst: ManagedWeComInstance,
    attachment: Record<string, unknown>,
  ): Promise<{ mediaType: WeComMediaType; mediaId: string; title?: string }> {
    const rawPath = String(attachment['path'] ?? '').trim()
    const rawBase64 = String(attachment['data_base64'] ?? '').trim()
    const explicitType = attachment['type']
    const explicitMime = attachment['media_type']
    const title =
      typeof attachment['filename'] === 'string' && attachment['filename'].trim()
        ? this.context!.attachments.safeFilename(attachment['filename'].trim(), 'attachment.bin')
        : rawPath
          ? path.basename(rawPath)
          : 'attachment.bin'

    if (rawPath) {
      const absPath = this.context!.attachments.resolveOutboundPath(rawPath)
      if (!absPath || !existsSync(absPath)) {
        throw new Error(`Attachment not found: ${rawPath}`)
      }
      const st = statSync(absPath)
      if (!st.isFile()) {
        throw new Error(`Attachment is not a file: ${rawPath}`)
      }
      const mediaType = inferWeComMediaType(absPath, explicitType, explicitMime)
      const cacheKey = `${mediaType}:${absPath}:${title}`
      const cached = inst.mediaCache.get(cacheKey)
      if (
        cached &&
        cached.size === st.size &&
        cached.mtimeMs === st.mtimeMs &&
        Date.now() - cached.cachedAt < WECOM_MEDIA_CACHE_TTL_MS
      ) {
        return { mediaType, mediaId: cached.mediaId, title }
      }
      const data = readFileSync(absPath)
      const uploaded = await inst.conn.uploadMedia(
        data,
        mediaType,
        title,
        Math.max(1, inst.uploadTimeoutSeconds) * 1000,
      )
      inst.mediaCache.set(cacheKey, {
        mediaId: uploaded.media_id,
        mediaType: uploaded.type,
        size: st.size,
        mtimeMs: st.mtimeMs,
        cachedAt: Date.now(),
      })
      return { mediaType: uploaded.type, mediaId: uploaded.media_id, title }
    }

    if (rawBase64) {
      const data = Buffer.from(rawBase64, 'base64')
      const mediaType = inferWeComMediaType(title, explicitType, explicitMime)
      const uploaded = await inst.conn.uploadMedia(
        data,
        mediaType,
        title,
        Math.max(1, inst.uploadTimeoutSeconds) * 1000,
      )
      return { mediaType: uploaded.type, mediaId: uploaded.media_id, title }
    }

    throw new Error('Attachment missing path and data_base64')
  }

  /** The opaque-handle progress surface the coordinator drives. */
  readonly progress = {
    open: (event: InboundChannelMessage, text: string): Promise<OpaqueProgressHandle | null> =>
      this.openProgress(event, text),
    overwrite: (
      handle: OpaqueProgressHandle,
      message: OutboundChannelMessage,
    ): Promise<{ ok: boolean; result?: string }> => this.overwriteProgress(handle, message),
    update: (handle: OpaqueProgressHandle, text: string): Promise<void> =>
      this.updateProgress(handle, text),
    close: (handle: OpaqueProgressHandle, text: string): Promise<void> =>
      this.closeProgress(handle, text),
  }

  async openProgress(
    event: InboundChannelMessage,
    text: string,
  ): Promise<OpaqueProgressHandle | null> {
    if (!this.capabilitiesFor(event.participant_id).progress) return null
    let parsed: { instanceId: string; chatType: 'single' | 'group'; chatId: string }
    try {
      parsed = parseWeComParticipant(event.participant_id)
    } catch {
      return null
    }
    const inst = this.instances.get(parsed.instanceId)
    if (!inst || !inst.conn.isAuthenticated) return null
    const frame = this.takeFreshFrame(inst, parsed.chatId, event.conversation_id ?? null)
    if (!frame) return null
    const streamId = generateWeComReqId('stream')
    await inst.conn.replyStreamWithId(frame, streamId, text, false)
    // A WeCom stream is bound to the cached frame of this process: the
    // placeholder itself is never restorable across a restart.
    return {
      channel: this.name,
      participant_id: event.participant_id,
      state: { frame: frame as Record<string, unknown>, stream_id: streamId },
      restorable: false,
    }
  }

  async overwriteProgress(
    handle: OpaqueProgressHandle,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }> {
    const frame = wecomHandleFrame(handle)
    if (!frame) {
      return { ok: false }
    }
    const { instanceId, chatId } = parseWeComParticipant(message.participant_id)
    const inst = this.instances.get(instanceId)
    if (!inst) return { ok: false }

    // 与 send() 的空消息判定保持一致：纯空白不算正文，拆分函数不会替我们过滤。
    const chunks = message.content.trim() ? splitWeComMarkdown(message.content) : []
    const attachments = message.attachments ?? []
    if (chunks.length === 0) {
      // 没有正文就没什么可覆盖的：结束占位流，再按普通发送的语义回报。
      // 占位流以空内容收尾，只有连这一次也失败时才退回「已回复」文案。
      await this.closeProgress(handle, '')
      if (attachments.length === 0) return { ok: false }
      const scheduled = this.scheduleAttachmentUploads(
        inst,
        message.participant_id,
        chatId,
        null,
        null,
        attachments,
      )
      return { ok: true, result: this.uploadToolResult(message.participant_id, false, scheduled) }
    }
    try {
      await inst.conn.replyStreamWithId(
        frame,
        handle.state['stream_id'] as string,
        chunks[0]!,
        true,
      )
    } catch {
      // 正文没能写进占位，用户什么也没收到：交给协调器降级为普通发送。
      return { ok: false }
    }
    this.recordSent(inst, chatId)
    const delivery = await this.sendProgressTail(inst, chatId, chunks.slice(1))
    if (!tailDeliveryComplete(delivery)) {
      // 正文开头已经在原占位流里：整条重发会重复，如实报告送到了哪一块、
      // 从哪一段起没送到，让模型只补发缺的部分。附件还没开始上传。
      return {
        ok: true,
        result: wecomPartialDeliveryNote(message.participant_id, chunks, attachments, {
          ...delivery,
          attachmentsTotal: attachments.length,
        }),
      }
    }
    if (attachments.length > 0) {
      const scheduled = this.scheduleAttachmentUploads(
        inst,
        message.participant_id,
        chatId,
        null,
        null,
        attachments,
      )
      return {
        ok: true,
        result: this.uploadToolResult(message.participant_id, true, scheduled),
      }
    }
    return {
      ok: true,
      result: trWeCom('tool_result.communicate.wecom_sent', {
        participant: message.participant_id,
      }),
    }
  }

  /**
   * Send what did not fit into the placeholder stream, one chunk at a time,
   * and report how far it got instead of throwing (Python
   * `_send_progress_tail`). Sending one by one is what names the exact break.
   */
  private async sendProgressTail(
    inst: ManagedWeComInstance,
    chatId: string,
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
        await inst.conn.sendMarkdown(chatId, chunk)
        delivery.chunksSent += 1
      }
    } catch (err) {
      delivery.error = describeSendError(err)
    }
    return delivery
  }

  /** Rewords the open stream in place; it stays unfinished for the reply. */
  async updateProgress(handle: OpaqueProgressHandle, text: string): Promise<void> {
    const frame = wecomHandleFrame(handle)
    if (!frame) {
      throw new Error('wecom placeholder has no stream to update')
    }
    const { instanceId } = parseWeComParticipant(handle.participant_id)
    const inst = this.instances.get(instanceId)
    if (!inst) throw new Error(`wecom instance is gone: ${instanceId}`)
    await inst.conn.replyStreamWithId(
      frame,
      handle.state['stream_id'] as string,
      splitWeComMarkdown(text)[0] ?? text,
      false,
    )
  }

  async closeProgress(handle: OpaqueProgressHandle, text: string): Promise<void> {
    const frame = wecomHandleFrame(handle)
    if (!frame) return
    let instanceId: string
    try {
      instanceId = parseWeComParticipant(handle.participant_id).instanceId
    } catch {
      return
    }
    const inst = this.instances.get(instanceId)
    if (!inst) return
    const streamId = handle.state['stream_id'] as string
    try {
      await inst.conn.replyStreamWithId(frame, streamId, text, true)
    } catch (err) {
      if (text) throw err
      await inst.conn.replyStreamWithId(frame, streamId, tr('channel.progress.superseded'), true)
    }
  }

  status(): {
    name: string
    running: boolean
    health: 'healthy' | 'stopped'
    details?: Record<string, unknown>
  } {
    const accounts = Object.keys(this.configuredBots).length
    const active = this.instances.size
    const authenticated = [...this.instances.values()].filter((i) => i.conn.isAuthenticated).length
    const running = this.started && active > 0
    return {
      name: this.name,
      running,
      health: running ? 'healthy' : 'stopped',
      details: {
        accounts,
        active,
        authenticated,
        instances: [...this.instances.keys()],
      },
    }
  }
}

function frameCacheKey(chatId: string, conversationId: string | null): string {
  return `${chatId}:${conversationId ?? ''}`
}

/** Reads the cached WeCom frame out of a handle's opaque state. */
function wecomHandleFrame(handle: OpaqueProgressHandle): WeComWsFrame | null {
  const frame = handle.state['frame']
  return frame && typeof frame === 'object' ? (frame as WeComWsFrame) : null
}

/**
 * Describes a reply that stopped part-way so the model resends only what is
 * missing (Python `partial_delivery_note`). The wording is WeCom's own
 * localized notice; the cut point comes from the shared contract helper.
 */
function wecomPartialDeliveryNote(
  participantId: string,
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
): string {
  const cut = deliveryCutPoint(chunks, attachments, delivery)
  const cutText =
    cut.kind === 'text'
      ? tr('tool_result.communicate.cut_at_text', { preview: cut.preview })
      : tr('tool_result.communicate.cut_at_attachment', { filename: cut.filename })
  return trWeCom('tool_result.communicate.wecom_sent_partial', {
    participant: participantId,
    chunks_sent: delivery.chunksSent + 1,
    chunks_total: delivery.chunksTotal + 1,
    attachments_sent: delivery.attachmentsSent,
    attachments_total: delivery.attachmentsTotal,
    cut: cutText,
    error: delivery.error ?? '',
  })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isBotConfigured(entry: WeComBotEntry | undefined): boolean {
  return Boolean(
    entry &&
    entry.enabled !== false &&
    String(entry.bot_id ?? '').trim() &&
    String(entry.secret ?? '').trim(),
  )
}

function normalizeBotMap(raw: Record<string, WeComBotEntry>): Record<string, WeComBotEntry> {
  const out: Record<string, WeComBotEntry> = {}
  for (const [id, entry] of Object.entries(raw)) {
    const key = id.trim()
    if (!key || !entry || typeof entry !== 'object') continue
    out[key] = { ...entry }
  }
  return out
}
