import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr, type ConnectionSummary, type IncomingAttachment } from '@coworker/core'
import { resolveAttachmentMeta, saveInboundAttachment } from './attachments.js'
import { renderQrSvgDataUrl } from './qrSvg.js'
import { decryptWeixinMedia, resolveWeixinMediaKey } from './weixinMedia.js'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
const DEFAULT_BOT_TYPE = '3'
const CHANNEL_VERSION = '0.4.9'
const CLIENT_VERSION = (0 << 16) | (4 << 8) | 9
const MESSAGE_TYPE_USER = 1
const MESSAGE_TYPE_BOT = 2
const MESSAGE_STATE_FINISH = 2
const TEXT_ITEM_TYPE = 1
const IMAGE_ITEM_TYPE = 2
const VOICE_ITEM_TYPE = 3
const FILE_ITEM_TYPE = 4
const VIDEO_ITEM_TYPE = 5
const PAIRING_POLL_MS = 900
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

export interface WeixinPairingSnapshot {
  session_id: string
  status: string
  qrcode_data_url: string
  participant_id?: string
  bot_instance_id?: string
  weixin_user_id?: string
}

interface PairingSession {
  sessionId: string
  qrcode: string
  baseUrl: string
  qrcodeDataUrl: string
  status: string
  participantId?: string
  botInstanceId?: string
  weixinUserId?: string
}

export interface WeixinManagerOptions {
  dataDir: string
  enabled?: boolean
  maxDownloadMb?: number
  maxUploadMb?: number
  uploadTimeoutSeconds?: number
  fetchImpl?: typeof fetch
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
export class WeixinChannelManager implements ChannelAdapter {
  readonly name = 'weixin'
  readonly participantPrefix = 'weixin:'

  private readonly connectionsPath: string
  private readonly statePath: string
  private readonly fetchImpl: typeof fetch
  private enabled: boolean
  private maxDownloadMb: number
  private maxUploadMb: number
  private uploadTimeoutSeconds: number
  private connections = new Map<string, WeixinConnectionRecord>()
  private states = new Map<string, WeixinAccountState>()
  private lastSentAt = new Map<string, string>()
  private lastReceivedAt = new Map<string, string>()

  private onInbound: InboundHandler | null = null
  private accountAborts = new Map<string, AbortController>()
  private pairing: PairingSession | null = null
  private pairingAbort: AbortController | null = null

  constructor(options: WeixinManagerOptions) {
    const memoryDir = path.join(path.resolve(options.dataDir), 'memory')
    this.connectionsPath = path.join(memoryDir, 'weixin_connections.json')
    this.statePath = path.join(memoryDir, 'weixin_state.json')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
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
    this.loadStates()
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
    } catch {
      // ignore corrupted file
    }
  }

