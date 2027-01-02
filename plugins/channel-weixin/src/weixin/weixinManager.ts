import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { getLogger } from '@coworker/logging'
import { tr as trCore } from '@coworker/i18n'
import { trWeixin as tr } from '../i18n.js'
import {
  AttachmentValidationError,
  ChannelAccessDeniedError,
  ChannelDeliveryError,
  attachmentDisplayName,
  channelStateDir,
  describeSendError,
  resolveOutboundAttachmentPath,
  safeAttachmentFilename,
  type ChannelCapabilities,
  type ChannelRuntimeContext,
  type ConnectionSummary,
  type IncomingAttachment,
  type InboundHandler,
  type OutboundChannelMessage,
  type UploadTrackerHandle,
} from '@coworker/channel-contracts'
// The product version is read from the workspace package.json at start-up.
import { CHANNEL_VERSION, CLIENT_VERSION } from './version.js'
import {
  aesEcbPaddedSize,
  decryptWeixinMedia,
  encodeWeixinOutboundAesKey,
  encryptWeixinMedia,
  resolveWeixinMediaKey,
  renderWeixinLoginQr,
} from './weixinMedia.js'

const log = getLogger('channels.weixinManager')

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
const DEFAULT_BOT_TYPE = '3'
const MESSAGE_TYPE_USER = 1
const MESSAGE_TYPE_BOT = 2
const MESSAGE_STATE_FINISH = 2
const TEXT_ITEM_TYPE = 1
const IMAGE_ITEM_TYPE = 2
const VOICE_ITEM_TYPE = 3
const FILE_ITEM_TYPE = 4
const VIDEO_ITEM_TYPE = 5
const UPLOAD_MEDIA_TYPES = { image: 1, video: 2, file: 3 } as const
const UPLOAD_ATTEMPTS = 3
const PAIRING_POLL_MS = 900
/** File name of the QR code image of a pairing session, written next to the state file. */
const PAIRING_IMAGE_PREFIX = 'weixin-pairing-'
/** Pause after a failed long poll (Python `_RETRY_SECONDS`). */
const POLL_RETRY_MS = 3000

class WeixinDeliveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WeixinDeliveryError'
  }
}

interface PreparedWeixinUpload {
  absPath: string
  filename: string
  declared: 'image' | 'file'
  mediaType: string
}
const TERMINAL_PAIRING_STATUSES = new Set([
  'confirmed',
  'expired',
  'verify_code_blocked',
  'binded_redirect',
])

export interface WeixinConnectionRecord {
  bot_instance_id: string
  token: string
  base_url: string
  weixin_user_id: string
  display_name: string
  enabled: boolean
}

interface WeixinAccountState {
  cursor: string
  context_tokens: Record<string, string>
}

/** Connection-control address of the Weixin channel (Python `CONTROL_PARTICIPANT_ID`). */
export const WEIXIN_CONTROL_PARTICIPANT_ID = 'weixin:control'

export interface WeixinPairingSnapshot {
  session_id: string
  status: string
  qrcode_data_url: string
  /** Login URL encoded by the QR code. */
  qrcode_content: string
  /** PNG of the QR code, for the model to send as an image attachment. */
  qrcode_path: string
  participant_id?: string
  bot_instance_id?: string
  weixin_user_id?: string
}

interface PairingSession {
  sessionId: string
  qrcode: string
  qrcodeContent: string
  baseUrl: string
  qrcodeDataUrl: string
  qrcodePath: string
  status: string
  participantId?: string
  botInstanceId?: string
  weixinUserId?: string
}

export interface WeixinManagerOptions {
  dataDir: string
  /** Directory for channel state files; `<dataDir>/memory` unless set. */
  stateDir?: string
  workspaceRoot?: string
  enabled?: boolean
  maxDownloadMb?: number
  maxUploadMb?: number
  uploadTimeoutSeconds?: number
  fetchImpl?: typeof fetch
  /** Pause between long-poll retries in seconds; defaults to 3 like Python. */
  retrySeconds?: number
}

function randomWechatUin(): string {
  const num = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(num), 'utf8').toString('base64')
}

function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(CLIENT_VERSION),
  }
}

function authHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(),
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
  }
  if (token) headers['Authorization'] = `Bearer ${token}`
  return headers
}

function baseInfo(): Record<string, string> {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: `Coworker/${CHANNEL_VERSION}`,
  }
}

interface ControlResult {
  content: string
  isError: boolean
}

function controlError(content: string): ControlResult {
  return { content, isError: true }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A Weixin CDN media payload exceeded the download limit. */
class WeixinMediaTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(`Weixin CDN media size ${size} bytes exceeds limit ${limit} bytes`)
    this.name = 'WeixinMediaTooLargeError'
  }
}

/** Render a byte count for notes to the model, e.g. `250.5 MB` or `2 GB` (Python `format_size`). */
export function formatByteSize(numBytes: number): string {
  if (numBytes >= 1024 * 1024 * 1024) {
    return `${trimDecimal(Math.round((numBytes / (1024 * 1024 * 1024)) * 10) / 10)} GB`
  }
  return `${trimDecimal(Math.round((numBytes / (1024 * 1024)) * 10) / 10)} MB`
}

function trimDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/** The one user an account has heard from, when there is exactly one (Python `_only_user_id`). */
function onlyUserId(state: WeixinAccountState): string {
  const ids = Object.keys(state.context_tokens)
  return ids.length === 1 ? (ids[0] ?? '') : ''
}

