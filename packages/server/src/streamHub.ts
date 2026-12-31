import { getLogger, tr } from '@coworker/core'
import { type ChannelAdapter, type ChannelRuntimeContext } from '@coworker/channel-contracts'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, Server } from 'node:http'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { ChannelAccessDeniedError, type ChannelRegistry } from '@coworker/channels'
import type { DesktopRegistry } from '@coworker/channels'
import {
  ATTACHMENT_EXT_TO_MIME,
  resolveAttachmentMeta,
  resolveOutboundAttachmentPath,
  saveInboundAttachment,
  type ChannelCapabilities,
  type OutboundChannelMessage,
} from '@coworker/channels'
import type {
  CommunicationTokenRegistry,
  ConnectionSummary,
  IncomingAttachment,
} from '@coworker/core'

const log = getLogger('server.streamHub')

export function attentionUpdateMetadata(inspection: {
  owner_id: string
  version: number
  updated_at: string
}): { type: 'attention.updated'; data: { owner_id: string; version: number; updated_at: string } } {
  return {
    type: 'attention.updated',
    data: {
      owner_id: inspection.owner_id,
      version: inspection.version,
      updated_at: inspection.updated_at,
    },
  }
}

const DUPLICATE_CLOSE_CODE = 1008
const ACCESS_DENIED_CLOSE_CODE = 1008
const MAX_STREAM_ATTACHMENT_COUNT = 5
const MAX_STREAM_ATTACHMENT_BYTES = 20 * 1024 * 1024
const DESKTOP_PARTICIPANT_PREFIX = 'coworker-desktop:'
/** Matches uvicorn `ws_ping_interval=60` on the Python runtime. */
const DEFAULT_WS_HEARTBEAT_MS = 60_000
/** RFC 6455 limits a close reason to 123 bytes. */
const WS_CLOSE_REASON_MAX_BYTES = 123

export interface StreamOutboundPayload {
  type: string
  participant_id: string
  conversation_id?: string | null
  content?: string
  /** Alias of `content` kept for clients written against the Python wire format. */
  message?: string
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  /** Who spoke: `main`, `sprite:<id>`, or `bubble:<id>`. */
  actor?: string
  /** Display name of the speaker, when the host knows one. */
  actor_name?: string
  data?: Record<string, unknown>
  timestamp: string
}

/**
 * The unified inbound gate the stream channel adapter wires from the
 * `ChannelRegistry`: access control, empty-frame filtering, traffic
 * accounting, and activity bookkeeping all live behind it.
 */
export interface StreamInboundGate {
  /**
   * Access check for frames that are consumed before delivery (Desktop
   * identities deliver over POST /messages). Throws
   * `ChannelAccessDeniedError` — after recording the denied traffic row — when
   * the inbound policy refuses the sender.
   */
  checkAccess(participantId: string, options?: { source?: string }): string
  /** Unified gated submission of one stream frame. */
  submit(msg: {
    participant_id: string
    conversation_id: string | null
    content: string
    attachments: IncomingAttachment[]
  }): Promise<{ status: 'delivered' | 'denied' | 'empty'; accessChannel: string }>
  /** Records the outbound rejection-notice row after a denied frame. */
  recordRejectionNotice(participantId: string, policyChannel: string, noticeSent: boolean): void
}

export interface StreamHubAttachOptions {
  tokens: CommunicationTokenRegistry
  pathPrefix?: string
  /** Data directory used to persist inbound base64 attachments (`<dataDir>/attachments`). */
  dataDir?: string
  /** Server ping interval; a socket that misses two consecutive pings is dropped. 0 disables. */
  heartbeatMs?: number
  /** Return true to leave an upgrade pathname for another listener (e.g. plugin WS routes). */
  shouldDeferUpgrade?: (pathname: string, req?: IncomingMessage) => boolean
}