  private saveConnections(): void {
    mkdirSync(path.dirname(this.connectionsPath), { recursive: true })
    writeFileSync(
      this.connectionsPath,
      JSON.stringify({ connections: [...this.connections.values()] }, null, 2),
      'utf8',
    )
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
    } catch {
      // ignore corrupted file
    }
  }

  private saveStates(): void {
    mkdirSync(path.dirname(this.statePath), { recursive: true })
    const out: Record<string, WeixinAccountState> = {}
    for (const [id, st] of this.states.entries()) {
      out[id] = st
    }
    writeFileSync(this.statePath, JSON.stringify({ connections: out }, null, 2), 'utf8')
  }

  private getState(botInstanceId: string): WeixinAccountState {
    let st = this.states.get(botInstanceId)
    if (!st) {
      st = { cursor: '', context_tokens: {} }
      this.states.set(botInstanceId, st)
    }
    return st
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

  resolveParticipant(participantId: string): string | null {
    if (this.connections.has(participantId)) {
      return `weixin:${participantId}`
    }
    return null
  }

  recordReceived(participantId: string): void {
    this.lastReceivedAt.set(participantId, new Date().toISOString())
  }

  listConnections(): ConnectionSummary[] {
    return [...this.connections.values()].map((c) => {
      const pid = `weixin:${c.bot_instance_id}`
      return {
        participant_id: pid,
        channel: this.name,
        kind: 'weixin:direct',
        display_name: c.display_name || c.weixin_user_id || c.bot_instance_id,
        active: this.enabled && c.enabled && this.accountAborts.has(c.bot_instance_id),
        last_sent_at: this.lastSentAt.get(pid) ?? null,
        last_received_at: this.lastReceivedAt.get(pid) ?? null,
      }
    })
  }

  status(): ChannelStatusSnapshot {
    const activeCount = this.accountAborts.size
    return {
      name: this.name,
      running: this.enabled && activeCount > 0,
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

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    this.onInbound = onInbound
    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    this.syncAccountPollers()
  }

  async stop(): Promise<void> {
    this.cancelPairing()
    for (const ac of this.accountAborts.values()) {
      ac.abort()
    }
    this.accountAborts.clear()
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
    this.syncAccountPollers()
  }

  private syncAccountPollers(): void {
    for (const ac of this.accountAborts.values()) {
      ac.abort()
    }
    this.accountAborts.clear()
    if (!this.enabled || !this.onInbound) return
    for (const conn of this.connections.values()) {
      if (!conn.enabled || !conn.token) continue
      const ac = new AbortController()
      this.accountAborts.set(conn.bot_instance_id, ac)
      void this.runAccountPoller(conn, ac.signal)
    }
  }

  private async collectInboundAttachments(
    msg: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<IncomingAttachment[]> {
    const items = Array.isArray(msg['item_list']) ? msg['item_list'] : []
    const out: IncomingAttachment[] = []
    const maxBytes = this.maxDownloadMb * 1024 * 1024
    const timeoutMs = Math.max(10_000, this.uploadTimeoutSeconds * 1000)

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

      const url = fullUrl
        ? fullUrl
        : `${DEFAULT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`

      try {
        const res = await this.fetchImpl(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        })
        if (!res.ok) continue
        const declaredLen = Number(res.headers.get('content-length') ?? '')
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) continue
        const rawBuf = Buffer.from(await res.arrayBuffer())
        if (rawBuf.byteLength > maxBytes) continue

        const key = resolveWeixinMediaKey(aeskeyHex, mediaAesKey)
        const buf = key ? decryptWeixinMedia(rawBuf, key) : rawBuf
        const msgId = String(msg['message_id'] ?? msg['msg_id'] ?? randomBytes(4).toString('hex'))
        const preferredFilename =
          itemType === FILE_ITEM_TYPE && typeof payload['file_name'] === 'string'
            ? payload['file_name']
            : null
        const fallbackBasename =
          itemType === IMAGE_ITEM_TYPE
            ? `weixin-image-${msgId}`
            : itemType === VIDEO_ITEM_TYPE
              ? `weixin-video-${msgId}`
              : `weixin-file-${msgId}`
        const fallbackExt =
          itemType === IMAGE_ITEM_TYPE ? 'jpg' : itemType === VIDEO_ITEM_TYPE ? 'mp4' : 'bin'
        const fallbackMime =
          itemType === IMAGE_ITEM_TYPE
            ? 'image/jpeg'
            : itemType === VIDEO_ITEM_TYPE
              ? 'video/mp4'
              : 'application/octet-stream'

        const { filename, mediaType } = resolveAttachmentMeta({
          buffer: buf,
          preferredFilename,
          contentDisposition: res.headers.get('content-disposition'),
          contentType: res.headers.get('content-type'),
          fallbackBasename,
          fallbackExt,
          fallbackMime,
        })
        out.push(
          saveInboundAttachment({
            dataDir: path.dirname(path.dirname(this.connectionsPath)),
            buffer: buf,
            filename,
            mediaType,
          }),
        )
      } catch {
        // best-effort attachment download; text still proceeds
      }
    }
    return out
  }

  private async runAccountPoller(
    conn: WeixinConnectionRecord,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        const st = this.getState(conn.bot_instance_id)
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
          await new Promise((r) => setTimeout(r, 3000))
          continue
        }
        const data = (await res.json()) as {
          ret?: number
          get_updates_buf?: string
          msgs?: Array<Record<string, unknown>>
        }
        let stateDirty = false
        if (typeof data.get_updates_buf === 'string' && data.get_updates_buf !== st.cursor) {
          st.cursor = data.get_updates_buf
          stateDirty = true
        }
        const msgs = Array.isArray(data.msgs) ? data.msgs : []
        for (const msg of msgs) {
          const msgType = Number(msg['message_type'] ?? MESSAGE_TYPE_USER)
          if (msgType !== MESSAGE_TYPE_USER) continue
          const fromUserId = String(msg['from_user_id'] ?? '').trim()
          const ctxTok = String(msg['context_token'] ?? '').trim()
          if (fromUserId && ctxTok) {
            st.context_tokens[fromUserId] = ctxTok
            stateDirty = true
          }
          if (fromUserId && !conn.weixin_user_id) {
            conn.weixin_user_id = fromUserId
            this.saveConnections()
          }
          const participantId = `weixin:${conn.bot_instance_id}`
          this.lastReceivedAt.set(participantId, new Date().toISOString())
          const text = extractMessageText(msg)
          const attachments = await this.collectInboundAttachments(msg, signal)
          await this.onInbound?.({
            channel: this.name,
            participant_id: participantId,
            conversation_id: null,
            content: text,
            ...(attachments.length > 0 ? { attachments } : {}),
            metadata: {
              from_user_id: fromUserId,
              bot_instance_id: conn.bot_instance_id,
              ...(ctxTok ? { context_token: ctxTok } : {}),
            },
          })
        }
        if (stateDirty) this.saveStates()
      } catch {
        if (signal.aborted) break
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    if (!this.enabled) {
      throw new Error(tr('channel.weixin.disabled'))
    }
    const botId = message.participant_id.replace(/^weixin:/, '')
    const conn = this.connections.get(botId)
    if (!conn || !conn.token) {
      throw new Error(tr('channel.weixin.connection_missing', { instance: botId }))
    }
    const st = this.getState(conn.bot_instance_id)
    const userId = conn.weixin_user_id || Object.keys(st.context_tokens)[0] || ''
    if (!userId) {
      throw new Error(tr('channel.weixin.delivery_failed'))
    }
    const contextToken = st.context_tokens[userId] || undefined
    const payload = {
      msg: {
        from_user_id: '',
        to_user_id: userId,
        client_id: `coworker-${randomBytes(12).toString('hex')}`,
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        item_list: [{ type: TEXT_ITEM_TYPE, text_item: { text: message.content } }],
        context_token: contextToken ?? null,
      },
      base_info: baseInfo(),
    }
    const res = await this.fetchImpl(`${conn.base_url}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: authHeaders(conn.token),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(1, this.uploadTimeoutSeconds) * 1000),
    })
    if (!res.ok) {
      throw new Error(tr('channel.weixin.delivery_failed'))
    }
    const data = (await res.json().catch(() => ({}))) as { ret?: number }
    if (data.ret !== undefined && data.ret !== null && data.ret !== 0) {
      throw new Error(tr('channel.weixin.send_rejected', { ret: data.ret }))
    }
    this.lastSentAt.set(message.participant_id, new Date().toISOString())
    return tr('tool_result.communicate.weixin_sent', { participant: message.participant_id })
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
      if (!sessionId) throw new Error(tr('channel.management.field_required', { field: 'session_id' }))
      if (!verifyCode) throw new Error(tr('channel.weixin.verify_code_required'))
      return (await this.pollPairingOnce(sessionId, verifyCode)) as unknown as Record<string, unknown>
    }
    if (command === 'update_connection') {
      const botId = String(payload['bot_instance_id'] ?? '').trim()
      if (!botId) throw new Error(tr('channel.management.field_required', { field: 'bot_instance_id' }))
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
      if (!botId) throw new Error(tr('channel.management.field_required', { field: 'bot_instance_id' }))
      if (payload['confirm'] !== true) {
        throw new Error(tr('channel.weixin.remove_confirm', { instance: botId }))
      }
      if (!this.connections.delete(botId)) {
        throw new Error(tr('channel.weixin.connection_missing', { instance: botId }))
      }
      this.saveConnections()
      this.syncAccountPollers()
      return { removed: true }
    }
    throw new Error(tr('channel.management.command_unknown', { command }))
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
    const session: PairingSession = {
      sessionId: randomUUID(),
      qrcode,
      baseUrl: DEFAULT_BASE_URL,
      qrcodeDataUrl: renderQrSvgDataUrl(qrContent),
      status: 'wait',
    }
    this.pairing = session
    const ac = new AbortController()
    this.pairingAbort = ac
    void this.watchPairing(session.sessionId, ac.signal)
    return this.formatPairing(session)
  }

  private async watchPairing(sessionId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.pairing?.sessionId === sessionId) {
      if (TERMINAL_PAIRING_STATUSES.has(this.pairing.status)) break
      try {
        await this.pollPairingOnce(sessionId, '', signal)
      } catch {
        if (signal.aborted) break
      }
      if (!this.pairing || TERMINAL_PAIRING_STATUSES.has(this.pairing.status)) break
      await new Promise((r) => setTimeout(r, PAIRING_POLL_MS))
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
      const host = String(data.redirect_host).replace(/^https?:\/\//, '').replace(/\/+$/, '')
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