/** Write JSON through a temporary file so a crash never leaves a half-written state behind. */
function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp`)
  try {
    writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temporary, filePath)
  } catch (err) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // nothing more to do about it
    }
    throw err
  }
}

/** A connection that can send and receive (Python `_connection_is_available`). */
function isConnectionAvailable(connection: WeixinConnectionRecord): boolean {
  return Boolean(connection.enabled && connection.bot_instance_id && connection.token)
}

function extractMessageText(msg: Record<string, unknown>): string {
  const items = Array.isArray(msg['item_list']) ? msg['item_list'] : []
  const parts: string[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const itemType = Number(rec['type'] ?? 0)
    if (itemType === TEXT_ITEM_TYPE) {
      const textItem = rec['text_item'] as Record<string, unknown> | undefined
      const text = String(textItem?.['text'] ?? '')
      if (text) parts.push(text)
    } else if (itemType === VOICE_ITEM_TYPE) {
      const voiceItem = rec['voice_item'] as Record<string, unknown> | undefined
      const text = String(voiceItem?.['text'] ?? '')
      parts.push(text || tr('channel.weixin.voice'))
    } else if (itemType === IMAGE_ITEM_TYPE) {
      parts.push(tr('channel.weixin.image'))
    } else if (itemType === FILE_ITEM_TYPE) {
      parts.push(tr('channel.weixin.file'))
    } else if (itemType === VIDEO_ITEM_TYPE) {
      parts.push(tr('channel.weixin.video'))
    }
  }
  return parts.join('\n') || tr('channel.weixin.unsupported')
}

/**
 * Multi-account Weixin ClawBot (Tencent iLink) channel & management service,
 * compatible with Python's `data/memory/weixin_connections.json` and `weixin_state.json`.
 */
export class WeixinChannelManager {
  readonly name = 'weixin'

  private readonly connectionsPath: string
  private readonly statePath: string
  private readonly attachmentsDir: string
  private readonly fetchImpl: typeof fetch
  private readonly retryMs: number
  private uploads: UploadTrackerHandle | null = null
  private enabled: boolean
  private maxDownloadMb: number
  private maxUploadMb: number
  private uploadTimeoutSeconds: number
  private connections = new Map<string, WeixinConnectionRecord>()
  private states = new Map<string, WeixinAccountState>()
  /** Runtime context the host injected into the adapter start. */
  private context: ChannelRuntimeContext | null = null
  /** Accounts whose last long poll failed; each failure streak is logged once. */
  private readonly pollingDegraded = new Set<string>()
  /** Accounts whose cursor or context tokens changed since the state file was written. */
  private readonly dirtyAccounts = new Set<string>()

  private onInbound: InboundHandler | null = null
  private accountAborts = new Map<string, AbortController>()
  private readonly pollerTasks = new Set<Promise<void>>()
  private pairing: PairingSession | null = null
  private pairingAbort: AbortController | null = null
  private pairingTask: Promise<void> | null = null
  private stopPromise: Promise<void> | null = null
  private stopped = false

  constructor(private readonly options: WeixinManagerOptions) {
    const memoryDir = path.resolve(channelStateDir(options.dataDir, options.stateDir))
    this.connectionsPath = path.join(memoryDir, 'weixin_connections.json')
    this.statePath = path.join(memoryDir, 'weixin_state.json')
    this.attachmentsDir = options.dataDir
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.retryMs =
      typeof options.retrySeconds === 'number' && options.retrySeconds >= 0
        ? options.retrySeconds * 1000
        : POLL_RETRY_MS
    this.enabled = Boolean(options.enabled)
    this.maxDownloadMb =
      typeof options.maxDownloadMb === 'number' && options.maxDownloadMb >= 1
        ? options.maxDownloadMb
        : 200
    this.maxUploadMb =
      typeof options.maxUploadMb === 'number' && options.maxUploadMb >= 1
        ? options.maxUploadMb
        : 200
    this.uploadTimeoutSeconds =
      typeof options.uploadTimeoutSeconds === 'number' && options.uploadTimeoutSeconds >= 1
        ? options.uploadTimeoutSeconds
        : 300
    this.loadConnections()
    // Said once when the runtime is created (Python `create_weixin_module`).
    if (this.enabled && this.connections.size > 0) {
      log.info(tr('channel.weixin.prepared', { count: this.connections.size }))
    }
    this.loadStates()
  }

  /** The host runtime context; runtime surfaces are unusable before `start()`. */
  private ctx(): ChannelRuntimeContext {
    if (!this.context) {
      throw new Error('weixin channel is not started')
    }
    return this.context
  }

  /**
   * The `communicate` result for a send whose files continue in the background.
   * Local mirror of the host helper so a send before `start()` still reports
   * its rejections instead of failing on the missing runtime context.
   */
  private formatToolResult(options: {
    participant: string
    textSent: boolean
    started: readonly string[]
    rejected: ReadonlyArray<readonly [string, string]>
    sentKey: string
    failedKey: string
  }): { isError: boolean; content: string } {
    const { participant, textSent, started, rejected, sentKey, failedKey } = options
    if (!textSent && started.length === 0) {
      const detail =
        rejected.map(([name, error]) => `${name} (${error})`).join('; ') ||
        trCore('channel.upload.failed')
      return { isError: true, content: tr(failedKey, { error: detail }) }
    }
    const parts: string[] = []
    if (textSent) parts.push(tr(sentKey, { participant }))
    if (started.length > 0) {
      parts.push(
        trCore('tool_result.communicate.upload_started', {
          participant,
          filenames: started.join(', '),
        }),
      )
    }
    if (rejected.length > 0) {
      parts.push(
        trCore('tool_result.communicate.upload_rejected', {
          details: rejected.map(([name, error]) => `${name} (${error})`).join('; '),
        }),
      )
    }
    return { isError: false, content: parts.join('\n') }
  }

  /** Outbound attachment path: the host sandbox when started, the option root otherwise. */
  private resolveOutboundPath(rawPath: string): string {
    if (this.context) return this.context.attachments.resolveOutboundPath(rawPath)
    return resolveOutboundAttachmentPath(rawPath, this.options.workspaceRoot)
  }

  private resolveFilename(value: string, fallback = 'weixin-attachment'): string {
    if (this.context) return this.context.attachments.safeFilename(value, fallback)
    return safeAttachmentFilename(value, fallback)
  }

  /** Activity times before the host context arrived: empty. */
  private activityFor(participantId: string): {
    last_sent_at: string | null
    last_received_at: string | null
  } {
    return (
      this.context?.activity.get(participantId) ?? {
        last_sent_at: null,
        last_received_at: null,
      }
    )
  }

  private loadConnections(): void {
    if (!existsSync(this.connectionsPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.connectionsPath, 'utf8')) as {
        connections?: WeixinConnectionRecord[]
      }
      const list = Array.isArray(parsed?.connections) ? parsed.connections : []
      this.connections.clear()
      for (const c of list) {
        if (!c?.bot_instance_id) continue
        this.connections.set(c.bot_instance_id, {
          bot_instance_id: String(c.bot_instance_id),
          token: String(c.token || ''),
          base_url: String(c.base_url || DEFAULT_BASE_URL).replace(/\/+$/, ''),
          weixin_user_id: String(c.weixin_user_id || ''),
          display_name: String(c.display_name || ''),
          enabled: c.enabled !== false,
        })
      }
    } catch (err) {
      // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
      log.warn(tr('channel.weixin.connections_load_failed', { error: '' }), err)
    }
  }

  private saveConnections(): void {
    try {
      writeJsonAtomic(this.connectionsPath, { connections: [...this.connections.values()] })
    } catch (err) {
      log.warn(tr('channel.weixin.connections_save_failed', { error: '' }), err)
    }
  }

  private loadStates(): void {
    if (!existsSync(this.statePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as {
        connections?: Record<string, WeixinAccountState>
      }
      if (parsed?.connections && typeof parsed.connections === 'object') {
        for (const [id, st] of Object.entries(parsed.connections)) {
          this.states.set(id, {
            cursor: String(st?.cursor || ''),
            context_tokens:
              st?.context_tokens && typeof st.context_tokens === 'object'
                ? { ...st.context_tokens }
                : {},
          })
        }
      }
    } catch (err) {
      log.warn(tr('channel.weixin.state_load_failed', { error: '' }), err)
    }
  }

  private saveStates(): void {
    try {
      const out: Record<string, WeixinAccountState> = {}
      for (const [id, st] of this.states.entries()) {
        out[id] = st
      }
      writeJsonAtomic(this.statePath, { connections: out })
    } catch (err) {
      log.warn(tr('channel.weixin.state_save_failed', { error: '' }), err)
    }
  }

  private getState(botInstanceId: string): WeixinAccountState {
    let st = this.states.get(botInstanceId)
    if (!st) {
      st = { cursor: '', context_tokens: {} }
      this.states.set(botInstanceId, st)
    }
    return st
  }

  capabilitiesFor(participantId?: string): ChannelCapabilities {
    if (participantId === WEIXIN_CONTROL_PARTICIPANT_ID) {
      return { conversation_id: false, attachments: false, extra: true }
    }
    return {
      conversation_id: false,
      attachments: true,
      extra: false,
    }
  }

  /** The control address and every usable connection. */
  knownParticipantIds(): string[] {
    return [
      WEIXIN_CONTROL_PARTICIPANT_ID,
      ...[...this.connections.values()]
        .filter(isConnectionAvailable)
        .map((c) => `weixin:${c.bot_instance_id}`),
    ]
  }

  /** A bot instance id or display name that names exactly one usable connection. */
  resolveParticipant(participantId: string): string | null {
    const matches: string[] = []
    for (const c of this.connections.values()) {
      if (!isConnectionAvailable(c)) continue
      if (participantId === c.bot_instance_id || participantId === c.display_name) {
        matches.push(`weixin:${c.bot_instance_id}`)
      }
    }
    return matches.length === 1 ? (matches[0] ?? null) : null
  }

  recordReceived(participantId: string): void {
    this.context?.activity.recordReceived(participantId)
  }

  listConnections(): ConnectionSummary[] {
    const out: ConnectionSummary[] = [
      {
        participant_id: WEIXIN_CONTROL_PARTICIPANT_ID,
        channel: this.name,
        kind: 'weixin:control',
        display_name: tr('channel.weixin.control_name'),
        active: true,
      },
    ]
    for (const c of this.connections.values()) {
      const pid = `weixin:${c.bot_instance_id}`
      out.push({
        participant_id: pid,
        channel: this.name,
        kind: 'weixin:direct',
        display_name: c.display_name || c.weixin_user_id || c.bot_instance_id,
        active: this.enabled && c.enabled && this.accountAborts.has(c.bot_instance_id),
        ...this.activityFor(pid),
      })
    }
    return out
  }

  status(): {
    name: string
    running: boolean
    health: 'healthy' | 'stopped'
    details?: Record<string, unknown>
  } {
    const activeCount = this.accountAborts.size
    const running = this.enabled && activeCount > 0
    return {
      name: this.name,
      running,
      health: running ? 'healthy' : 'stopped',
      details: {
        enabled: this.enabled,
        accounts: this.connections.size,
        active: activeCount,
        max_download_mb: this.maxDownloadMb,
        max_upload_mb: this.maxUploadMb,
        upload_timeout_seconds: this.uploadTimeoutSeconds,
      },
    }
  }

  async start(context: ChannelRuntimeContext): Promise<void> {
    this.stopped = false
    this.stopPromise = null
    this.context = context
    this.onInbound = (msg) => context.publishInbound(msg)
    this.uploads = context.uploads.createTracker()
    context.signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    this.syncAccountPollers()
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const run = (async () => {
      this.stopped = true
      this.onInbound = null
      this.cancelPairing()
      for (const ac of this.accountAborts.values()) {
        ac.abort()
      }
      this.accountAborts.clear()
      await this.uploads?.cancel()
      this.uploads = null
      const tasks = [...this.pollerTasks]
      if (this.pairingTask) tasks.push(this.pairingTask)
      if (tasks.length > 0) {
        await Promise.allSettled(tasks)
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
    await this.uploads?.drain()
  }

  reconfigure(
    next:
      | boolean
      | {
          enabled?: boolean
          maxDownloadMb?: number
          maxUploadMb?: number
          uploadTimeoutSeconds?: number
        },
  ): void {
    if (typeof next === 'boolean') {
      this.enabled = next
    } else {
      if (typeof next.enabled === 'boolean') this.enabled = next.enabled
      if (typeof next.maxDownloadMb === 'number' && next.maxDownloadMb >= 1) {
        this.maxDownloadMb = next.maxDownloadMb
      }
      if (typeof next.maxUploadMb === 'number' && next.maxUploadMb >= 1) {
        this.maxUploadMb = next.maxUploadMb
      }
      if (typeof next.uploadTimeoutSeconds === 'number' && next.uploadTimeoutSeconds >= 1) {
        this.uploadTimeoutSeconds = next.uploadTimeoutSeconds
      }
    }
    if (!this.enabled) {
      this.cancelPairing()
    }
    this.syncAccountPollers()
  }

  private publishHealth(lastError?: string): void {
    if (!this.context) return
    const accounts = this.connections.size
    const active = this.accountAborts.size
    const degraded = this.pollingDegraded.size
    let state: 'healthy' | 'degraded' | 'error' | 'stopped'
    if (this.stopped || !this.enabled || active === 0) {
      state = 'stopped'
    } else if (degraded >= active) {
      state = 'error'
    } else if (degraded > 0) {
      state = 'degraded'
    } else {
      state = 'healthy'
    }
    this.context.reportHealth({
      state,
      ...(lastError && state !== 'healthy' ? { error: lastError } : {}),
      metrics: {
        accounts,
        active,
        ...(degraded > 0 ? { degraded } : {}),
      },
    })
  }

  private syncAccountPollers(): void {
    for (const ac of this.accountAborts.values()) {
      ac.abort()
    }
    this.accountAborts.clear()
    if (this.stopped || !this.enabled || !this.onInbound) {
      this.publishHealth()
      return
    }
    for (const conn of this.connections.values()) {
      if (!conn.enabled || !conn.token) continue
      const ac = new AbortController()
      this.accountAborts.set(conn.bot_instance_id, ac)
      const task = this.runAccountPoller(conn, ac.signal)
        .catch(() => {})
        .finally(() => {
          this.pollerTasks.delete(task)
        })
      this.pollerTasks.add(task)
    }
    this.publishHealth()
  }

  /**
   * Download the media items of one message (Python `_media_refs` + `_download_media`).
   *
   * An item that exceeds `max_download_mb` or cannot be fetched does not
   * vanish: it comes back as a notice to append to the text.
   */
  private async collectInboundAttachments(
    msg: Record<string, unknown>,
    signal: AbortSignal,
    account: string,
  ): Promise<{ attachments: IncomingAttachment[]; notices: string[] }> {
    const items = Array.isArray(msg['item_list']) ? msg['item_list'] : []
    const attachments: IncomingAttachment[] = []
    const notices: string[] = []
    const maxBytes = this.maxDownloadMb * 1024 * 1024
    const timeoutMs = Math.max(10_000, this.uploadTimeoutSeconds * 1000)
    const msgId = String(msg['message_id'] ?? msg['msg_id'] ?? randomBytes(4).toString('hex'))

    for (let idx = 0; idx < items.length; idx += 1) {
      const rawItem = items[idx]
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as Record<string, unknown>
      const itemType = Number(item['type'] ?? 0)
      if (
        itemType !== IMAGE_ITEM_TYPE &&
        itemType !== FILE_ITEM_TYPE &&
        itemType !== VIDEO_ITEM_TYPE
      ) {
        continue
      }

      const itemKey =
        itemType === IMAGE_ITEM_TYPE
          ? 'image_item'
          : itemType === FILE_ITEM_TYPE
            ? 'file_item'
            : 'video_item'
      const payload =
        item[itemKey] && typeof item[itemKey] === 'object'
          ? (item[itemKey] as Record<string, unknown>)
          : {}
      const media =
        payload['media'] && typeof payload['media'] === 'object'
          ? (payload['media'] as Record<string, unknown>)
          : {}

      const encryptQueryParam = String(media['encrypt_query_param'] ?? '').trim()
      const fullUrl = String(media['full_url'] ?? '').trim()
      if (!encryptQueryParam && !fullUrl) continue

      const aeskeyHex = typeof payload['aeskey'] === 'string' ? payload['aeskey'] : null
      const mediaAesKey = typeof media['aes_key'] === 'string' ? media['aes_key'] : null
      if ((itemType === FILE_ITEM_TYPE || itemType === VIDEO_ITEM_TYPE) && !mediaAesKey?.trim()) {
        continue
      }

      const declaredFilename =
        itemType === FILE_ITEM_TYPE && typeof payload['file_name'] === 'string'
          ? payload['file_name'].trim()
          : ''
      const basename =
        itemType === IMAGE_ITEM_TYPE
          ? `weixin-image-${msgId}`
          : itemType === VIDEO_ITEM_TYPE
            ? `weixin-video-${msgId}`
            : `weixin-file-${msgId}`
      // What the notice calls the item, like Python's `ref.filename`.
      const label = declaredFilename || basename
      const url = fullUrl
        ? fullUrl
        : `${DEFAULT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`

      try {
        const res = await this.fetchImpl(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        })
        if (!res.ok) {
          throw new Error(`Weixin CDN download HTTP ${res.status}`)
        }
        const declaredLen = Number(res.headers.get('content-length') ?? '')
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          throw new WeixinMediaTooLargeError(declaredLen, maxBytes)
        }
        const rawBuf = Buffer.from(await res.arrayBuffer())
        if (rawBuf.byteLength > maxBytes) {
          throw new WeixinMediaTooLargeError(rawBuf.byteLength, maxBytes)
        }

        const key = resolveWeixinMediaKey(aeskeyHex, mediaAesKey)
        const buf = key ? decryptWeixinMedia(rawBuf, key) : rawBuf
        const fallbackExt =
          itemType === IMAGE_ITEM_TYPE ? 'jpg' : itemType === VIDEO_ITEM_TYPE ? 'mp4' : 'bin'
        const fallbackMime =
          itemType === IMAGE_ITEM_TYPE
            ? 'image/jpeg'
            : itemType === VIDEO_ITEM_TYPE
              ? 'video/mp4'
              : 'application/octet-stream'

        const { filename, mediaType } = this.ctx().attachments.resolveMeta({
          buffer: buf,
          preferredFilename: declaredFilename || null,
          contentDisposition: res.headers.get('content-disposition'),
          contentType: res.headers.get('content-type'),
          fallbackBasename: basename,
          fallbackExt,
          fallbackMime,
        })
        attachments.push(
          this.ctx().attachments.saveInbound({
            // Attachments belong to the data directory, not to the state directory.
            dataDir: this.attachmentsDir,
            buffer: buf,
            filename,
            mediaType,
          }),
        )
      } catch (err) {
        // Stopping is not a download failure: the batch is fetched again on the next start.
        if (signal.aborted) throw err
        if (err instanceof WeixinMediaTooLargeError) {
          notices.push(
            tr('channel.weixin.attachment_skipped', {
              filename: label,
              size: formatByteSize(err.size),
              limit: formatByteSize(err.limit),
            }),
          )
        } else {
          log.warn(
            tr('channel.weixin.download_failed', { account, filename: label, error: '' }),
            err,
          )
          notices.push(tr('channel.weixin.attachment_unavailable', { filename: label }))
        }
      }
    }
    return { attachments, notices }
  }

  /**
   * Long poll of one account (Python `_run_connection` + `_poll_connection`).
   *
   * The cursor moves only after every message of a batch was delivered. When
   * delivering one throws, the batch is fetched again from the old cursor
   * after the retry pause, so the rest of the batch is never lost. Each
   * failure streak is logged once and its end is logged as a recovery.
   */
  private async runAccountPoller(conn: WeixinConnectionRecord, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.pollAccountOnce(conn, signal)
        if (this.pollingDegraded.delete(conn.bot_instance_id)) {
          log.info(tr('channel.weixin.poll_recovered', { account: conn.bot_instance_id }))
          this.publishHealth()
        }
      } catch (err) {
        if (signal.aborted) break
        const firstFailure = !this.pollingDegraded.has(conn.bot_instance_id)
        this.pollingDegraded.add(conn.bot_instance_id)
        // The first failure of a streak is a warning; the repeats only reach the
        // file (Python `_run_connection`).
        const failed = tr('channel.weixin.poll_failed', {
          account: conn.bot_instance_id,
          error: '',
        })
        if (firstFailure) {
          log.warn(failed, err)
          this.publishHealth(describeError(err))
        } else {
          log.debug(failed, err)
        }
        await this.pauseBeforeRetry(signal)
      }
    }
  }

  private async pollAccountOnce(conn: WeixinConnectionRecord, signal: AbortSignal): Promise<void> {
    const st = this.getState(conn.bot_instance_id)
    const previousCursor = st.cursor
    const res = await this.fetchImpl(`${conn.base_url}/ilink/bot/getupdates`, {
      method: 'POST',
      headers: authHeaders(conn.token),
      body: JSON.stringify({
        get_updates_buf: st.cursor,
        base_info: baseInfo(),
      }),
      signal,
    })
    if (!res.ok) {
      throw new Error(`Weixin getupdates HTTP ${res.status}`)
    }
    const data = (await res.json()) as {
      ret?: number
      errcode?: number | string
      errmsg?: string
      get_updates_buf?: string
      msgs?: Array<Record<string, unknown>>
    }
    const ret = data.ret
    if (ret !== undefined && ret !== null && ret !== 0) {
      throw new Error(
        `Weixin getupdates ret=${String(ret)} errcode=${String(data.errcode ?? '')} errmsg=${String(data.errmsg ?? '')}`,
      )
    }
    const msgs = Array.isArray(data.msgs) ? data.msgs : []
    for (const msg of msgs) {
      if (msg && typeof msg === 'object') {
        await this.publishMessage(conn, st, msg, signal)
      }
    }
    // Only now, with the whole batch delivered, does the cursor move.
    if (typeof data.get_updates_buf === 'string') {
      st.cursor = data.get_updates_buf
    }
    if (st.cursor !== previousCursor || this.dirtyAccounts.has(conn.bot_instance_id)) {
      this.dirtyAccounts.delete(conn.bot_instance_id)
      this.saveStates()
    }
  }

  /** Deliver one polled message (Python `_publish_message`). */
  private async publishMessage(
    conn: WeixinConnectionRecord,
    st: WeixinAccountState,
    msg: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const msgType = Number(msg['message_type'] ?? MESSAGE_TYPE_USER)
    if (msgType !== MESSAGE_TYPE_USER) return
    const fromUserId = String(msg['from_user_id'] ?? '').trim()
    if (!fromUserId) return
    const participantId = `weixin:${conn.bot_instance_id}`
    const ctxTok = String(msg['context_token'] ?? '').trim()

    // The inbound policy runs before any context token is remembered, so a
    // denied sender leaves no trace.
    if (!this.ctx().access.allows('inbound', participantId, this.name)) {
      await this.rejectInbound(conn, participantId, fromUserId, ctxTok)
      return
    }
    if (ctxTok) {
      st.context_tokens[fromUserId] = ctxTok
      this.dirtyAccounts.add(conn.bot_instance_id)
    }
    this.ctx().activity.recordReceived(participantId)
    const inboundHandler = this.onInbound
    if (!inboundHandler) {
      log.warn(tr('channel.weixin.inbound_unhandled'))
      return
    }

    const content = extractMessageText(msg)
    const collected = await this.collectInboundAttachments(msg, signal, conn.bot_instance_id)
    // A media item that did not arrive is explained in the text.
    const text = collected.notices.reduce((acc, notice) => `${acc}\n${notice}`, content)
    try {
      await inboundHandler({
        channel: this.name,
        participant_id: participantId,
        // The 1:1 session id: the human lives at session granularity.
        conversation_id: String(msg['session_id'] ?? '').trim() || null,
        content: text,
        ...(collected.attachments.length > 0 ? { attachments: collected.attachments } : {}),
        metadata: {
          from_user_id: fromUserId,
          bot_instance_id: conn.bot_instance_id,
          ...(ctxTok ? { context_token: ctxTok } : {}),
        },
      })
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) {
        await this.rejectInbound(conn, participantId, fromUserId, ctxTok, {
          recordInbound: false,
        })
        return
      }
      throw err
    }
  }

  /** Wait out the retry pause, returning early when the account poller is stopped. */
  private pauseBeforeRetry(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, this.retryMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Answer a policy-rejected sender with the localized notice (Python `_publish_message`). */
  private async rejectInbound(
    conn: WeixinConnectionRecord,
    participantId: string,
    userId: string,
    contextToken: string,
    options: { recordInbound?: boolean } = {},
  ): Promise<void> {
    const traffic = this.ctx().traffic
    if (options.recordInbound !== false) {
      traffic.record({
        direction: 'inbound',
        participant_id: participantId,
        status: 'denied',
        source: this.name,
        reason: 'policy',
      })
      log.info(
        trCore('channel.access.inbound_denied', { channel: this.name, participant: participantId }),
      )
    }
    try {
      await this.sendItem(
        conn,
        userId,
        {
          type: TEXT_ITEM_TYPE,
          text_item: { text: trCore('channel.access.inbound_denied_reply') },
        },
        contextToken || undefined,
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
        trCore('channel.access.inbound_denied_reply_failed', {
          channel: this.name,
          participant: participantId,
          error: '',
        }),
        error,
      )
    }
  }

  private async sendItem(
    conn: WeixinConnectionRecord,
    userId: string,
    item: Record<string, unknown>,
    contextToken?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const payload = {
      msg: {
        from_user_id: '',
        to_user_id: userId,
        client_id: `coworker-${randomBytes(12).toString('hex')}`,
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        item_list: [item],
        context_token: contextToken ?? null,
      },
      base_info: baseInfo(),
    }
    const timeoutSignal = AbortSignal.timeout(Math.max(1, this.uploadTimeoutSeconds) * 1000)
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let res: Response
    try {
      res = await this.fetchImpl(`${conn.base_url}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: authHeaders(conn.token),
        body: JSON.stringify(payload),
        signal: reqSignal,
      })
    } catch {
      log.warn(tr('channel.weixin.delivery_transport_failed'))
      throw new WeixinDeliveryError(tr('channel.weixin.delivery_failed'))
    }
    if (!res.ok) {
      log.warn(tr('channel.weixin.delivery_http_failed', { status: res.status }))
      throw new WeixinDeliveryError(tr('channel.weixin.delivery_failed'))
    }
    const data = (await res.json().catch(() => ({}))) as { ret?: number }
    if (data.ret !== undefined && data.ret !== null && data.ret !== 0) {
      log.warn(tr('channel.weixin.send_rejected', { ret: data.ret }))
      throw new WeixinDeliveryError(tr('channel.weixin.send_rejected', { ret: data.ret }))
    }
  }

  private prepareUpload(attachment: Record<string, unknown>): PreparedWeixinUpload {
    const declared = String(attachment['type'] ?? 'file').trim() || 'file'
    if (declared !== 'image' && declared !== 'file') {
      throw new AttachmentValidationError(
        tr('channel.weixin.attachment_type_invalid', { type: declared }),
      )
    }
    const rawPath = String(attachment['path'] ?? '').trim()
    if (!rawPath) {
      throw new AttachmentValidationError(tr('channel.weixin.attachment_path_required'))
    }
    const absPath = this.resolveOutboundPath(rawPath)
    if (!absPath || !existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new AttachmentValidationError(
        tr('channel.weixin.attachment_missing', { path: rawPath }),
      )
    }
    const limit = this.maxUploadMb * 1024 * 1024
    const declaredSize = statSync(absPath).size
    if (declaredSize > limit) {
      throw new AttachmentValidationError(
        tr('channel.weixin.attachment_too_large', {
          filename: path.basename(absPath),
          size: declaredSize,
          limit,
        }),
      )
    }
    const rawFilename = String(attachment['filename'] ?? '').trim()
    const filename = this.resolveFilename(rawFilename || path.basename(absPath))
    const mediaType = String(attachment['media_type'] ?? '')
      .trim()
      .toLowerCase()
    return { absPath, filename, declared, mediaType }
  }

  private async resolveUploadUrl(
    conn: WeixinConnectionRecord,
    params: {
      userId: string
      mediaType: number
      filekey: string
      rawsize: number
      rawfilemd5: string
      filesize: number
      aeskeyHex: string
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const timeoutSignal = AbortSignal.timeout(15_000)
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let res: Response
    try {
      res = await this.fetchImpl(`${conn.base_url}/ilink/bot/getuploadurl`, {
        method: 'POST',
        headers: authHeaders(conn.token),
        body: JSON.stringify({
          filekey: params.filekey,
          media_type: params.mediaType,
          to_user_id: params.userId,
          rawsize: params.rawsize,
          rawfilemd5: params.rawfilemd5,
          filesize: params.filesize,
          no_need_thumb: true,
          aeskey: params.aeskeyHex,
          base_info: baseInfo(),
        }),
        signal: reqSignal,
      })
    } catch {
      log.warn(tr('channel.weixin.upload_transport_failed', { attempt: 1 }))
      throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
    }
    if (!res.ok) {
      log.warn(tr('channel.weixin.upload_attempt_failed', { attempt: 1, status: res.status }))
      throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
    }
    const data = (await res.json().catch(() => ({}))) as {
      upload_full_url?: string
      upload_param?: string
      ret?: number
    }
    const uploadFullUrl = String(data.upload_full_url ?? '').trim()
    if (uploadFullUrl) return uploadFullUrl
    const uploadParam = String(data.upload_param ?? '').trim()
    if (uploadParam) {
      return `${DEFAULT_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`
    }
    log.warn(tr('channel.weixin.upload_url_missing_log', { ret: data.ret ?? '' }))
    throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
  }

  private async uploadCiphertext(
    url: string,
    ciphertext: Buffer,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      let res: Response
      try {
        res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(ciphertext.byteLength),
          },
          body: new Uint8Array(ciphertext),
          signal: reqSignal,
        })
      } catch {
        log.warn(tr('channel.weixin.upload_transport_failed', { attempt }))
        if (attempt === UPLOAD_ATTEMPTS) {
          throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
        }
        continue
      }
      await res.arrayBuffer().catch(() => {})
      if (res.status >= 400 && res.status < 500) {
        log.warn(tr('channel.weixin.upload_attempt_failed', { attempt, status: res.status }))
        throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
      }
      if (res.status !== 200) {
        log.warn(tr('channel.weixin.upload_attempt_failed', { attempt, status: res.status }))
        continue
      }
      const downloadParam = String(res.headers.get('x-encrypted-param') ?? '').trim()
      if (downloadParam) return downloadParam
      log.warn(tr('channel.weixin.upload_attempt_failed', { attempt, status: res.status }))
    }
    throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
  }

  private async uploadPreparedAttachment(
    conn: WeixinConnectionRecord,
    userId: string,
    contextToken: string | undefined,
    item: PreparedWeixinUpload,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const limit = this.maxUploadMb * 1024 * 1024
    const plaintext = readFileSync(item.absPath)
    const rawsize = plaintext.byteLength
    if (rawsize > limit) {
      throw new AttachmentValidationError(
        tr('channel.weixin.attachment_too_large', {
          filename: path.basename(item.absPath),
          size: rawsize,
          limit,
        }),
      )
    }
    const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
    const ext = path.extname(item.filename).toLowerCase()
    const effectiveMime = item.mediaType || this.ctx().attachments.extToMime[ext] || ''
    const kind: 'image' | 'video' | 'file' = effectiveMime.startsWith('video/')
      ? 'video'
      : item.declared === 'image' || effectiveMime.startsWith('image/')
        ? 'image'
        : 'file'
    const ciphertextSize = aesEcbPaddedSize(rawsize)
    const key = randomBytes(16)
    const filekey = randomBytes(16).toString('hex')
    const uploadUrl = await this.resolveUploadUrl(
      conn,
      {
        userId,
        mediaType: UPLOAD_MEDIA_TYPES[kind],
        filekey,
        rawsize,
        rawfilemd5,
        filesize: ciphertextSize,
        aeskeyHex: key.toString('hex'),
      },
      signal,
    )
    const ciphertext = encryptWeixinMedia(plaintext, key)
    if (ciphertext.byteLength !== ciphertextSize) {
      throw new WeixinDeliveryError(tr('channel.weixin.upload_failed'))
    }
    const downloadParam = await this.uploadCiphertext(uploadUrl, ciphertext, timeoutMs, signal)
    const media = {
      encrypt_query_param: downloadParam,
      aes_key: encodeWeixinOutboundAesKey(key),
      encrypt_type: 1,
    }
    const outboundItem: Record<string, unknown> =
      kind === 'image'
        ? { type: IMAGE_ITEM_TYPE, image_item: { media, mid_size: ciphertextSize } }
        : kind === 'video'
          ? { type: VIDEO_ITEM_TYPE, video_item: { media, video_size: ciphertextSize } }
          : {
              type: FILE_ITEM_TYPE,
              file_item: { media, file_name: item.filename, len: String(rawsize) },
            }
    await this.sendItem(conn, userId, outboundItem, contextToken, signal)
  }

  private safeWeixinError(error: unknown): string {
    if (error instanceof WeixinDeliveryError) return error.message
    if (error instanceof AttachmentValidationError && !error.message.includes('://')) {
      return error.message
    }
    return this.context?.uploads.safeError(error) ?? describeSendError(error)
  }

  /**
   * Deliver text now and upload attachments in the background (Python
   * `WeixinChannel.send`). A failed send is reported with the localized
   * `weixin_failed` text and its reason; control actions answer for themselves.
   */
  async send(message: OutboundChannelMessage): Promise<string> {
    if (message.participant_id === WEIXIN_CONTROL_PARTICIPANT_ID) {
      return this.deliver(message)
    }
    if (!message.content.trim() && (message.attachments ?? []).length === 0) {
      throw new Error(trCore('tool_result.communicate.message_empty'))
    }
    try {
      return await this.deliver(message)
    } catch (err) {
      if (err instanceof ChannelDeliveryError) throw err
      throw new ChannelDeliveryError(
        tr('tool_result.communicate.weixin_failed', { error: describeSendError(err) }),
      )
    }
  }

  /** The delivery itself; `send` wraps whatever this throws. */
  private async deliver(message: OutboundChannelMessage): Promise<string> {
    if (message.participant_id === WEIXIN_CONTROL_PARTICIPANT_ID) {
      const result = await this.control(message.extra)
      if (result.isError) throw new Error(result.content)
      return result.content
    }
    if (!this.enabled) {
      throw new Error(tr('channel.weixin.disabled'))
    }
    const attachments = message.attachments ?? []
    if (!message.content.trim() && attachments.length === 0) {
      throw new Error(trCore('tool_result.communicate.message_empty'))
    }
    const botId = message.participant_id.replace(/^weixin:/, '')
    const conn = this.connections.get(botId)
    if (!conn || !conn.token) {
      throw new Error(tr('channel.weixin.connection_missing', { instance: botId }))
    }
    const st = this.getState(conn.bot_instance_id)
    // Without a configured recipient, a single known user is unambiguous; several are not.
    const userId = conn.weixin_user_id || onlyUserId(st)
    if (!userId) {
      throw new Error(`Weixin recipient is unavailable: ${conn.bot_instance_id}`)
    }
    const contextToken = st.context_tokens[userId] || undefined

    let textSent = false
    if (message.content.trim()) {
      await this.sendItem(
        conn,
        userId,
        { type: TEXT_ITEM_TYPE, text_item: { text: message.content } },
        contextToken,
      )
      textSent = true
      this.context?.activity.recordSent(message.participant_id)
    }

    if (attachments.length > 0) {
      const prepared: PreparedWeixinUpload[] = []
      const rejected: Array<[string, string]> = []
      for (const att of attachments) {
        if (!att || typeof att !== 'object') {
          rejected.push(['attachment', tr('channel.weixin.upload_failed')])
          continue
        }
        try {
          prepared.push(this.prepareUpload(att))
        } catch (err) {
          rejected.push([attachmentDisplayName(att), this.safeWeixinError(err)])
        }
      }

      if (prepared.length > 0) {
        const timeoutMs = Math.max(1, this.uploadTimeoutSeconds) * 1000
        const label = tr('channel.upload.label_weixin')
        const participantId = message.participant_id
        const conversationId = message.conversation_id ?? null
        const uploads = this.uploads ?? (this.uploads = this.ctx().uploads.createTracker())
        uploads.schedule(async (trackerSignal) => {
          for (const item of prepared) {
            if (trackerSignal.aborted) return
            let notice: string
            try {
              await this.uploadPreparedAttachment(
                conn,
                userId,
                contextToken,
                item,
                timeoutMs,
                trackerSignal,
              )
              this.ctx().activity.recordSent(participantId)
              notice = trCore('channel.upload.succeeded_notice', { filename: item.filename })
            } catch (err) {
              if (trackerSignal.aborted) return
              notice = trCore('channel.upload.failed_notice', {
                filename: item.filename,
                error: this.safeWeixinError(err),
              })
              try {
                await this.sendItem(
                  conn,
                  userId,
                  { type: TEXT_ITEM_TYPE, text_item: { text: notice } },
                  contextToken,
                  trackerSignal,
                )
                this.ctx().activity.recordSent(participantId)
              } catch (deliveryErr) {
                const errorType =
                  deliveryErr instanceof Error ? deliveryErr.name || 'Error' : typeof deliveryErr
                log.warn(trCore('channel.upload.status_delivery_failed', { error_type: errorType }))
              }
            }
            await this.ctx().uploads.pushStatus({
              channel: this.name,
              participantId,
              conversationId,
              notice,
              label,
            })
          }
        })
      }

      const outcome = this.formatToolResult({
        participant: message.participant_id,
        textSent,
        started: prepared.map((p) => p.filename),
        rejected,
        sentKey: 'tool_result.communicate.weixin_sent',
        failedKey: 'tool_result.communicate.weixin_failed',
      })
      if (outcome.isError) {
        throw new ChannelDeliveryError(outcome.content)
      }
      return outcome.content
    }

    return tr('tool_result.communicate.weixin_sent', { participant: message.participant_id })
  }

  // ---- `weixin:control` connection actions (Python `WeixinChannel._control`) ----

  private async control(extra?: Record<string, unknown>): Promise<ControlResult> {
    const action = String(extra?.['action'] ?? '').trim()
    switch (action) {
      case 'connect':
        return this.controlConnect()
      case 'status':
        return this.controlStatus()
      case 'verify':
        return this.controlVerify(extra ?? {})
      case 'remove':
        return this.controlRemove(extra ?? {})
      default:
        return controlError(tr('tool_result.communicate.weixin_control_action', { action }))
    }
  }

  private async controlConnect(): Promise<ControlResult> {
    let login: WeixinPairingSnapshot
    try {
      login = await this.startPairing()
    } catch (error) {
      return controlError(
        tr('tool_result.communicate.weixin_control_failed', { error: describeError(error) }),
      )
    }
    return {
      isError: false,
      content: tr('tool_result.communicate.weixin_control_started', {
        session: login.session_id,
        path: login.qrcode_path,
        status: login.status,
      }),
    }
  }

  private controlStatus(): ControlResult {
    const result = this.pairing ? this.formatPairing(this.pairing) : null
    if (!result) {
      return controlError(tr('tool_result.communicate.weixin_control_no_pairing'))
    }
    if (result.participant_id) {
      return {
        isError: false,
        content: tr('tool_result.communicate.weixin_control_confirmed', {
          session: result.session_id,
          participant: result.participant_id,
        }),
      }
    }
    return {
      isError: false,
      content: tr('tool_result.communicate.weixin_control_status', {
        session: result.session_id,
        status: result.status,
      }),
    }
  }

  private async controlVerify(extra: Record<string, unknown>): Promise<ControlResult> {
    const sessionId = String(extra['session_id'] ?? '').trim()
    if (!sessionId) {
      return controlError(tr('tool_result.communicate.weixin_control_session'))
    }
    const verifyCode = String(extra['verify_code'] ?? '').trim()
    if (!verifyCode) {
      return controlError(tr('tool_result.communicate.weixin_control_verify_code'))
    }
    try {
      const result = await this.pollPairingOnce(sessionId, verifyCode)
      return {
        isError: false,
        content: tr('tool_result.communicate.weixin_control_status', {
          session: sessionId,
          status: result.status,
        }),
      }
    } catch (error) {
      return controlError(
        tr('tool_result.communicate.weixin_control_failed', { error: describeError(error) }),
      )
    }
  }

  private async controlRemove(extra: Record<string, unknown>): Promise<ControlResult> {
    const botInstanceId = String(extra['bot_instance_id'] ?? '').trim()
    if (!botInstanceId) {
      return controlError(tr('tool_result.communicate.weixin_control_instance'))
    }
    if (extra['confirm'] !== true) {
      return controlError(
        tr('tool_result.communicate.weixin_control_confirm_remove', { instance: botInstanceId }),
      )
    }
    let removed: boolean
    try {
      removed = await this.removeConnection(botInstanceId)
    } catch (error) {
      return controlError(
        tr('tool_result.communicate.weixin_control_failed', { error: describeError(error) }),
      )
    }
    if (!removed) {
      return controlError(
        tr('tool_result.communicate.weixin_control_unknown_instance', {
          instance: botInstanceId,
        }),
      )
    }
    return {
      isError: false,
      content: tr('tool_result.communicate.weixin_control_removed', {
        instance: botInstanceId,
      }),
    }
  }

  /** Delete a connection's local credentials, stop its poller, and forget its cursor. */
  private async removeConnection(botInstanceId: string): Promise<boolean> {
    const abort = this.accountAborts.get(botInstanceId)
    abort?.abort()
    this.accountAborts.delete(botInstanceId)
    if (!this.connections.delete(botInstanceId)) return false
    this.states.delete(botInstanceId)
    this.pollingDegraded.delete(botInstanceId)
    this.saveConnections()
    this.saveStates()
    this.syncAccountPollers()
    return true
  }

  // ---- Admin Management API (aligned with Python WeixinManagement) ----

  managementSnapshot(): {
    connections: Array<{
      bot_instance_id: string
      display_name: string
      enabled: boolean
      weixin_user_id: string
    }>
    pairing: WeixinPairingSnapshot | null
  } {
    return {
      connections: [...this.connections.values()].map((c) => ({
        bot_instance_id: c.bot_instance_id,
        display_name: c.display_name,
        enabled: c.enabled,
        weixin_user_id: c.weixin_user_id,
      })),
      pairing: this.pairing ? this.formatPairing(this.pairing) : null,
    }
  }

  private formatPairing(s: PairingSession): WeixinPairingSnapshot {
    return {
      session_id: s.sessionId,
      status: s.status,
      qrcode_data_url: s.qrcodeDataUrl,
      qrcode_content: s.qrcodeContent,
      qrcode_path: s.qrcodePath,
      ...(s.participantId ? { participant_id: s.participantId } : {}),
      ...(s.botInstanceId ? { bot_instance_id: s.botInstanceId } : {}),
      ...(s.weixinUserId ? { weixin_user_id: s.weixinUserId } : {}),
    }
  }

  private cancelPairing(): void {
    if (this.pairingAbort) {
      this.pairingAbort.abort()
      this.pairingAbort = null
    }
  }

  async executeManagementCommand(
    command: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (command === 'start_pairing') {
      return (await this.startPairing()) as unknown as Record<string, unknown>
    }
    if (command === 'verify_pairing') {
      const sessionId = String(payload['session_id'] ?? '').trim()
      const verifyCode = String(payload['verify_code'] ?? '').trim()
      if (!sessionId)
        throw new Error(trCore('channel.management.field_required', { field: 'session_id' }))
      if (!verifyCode) throw new Error(tr('channel.weixin.verify_code_required'))
      return (await this.pollPairingOnce(sessionId, verifyCode)) as unknown as Record<
        string,
        unknown
      >
    }
    if (command === 'update_connection') {
      const botId = String(payload['bot_instance_id'] ?? '').trim()
      if (!botId)
        throw new Error(trCore('channel.management.field_required', { field: 'bot_instance_id' }))
      const conn = this.connections.get(botId)
      if (!conn) throw new Error(tr('channel.weixin.connection_missing', { instance: botId }))
      if (payload['display_name'] !== undefined && payload['display_name'] !== null) {
        conn.display_name = String(payload['display_name'])
      }
      if (typeof payload['enabled'] === 'boolean') {
        conn.enabled = payload['enabled']
      }
      this.saveConnections()
      this.syncAccountPollers()
      return { updated: true }
    }
    if (command === 'remove_connection') {
      const botId = String(payload['bot_instance_id'] ?? '').trim()
      if (!botId)
        throw new Error(trCore('channel.management.field_required', { field: 'bot_instance_id' }))
      if (payload['confirm'] !== true) {
        throw new Error(tr('channel.weixin.remove_confirm', { instance: botId }))
      }
      if (!(await this.removeConnection(botId))) {
        throw new Error(tr('channel.weixin.connection_missing', { instance: botId }))
      }
      return { removed: true }
    }
    throw new Error(trCore('channel.management.command_unknown', { command }))
  }

  async startPairing(): Promise<WeixinPairingSnapshot> {
    if (!this.enabled) {
      throw new Error(tr('channel.weixin.disabled'))
    }
    this.cancelPairing()
    const localTokens = [...this.connections.values()]
      .map((c) => c.token)
      .filter(Boolean)
      .slice(-10)
    const res = await this.fetchImpl(
      `${DEFAULT_BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=${DEFAULT_BOT_TYPE}`,
      {
        method: 'POST',
        headers: {
          ...commonHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ local_token_list: localTokens }),
      },
    )
    if (!res.ok) {
      throw new Error(`Weixin get_bot_qrcode HTTP ${res.status}`)
    }
    const data = (await res.json()) as {
      qrcode?: string
      qrcode_img_content?: string
    }
    const qrcode = String(data.qrcode ?? '').trim()
    const qrContent = String(data.qrcode_img_content ?? '').trim()
    if (!qrcode || !qrContent) {
      throw new Error('Weixin login response did not include a QR code')
    }
    const sessionId = randomUUID()
    // The QR code is handed to the model as a file so it can be sent as an
    // image; images of earlier sessions are not needed any more.
    const memoryDir = path.dirname(this.statePath)
    mkdirSync(memoryDir, { recursive: true })
    for (const name of readdirSync(memoryDir)) {
      if (name.startsWith(PAIRING_IMAGE_PREFIX) && name.endsWith('.png')) {
        rmSync(path.join(memoryDir, name), { force: true })
      }
    }
    const qrcodePath = path.join(memoryDir, `${PAIRING_IMAGE_PREFIX}${sessionId}.png`)
    const png = await renderWeixinLoginQr(qrContent)
    if (this.stopped || !this.enabled) {
      throw new Error(tr('channel.weixin.disabled'))
    }
    writeFileSync(qrcodePath, png)
    const session: PairingSession = {
      sessionId,
      qrcode,
      qrcodeContent: qrContent,
      baseUrl: DEFAULT_BASE_URL,
      qrcodeDataUrl: `data:image/png;base64,${png.toString('base64')}`,
      qrcodePath,
      status: 'wait',
    }
    this.pairing = session
    const ac = new AbortController()
    this.pairingAbort = ac
    const task = this.watchPairing(session.sessionId, ac.signal)
      .catch(() => {})
      .finally(() => {
        if (this.pairingTask === task) this.pairingTask = null
      })
    this.pairingTask = task
    return this.formatPairing(session)
  }

  private async watchPairing(sessionId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.stopped && this.pairing?.sessionId === sessionId) {
      if (TERMINAL_PAIRING_STATUSES.has(this.pairing.status)) break
      try {
        await this.pollPairingOnce(sessionId, '', signal)
      } catch (err) {
        if (signal.aborted || this.stopped) break
        log.debug(tr('channel.weixin.pairing_poll_failed', { session: sessionId, error: '' }), err)
      }
      if (
        signal.aborted ||
        this.stopped ||
        !this.pairing ||
        TERMINAL_PAIRING_STATUSES.has(this.pairing.status)
      ) {
        break
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, PAIRING_POLL_MS)
        timer.unref?.()
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  private async pollPairingOnce(
    sessionId: string,
    verifyCode = '',
    signal?: AbortSignal,
  ): Promise<WeixinPairingSnapshot> {
    const session = this.pairing
    if (!session || session.sessionId !== sessionId) {
      throw new Error(tr('channel.weixin.pairing_unavailable'))
    }
    let endpoint = `${session.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`
    if (verifyCode) {
      endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
    }
    const res = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: commonHeaders(),
      signal,
    })
    if (!res.ok) {
      throw new Error(`Weixin get_qrcode_status HTTP ${res.status}`)
    }
    const data = (await res.json()) as {
      status?: string
      redirect_host?: string
      ilink_bot_id?: string
      bot_token?: string
      baseurl?: string
      ilink_user_id?: string
    }
    const status = String(data.status || 'wait')
    session.status = status
    if (status === 'scaned_but_redirect' && data.redirect_host) {
      const host = String(data.redirect_host)
        .replace(/^https?:\/\//, '')
        .replace(/\/+$/, '')
      if (host) session.baseUrl = `https://${host}`
    }
    if (status === 'confirmed' && data.ilink_bot_id && data.bot_token) {
      const record: WeixinConnectionRecord = {
        bot_instance_id: String(data.ilink_bot_id).trim(),
        token: String(data.bot_token).trim(),
        base_url: String(data.baseurl || session.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
        weixin_user_id: String(data.ilink_user_id || '').trim(),
        display_name: '',
        enabled: true,
      }
      this.connections.set(record.bot_instance_id, record)
      this.saveConnections()
      this.syncAccountPollers()
      session.participantId = `weixin:${record.bot_instance_id}`
      session.botInstanceId = record.bot_instance_id
      session.weixinUserId = record.weixin_user_id
    }
    return this.formatPairing(session)
  }
}