export interface GenericStreamFrame {
  content: string
  conversation_id: string | null
  attachments: Array<Record<string, unknown>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function frameText(value: unknown): string {
  // Python: `str(payload.get("message") or "")` — empty-ish values collapse to "".
  if (value === null || value === undefined || value === '' || value === false) return ''
  if (Array.isArray(value) && value.length === 0) return ''
  if (isRecord(value) && Object.keys(value).length === 0) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return value === 0 ? '' : String(value)
  if (Array.isArray(value) || isRecord(value)) return JSON.stringify(value)
  return String(value)
}

/**
 * Parse one generic WebSocket text frame the way Python's
 * `StreamChannel._parse_generic_inbound` does: plain text passes through
 * untouched unless it is a JSON object carrying `message`, `conversation_id`,
 * or `attachments`.
 */
export function parseGenericStreamFrame(text: string): GenericStreamFrame {
  const plain: GenericStreamFrame = { content: text, conversation_id: null, attachments: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return plain
  }
  if (
    !isRecord(parsed) ||
    !('message' in parsed || 'conversation_id' in parsed || 'attachments' in parsed)
  ) {
    return plain
  }
  const conversation = parsed['conversation_id']
  const rawAttachments = Array.isArray(parsed['attachments'])
    ? parsed['attachments'].filter(isRecord)
    : []
  return {
    content: frameText(parsed['message']),
    conversation_id: typeof conversation === 'string' ? conversation : null,
    attachments: rawAttachments,
  }
}

export function streamConnectionRejectedMessage(participantId: string): string {
  return tr('api.desktop.connection_rejected', { participant: participantId })
}

/** Encode one SSE `data:` event, splitting multi-line payloads per the SSE spec. */
export function formatSseData(message: string): string {
  return `${message
    .split('\n')
    .map((line) => `data: ${line}\n`)
    .join('')}\n`
}

function closeReason(text: string): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.byteLength <= WS_CLOSE_REASON_MAX_BYTES) return text
  return bytes.subarray(0, WS_CLOSE_REASON_MAX_BYTES).toString('utf8')
}

export interface CommunicateRegistration {
  registration_id: string
  participant_id: string
  kind: string
  client_id: string
  display_name: string
  created_at: string
  last_registered_at: string
  metadata: Record<string, unknown>
}

export interface CommunicateRegistrationView extends CommunicateRegistration {
  active: boolean
}

export class RegistrationNotFoundError extends Error {}
export class RegistrationActiveError extends Error {}

const SAFE_PARTICIPANT_CHARS_RE = /[^a-zA-Z0-9_.:-]+/g

function sanitizeParticipantSegment(raw: string): string {
  return raw.replace(SAFE_PARTICIPANT_CHARS_RE, '-').replace(/^[.:-]+|[.:-]+$/g, '') || 'unknown'
}

/**
 * Multi-client WebSocket hub serving both:
 * - Server Profile: multiple concurrent remote Desktop/Electron clients
 * - Desktop Profile: local Electron renderer / utilityProcess real-time stream
 */
export class StreamHub {
  private readonly connections = new Map<string, WebSocket>()
  private readonly sseConnections = new Map<string, Set<(payload: StreamOutboundPayload) => void>>()
  private readonly activity = new Map<string, { sent: string | null; received: string | null }>()
  private readonly connectionListeners = new Set<(connectedIds: Set<string>) => void>()
  private readonly registrationsPath: string | null
  private registrationsCache: CommunicateRegistration[] = []
  private registrationsLoaded = false
  private wss: WebSocketServer | null = null
  /** Unified inbound gate wired by the stream channel adapter at start. */
  private inboundGate: StreamInboundGate | null = null

  constructor(options: { registrationsPath?: string } = {}) {
    this.registrationsPath = options.registrationsPath ?? null
  }

  /** Installs (or clears) the unified inbound gate; the adapter calls this at start/stop. */
  setInboundGate(gate: StreamInboundGate | null): void {
    this.inboundGate = gate
  }

  private loadRegistrations(): CommunicateRegistration[] {
    if (!this.registrationsPath) {
      return this.registrationsCache
    }
    if (!this.registrationsLoaded) {
      this.registrationsLoaded = true
      if (existsSync(this.registrationsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(this.registrationsPath, 'utf8')) as unknown
          if (Array.isArray(parsed)) {
            this.registrationsCache = parsed
              .filter((x): x is Record<string, unknown> =>
                Boolean(x && typeof x === 'object' && !Array.isArray(x)),
              )
              .map((item) => {
                const now = new Date().toISOString()
                const meta = item['metadata']
                return {
                  registration_id: String(
                    item['registration_id'] || randomBytes(16).toString('hex'),
                  ),
                  participant_id: String(item['participant_id'] || ''),
                  kind: String(item['kind'] || ''),
                  client_id: String(item['client_id'] || ''),
                  display_name: String(item['display_name'] || ''),
                  created_at: String(item['created_at'] || now),
                  last_registered_at: String(item['last_registered_at'] || now),
                  metadata:
                    meta && typeof meta === 'object' && !Array.isArray(meta)
                      ? (meta as Record<string, unknown>)
                      : {},
                }
              })
          }
        } catch (err) {
          log.warn('Failed to read communicate registrations:', err)
          this.registrationsCache = []
        }
      }
    }
    return this.registrationsCache
  }

  private saveRegistrations(registrations: CommunicateRegistration[]): void {
    this.registrationsCache = registrations
    this.registrationsLoaded = true
    if (!this.registrationsPath) return
    mkdirSync(path.dirname(this.registrationsPath), { recursive: true })
    const serialized = registrations
      .filter((r) => Boolean(r.participant_id))
      .map((r) => ({ ...r, active: false }))
    const tmp = path.join(
      path.dirname(this.registrationsPath),
      `.${path.basename(this.registrationsPath)}.${randomBytes(6).toString('hex')}.tmp`,
    )
    try {
      writeFileSync(tmp, JSON.stringify(serialized, null, 2), 'utf8')
      renameSync(tmp, this.registrationsPath)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
  }

  registerParticipant(options: {
    kind: string
    client_id: string
    display_name?: string
    metadata?: Record<string, unknown>
  }): CommunicateRegistrationView {
    const kind = options.kind.trim()
    const clientId = options.client_id.trim()
    const displayName = (options.display_name ?? '').trim()
    const metadata = options.metadata ?? {}
    if (!kind) throw new Error('kind is required')
    if (!clientId) throw new Error('client_id is required')

    const registrations = [...this.loadRegistrations()]
    const liveIds = new Set(this.connectedParticipants())
    const reusable = registrations.find(
      (item) =>
        item.kind === kind && item.client_id === clientId && !liveIds.has(item.participant_id),
    )
    if (reusable) {
      if (displayName) reusable.display_name = displayName
      reusable.last_registered_at = new Date().toISOString()
      if (Object.keys(metadata).length > 0) reusable.metadata = { ...metadata }
      this.saveRegistrations(registrations)
      return { ...reusable, active: false }
    }

    const used = new Set(registrations.map((r) => r.participant_id))
    const prefix = sanitizeParticipantSegment(kind)
    const clientSegment = sanitizeParticipantSegment(clientId)
    let base = prefix
    if (prefix === 'coworker-desktop') {
      const parts = clientSegment.split(':')
      const actorSegment = parts[1] || 'unknown'
      base = `${prefix}:d:${actorSegment}`
    }
    let participantId = ''
    while (!participantId || used.has(participantId) || liveIds.has(participantId)) {
      participantId = `${base}:${randomBytes(6).toString('base64url')}`
    }

    const now = new Date().toISOString()
    const registration: CommunicateRegistration = {
      registration_id: randomBytes(16).toString('hex'),
      participant_id: participantId,
      kind,
      client_id: clientId,
      display_name: displayName || clientId,
      created_at: now,
      last_registered_at: now,
      metadata: { ...metadata },
    }
    registrations.push(registration)
    this.saveRegistrations(registrations)
    return { ...registration, active: false }
  }

  listRegistrations(): CommunicateRegistrationView[] {
    const liveIds = new Set(this.connectedParticipants())
    return this.loadRegistrations().map((item) => ({
      ...item,
      active: liveIds.has(item.participant_id),
    }))
  }

  registrationRecords(): CommunicateRegistration[] {
    return [...this.loadRegistrations()]
  }

  deleteRegistration(registrationId: string): CommunicateRegistrationView {
    const registrations = [...this.loadRegistrations()]
    const liveIds = new Set(this.connectedParticipants())
    const idx = registrations.findIndex((item) => item.registration_id === registrationId)
    if (idx < 0) {
      throw new RegistrationNotFoundError(registrationId)
    }
    const target = registrations[idx]!
    if (liveIds.has(target.participant_id)) {
      throw new RegistrationActiveError(
        'registration is active; stop the connection before deleting it',
      )
    }
    registrations.splice(idx, 1)
    this.saveRegistrations(registrations)
    return { ...target, active: false }
  }

  attach(server: Server, options: StreamHubAttachOptions): void {
    const prefix = options.pathPrefix ?? '/ws/'
    const wss = new WebSocketServer({ noServer: true })
    this.wss = wss

    server.on('upgrade', (req: IncomingMessage, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (options.shouldDeferUpgrade?.(url.pathname, req)) {
        return
      }
      if (!url.pathname.startsWith(prefix)) {
        return
      }
      let participantId = ''
      try {
        participantId = decodeURIComponent(url.pathname.slice(prefix.length)).trim()
      } catch {
        participantId = ''
      }
      if (!participantId) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }

      // Desktop identities always present a token, even when no dedicated
      // communication token was configured explicitly.
      if (options.tokens.isExplicit || participantId.startsWith(DESKTOP_PARTICIPANT_PREFIX)) {
        const headerAuth = req.headers['authorization']
        const queryToken = url.searchParams.get('token')
        const effectiveAuth =
          typeof headerAuth === 'string' && headerAuth
            ? headerAuth
            : queryToken
              ? `Bearer ${queryToken}`
              : undefined
        const auth = options.tokens.resolveTokenName(effectiveAuth)
        if (!auth.ok) {
          const reason = auth.status === 503 ? 'Service Unavailable' : 'Unauthorized'
          socket.write(`HTTP/1.1 ${auth.status} ${reason}\r\n\r\n`)
          socket.destroy()
          return
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.acceptWebSocket(ws, participantId, options)
      })
    })
  }

  private acceptWebSocket(
    ws: WebSocket,
    participantId: string,
    options: StreamHubAttachOptions,
  ): void {
    // A dropped or reset client socket must never surface as an unhandled 'error' event.
    ws.on('error', () => {})

    // The first live SSE/WS connection owns the participant_id.
    if (this.hasLiveConnection(participantId)) {
      log.info(`WS rejected duplicate participant_id: ${participantId}`)
      ws.send(streamConnectionRejectedMessage(participantId))
      ws.close(DUPLICATE_CLOSE_CODE, 'participant_id already connected')
      return
    }

    this.connections.set(participantId, ws)
    log.info(`WS connected: ${participantId}`)
    this.notifyConnectionsChange()

    const heartbeatMs = options.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS
    let alive = true
    let heartbeat: NodeJS.Timeout | null = null
    if (heartbeatMs > 0) {
      ws.on('pong', () => {
        alive = true
      })
      heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (!alive) {
          ws.terminate()
          return
        }
        alive = false
        ws.ping()
      }, heartbeatMs)
      heartbeat.unref?.()
    }

    ws.on('message', (data) => {
      this.handleInbound(ws, participantId, data.toString('utf8'), options)
    })
    ws.on('close', () => {
      if (heartbeat) clearInterval(heartbeat)
      if (this.connections.get(participantId) === ws) {
        this.connections.delete(participantId)
        this.notifyConnectionsChange()
        // One line for the disconnect, whether the client or the server ended it.
        log.info(`WS disconnected: ${participantId}`)
      }
    })
  }

  private handleInbound(
    ws: WebSocket,
    participantId: string,
    text: string,
    options: StreamHubAttachOptions,
  ): void {
    void this.deliverStreamFrame(ws, participantId, text, options).catch((err) => {
      log.warn(`WS inbound handling failed for ${participantId}:`, err)
    })
  }

  /**
   * One WS/SSE frame through the unified `ChannelRegistry` gate: access
   * control, empty-frame filtering, traffic accounting, and activity
   * bookkeeping all happen behind `inboundGate`, exactly as for messages the
   * channel plugins publish.
   */
  private async deliverStreamFrame(
    ws: WebSocket,
    participantId: string,
    text: string,
    options: StreamHubAttachOptions,
  ): Promise<void> {
    const gate = this.inboundGate
    if (!gate) {
      // The stream channel plugin owns the gate; without it there is nothing
      // safe to deliver to (the registry has not started).
      log.warn(`Dropped WS frame from ${participantId}: channel registry gate not wired`)
      return
    }

    // Desktop identities deliver inbound traffic through POST /messages; a
    // frame sent on the raw stream carries no Desktop envelope: access-checked,
    // activity-counted, and consumed.
    if (participantId.startsWith(DESKTOP_PARTICIPANT_PREFIX)) {
      try {
        gate.checkAccess(participantId, { source: 'websocket' })
      } catch (err) {
        if (err instanceof ChannelAccessDeniedError) {
          this.handleDeniedFrame(ws, participantId, err.channel)
          return
        }
        throw err
      }
      this.recordReceived(participantId)
      return
    }

    const frame = parseGenericStreamFrame(text)
    const attachments = options.dataDir
      ? saveStreamInboundAttachments(frame.attachments, options.dataDir)
      : []
    let result: { status: 'delivered' | 'denied' | 'empty'; accessChannel: string }
    try {
      result = await gate.submit({
        participant_id: participantId,
        conversation_id: frame.conversation_id ?? null,
        content: frame.content,
        attachments,
      })
    } catch (err) {
      if (err instanceof ChannelAccessDeniedError) {
        this.handleDeniedFrame(ws, participantId, err.channel)
        return
      }
      throw err
    }
    if (result.status === 'denied') {
      this.handleDeniedFrame(ws, participantId, result.accessChannel)
      return
    }
    if (result.status === 'empty') {
      // The gate recorded the traffic row; the frame still counts as activity.
      this.recordReceived(participantId)
      log.debug(`Dropped empty inbound frame from ${participantId}`)
    }
  }

  /**
   * Sends the localized rejection notice, records the outbound notice row, and
   * closes the socket. The denied *inbound* row and log line are already
   * recorded by the registry gate before control reaches here.
   */
  private handleDeniedFrame(ws: WebSocket, participantId: string, policyChannel: string): void {
    let noticeSent = false
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(tr('channel.access.inbound_denied_reply'))
        noticeSent = true
      } catch (sendErr) {
        // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
        log.warn(
          tr('channel.access.inbound_denied_reply_failed', {
            channel: policyChannel,
            participant: participantId,
            error: '',
          }),
          sendErr,
        )
      }
    }
    this.inboundGate?.recordRejectionNotice(participantId, policyChannel, noticeSent)
    ws.close(
      ACCESS_DENIED_CLOSE_CODE,
      closeReason(tr('api.message.channel_access_denied_websocket')),
    )
  }

  /** Whether a WebSocket or SSE stream currently owns `participantId`. */
  hasLiveConnection(participantId: string): boolean {
    if (this.hasWebsocket(participantId)) return true
    const sseListeners = this.sseConnections.get(participantId)
    return Boolean(sseListeners && sseListeners.size > 0)
  }

  onConnectionsChange(listener: (connectedIds: Set<string>) => void): () => void {
    this.connectionListeners.add(listener)
    return () => {
      this.connectionListeners.delete(listener)
    }
  }

  private notifyConnectionsChange(): void {
    if (this.connectionListeners.size === 0) return
    const snapshot = new Set(this.connectedParticipants())
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(snapshot)
      } catch (err) {
        log.warn('Stream connection listener raised, ignored:', err)
      }
    }
  }

  /**
   * Subscribe an outbound SSE stream for `participantId`.
   *
   * Returns `null` when the participant already has a live SSE/WS connection:
   * the first connection wins and later ones must be rejected by the caller.
   */
  registerSse(
    participantId: string,
    listener: (payload: StreamOutboundPayload) => void,
  ): (() => void) | null {
    if (this.hasLiveConnection(participantId)) {
      log.info(`SSE rejected duplicate participant_id: ${participantId}`)
      return null
    }
    const set = new Set<(payload: StreamOutboundPayload) => void>()
    this.sseConnections.set(participantId, set)
    set.add(listener)
    this.notifyConnectionsChange()
    log.info(`SSE connected: ${participantId}`)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = this.sseConnections.get(participantId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.sseConnections.delete(participantId)
        this.notifyConnectionsChange()
        log.info(`SSE disconnected: ${participantId}`)
      }
    }
  }

  hasWebsocket(participantId: string): boolean {
    const ws = this.connections.get(participantId)
    return Boolean(ws && ws.readyState === WebSocket.OPEN)
  }

  recordReceived(participantId: string): void {
    const cur = this.activity.get(participantId) ?? { sent: null, received: null }
    cur.received = new Date().toISOString()
    this.activity.set(participantId, cur)
  }

  activityFor(participantId: string): { sent: string | null; received: string | null } {
    return this.activity.get(participantId) ?? { sent: null, received: null }
  }

  connectedParticipants(): string[] {
    return [...new Set([...this.connections.keys(), ...this.sseConnections.keys()])]
  }

  send(
    participantId: string,
    payload: Omit<StreamOutboundPayload, 'participant_id' | 'timestamp'>,
  ): boolean {
    const ws = this.connections.get(participantId)
    const sseListeners = this.sseConnections.get(participantId)
    const hasWs = Boolean(ws && ws.readyState === WebSocket.OPEN)
    const hasSse = Boolean(sseListeners && sseListeners.size > 0)
    if (!hasWs && !hasSse) return false

    const now = new Date().toISOString()
    const envelope: StreamOutboundPayload = {
      ...payload,
      participant_id: participantId,
      // Python's wire format names the text `message`; `content` stays for existing TS clients.
      message: payload.content ?? '',
      timestamp: now,
    }
    let delivered = false
    if (hasWs && ws) {
      try {
        ws.send(JSON.stringify(envelope))
      } catch (err) {
        log.warn(`Failed to send WS message to ${participantId}:`, err)
        throw err
      }
      delivered = true
    }
    if (sseListeners) {
      for (const listener of [...sseListeners]) {
        try {
          listener(envelope)
          delivered = true
        } catch {
          // Ignore broken SSE subscriber during teardown
        }
      }
    }
    if (delivered) {
      const cur = this.activity.get(participantId) ?? { sent: null, received: null }
      cur.sent = now
      this.activity.set(participantId, cur)
    }
    return delivered
  }

  /**
   * Sends a control-plane event (room message, cursor, attention policy change)
   * to every currently connected DSH/Desktop/Stream client. Ordinary chat
   * replies keep using `send` for one participant.
   */
  broadcast(payload: Omit<StreamOutboundPayload, 'participant_id' | 'timestamp'>): number {
    let delivered = 0
    for (const participantId of this.connectedParticipants()) {
      try {
        if (this.send(participantId, payload)) delivered += 1
      } catch (err) {
        log.warn(`Broadcast to ${participantId} failed:`, err)
      }
    }
    return delivered
  }

  closeAll(): void {
    for (const ws of this.connections.values()) {
      try {
        ws.close(1001, 'Server shutting down')
      } catch {
        // ignore
      }
    }
    this.connections.clear()
    this.sseConnections.clear()
    this.notifyConnectionsChange()
    this.wss?.close()
    this.wss = null
  }
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Decode an attachment body, returning `null` for empty or malformed Base64.
 * Whitespace is tolerated (Python's decoder ignores it); anything else outside
 * the alphabet or with broken padding makes the attachment be dropped instead
 * of persisting truncated bytes under the client's filename.
 */
function decodeAttachmentBase64(encoded: string): Buffer | null {
  const compact = encoded.replace(/\s+/g, '')
  if (!compact) return null
  if (compact.length % 4 !== 0 || !STRICT_BASE64_RE.test(compact)) return null
  const buffer = Buffer.from(compact, 'base64')
  return buffer.byteLength > 0 ? buffer : null
}

/**
 * Persist base64 attachments carried by an inbound generic stream frame under
 * `<dataDir>/attachments`, mirroring Python's `AttachmentStore.save(keep_inline_data=True)`.
 */
export function saveStreamInboundAttachments(
  attachments: Array<Record<string, unknown>>,
  dataDir: string,
): IncomingAttachment[] {
  const saved: IncomingAttachment[] = []
  attachments.forEach((item, index) => {
    const buffer = typeof item['data'] === 'string' ? decodeAttachmentBase64(item['data']) : null
    if (!buffer) return
    const preferred = typeof item['filename'] === 'string' ? item['filename'].trim() : ''
    const fallbackMime =
      typeof item['media_type'] === 'string' && item['media_type'].trim()
        ? item['media_type']
        : 'application/octet-stream'
    const { filename, mediaType } = resolveAttachmentMeta({
      buffer,
      preferredFilename: preferred || null,
      fallbackBasename: `upload-${index + 1}`,
      fallbackMime,
    })
    saved.push(saveInboundAttachment({ dataDir, buffer, filename, mediaType }))
  })
  return saved
}

export function encodeStreamAttachments(
  attachments: Array<Record<string, unknown>>,
  workspaceRoot?: string,
): Array<{ filename: string; media_type: string; data: string }> {
  if (attachments.length > MAX_STREAM_ATTACHMENT_COUNT) {
    throw new Error(tr('api.attachment.count_exceeded', { limit: MAX_STREAM_ATTACHMENT_COUNT }))
  }
  const encoded: Array<{ filename: string; media_type: string; data: string }> = []
  for (const item of attachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(tr('api.attachment.item_not_object'))
    }
    const rawPath = typeof item['path'] === 'string' ? item['path'].trim() : ''
    const rawData = typeof item['data'] === 'string' ? item['data'].trim() : ''
    if (!rawPath && rawData) {
      const filename = String(item['filename'] ?? 'attachment').trim() || 'attachment'
      const ext = path.extname(filename).toLowerCase()
      const mediaType =
        String(item['media_type'] ?? '').trim() ||
        ATTACHMENT_EXT_TO_MIME[ext] ||
        'application/octet-stream'
      encoded.push({ filename, media_type: mediaType, data: rawData })
      continue
    }
    if (!rawPath) {
      throw new Error(tr('api.attachment.path_required'))
    }
    const absPath = resolveOutboundAttachmentPath(rawPath, workspaceRoot)
    if (!absPath || !existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(tr('api.attachment.missing', { path: rawPath }))
    }
    const size = statSync(absPath).size
    if (size > MAX_STREAM_ATTACHMENT_BYTES) {
      throw new Error(
        tr('api.attachment.too_large', {
          name: path.basename(absPath),
          size,
          limit: MAX_STREAM_ATTACHMENT_BYTES,
        }),
      )
    }
    const filename = String(item['filename'] ?? '').trim() || path.basename(absPath)
    const ext = path.extname(filename).toLowerCase()
    const mediaType =
      String(item['media_type'] ?? '').trim() ||
      ATTACHMENT_EXT_TO_MIME[ext] ||
      'application/octet-stream'
    encoded.push({
      filename,
      media_type: mediaType,
      data: readFileSync(absPath).toString('base64'),
    })
  }
  return encoded
}

/**
 * Fallback `ChannelAdapter` backed by `StreamHub`, preserving `conversation_id`,
 * base64-encoded `attachments`, and `extra` over the WebSocket/SSE wire envelope.
 */
export class StreamChannelAdapter implements ChannelAdapter {
  readonly name = 'stream'
  readonly participantPrefix = ''
  readonly requiresKnownParticipant = false

  private desktopRegistry?: DesktopRegistry
  private runtimeContext: ChannelRuntimeContext | null = null
  private started = false
  private unsubscribeConnections: (() => void) | null = null

  constructor(
    private readonly hub: StreamHub,
    private readonly workspaceRoot?: string,
    desktopRegistry?: DesktopRegistry,
    /** The registry whose unified gate every stream frame goes through. */
    private readonly registry?: ChannelRegistry,
  ) {
    this.desktopRegistry = desktopRegistry
  }

  setDesktopRegistry(desktopRegistry: DesktopRegistry | undefined): void {
    this.desktopRegistry = desktopRegistry
  }

  capabilitiesFor(): ChannelCapabilities {
    return {
      conversation_id: true,
      attachments: true,
      extra: true,
    }
  }

  knownParticipantIds(): string[] {
    return this.hub.connectedParticipants()
  }

  listConnections(): ConnectionSummary[] {
    const liveIds = new Set(this.hub.connectedParticipants())
    const regByPid = new Map<string, CommunicateRegistration>()
    for (const reg of this.hub.registrationRecords()) {
      if (reg.participant_id) regByPid.set(reg.participant_id, reg)
    }
    const orderedIds = [...regByPid.keys()]
    for (const pid of [...liveIds].sort()) {
      if (!regByPid.has(pid)) orderedIds.push(pid)
    }
    const connections: ConnectionSummary[] = []
    for (const pid of orderedIds) {
      if (this.desktopRegistry && pid.startsWith('coworker-desktop:')) {
        continue
      }
      const reg = regByPid.get(pid)
      const act = this.hub.activityFor(pid)
      connections.push({
        participant_id: pid,
        channel: this.name,
        kind: reg?.kind || (this.hub.hasWebsocket(pid) ? 'websocket' : 'sse'),
        ...(reg?.display_name ? { display_name: reg.display_name } : {}),
        active: liveIds.has(pid),
        last_sent_at: act.sent,
        last_received_at: act.received,
      })
    }
    if (this.desktopRegistry) {
      for (const state of this.desktopRegistry.listActors()) {
        const act = this.hub.activityFor(state.participant_id)
        connections.push({
          participant_id: state.participant_id,
          channel: 'desktop',
          kind: `desktop:actor:${state.actor_id}`,
          display_name: state.display_name,
          active: true,
          last_sent_at: act.sent,
          last_received_at: act.received,
        })
      }
    }
    return connections
  }

  /**
   * Wires the unified `ChannelRegistry` gate into the hub: from here on every
   * WS/SSE frame passes the same access/traffic/activity pipeline as the
   * messages the other channel plugins publish. `ctx.publishInbound` keeps
   * messages flowing through the per-channel gate, and the registry surface
   * answers the pre-delivery access checks for consumed Desktop frames.
   */
  async start(ctx: ChannelRuntimeContext): Promise<void> {
    this.runtimeContext = ctx
    this.started = true
    const publishConnected = (connected: number) => {
      ctx.reportHealth({
        state: 'healthy',
        metrics: { connected },
      })
    }
    this.unsubscribeConnections?.()
    this.unsubscribeConnections = this.hub.onConnectionsChange((ids) => publishConnected(ids.size))
    publishConnected(this.hub.connectedParticipants().length)
    const registry = this.registry
    if (!registry) {
      log.warn('stream channel started without a registry: inbound frames are not gated')
      return
    }
    this.hub.setInboundGate({
      checkAccess: (participantId, options) =>
        registry.checkInboundAccess(participantId, {
          channelId: this.name,
          source: options?.source,
        }),
      submit: (msg) =>
        registry.submitInbound(
          {
            channel: this.name,
            participant_id: msg.participant_id,
            conversation_id: msg.conversation_id,
            content: msg.content,
            source: 'websocket',
            attachments: msg.attachments,
          },
          { channelId: this.name },
        ),
      recordRejectionNotice: (participantId, policyChannel, noticeSent) => {
        registry.traffic.record({
          direction: 'outbound',
          channel: policyChannel,
          participant_id: participantId,
          status: noticeSent ? 'sent' : 'failed',
          source: 'access_policy',
          reason: 'rejection_notice',
        })
      },
    })
  }

  async stop(): Promise<void> {
    this.started = false
    this.unsubscribeConnections?.()
    this.unsubscribeConnections = null
    this.hub.setInboundGate(null)
    this.runtimeContext = null
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    const encodedAttachments =
      message.attachments && message.attachments.length > 0
        ? encodeStreamAttachments(message.attachments, this.workspaceRoot)
        : undefined
    const isDesktopTarget = message.participant_id.startsWith('coworker-desktop:')
    const extra: Record<string, unknown> = { ...(message.extra ?? {}) }
    let requestId = ''
    if (isDesktopTarget) {
      requestId = String(extra['request_id'] || `req_${randomBytes(6).toString('hex')}`)
      extra['request_id'] = requestId
    }
    const ok = this.hub.send(message.participant_id, {
      type: 'chat.reply',
      conversation_id: message.conversation_id ?? null,
      content: message.content,
      ...(message.actor ? { actor: message.actor } : {}),
      ...(message.actor_name ? { actor_name: message.actor_name } : {}),
      ...(encodedAttachments && encodedAttachments.length > 0
        ? { attachments: encodedAttachments }
        : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    })
    if (!ok) {
      throw new Error(
        tr('tool_result.communicate.desktop_disconnected', {
          participant: message.participant_id,
        }),
      )
    }
    if (isDesktopTarget) {
      const conversation = message.conversation_id
        ? tr('tool_result.communicate.desktop_conversation', {
            conversation: message.conversation_id,
          })
        : ''
      return tr('tool_result.communicate.desktop_sent', {
        request_id: requestId,
        conversation,
      })
    }
    return tr('tool_result.communicate.websocket_sent', {
      participant: message.participant_id,
    })
  }

  status(): {
    name: string
    running: boolean
    health: 'healthy' | 'stopped'
    details?: Record<string, unknown>
  } {
    return {
      name: this.name,
      running: this.started,
      health: this.started ? 'healthy' : 'stopped',
      details: { connected: this.hub.connectedParticipants().length },
    }
  }
}
