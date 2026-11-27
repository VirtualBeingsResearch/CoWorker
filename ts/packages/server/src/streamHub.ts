import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, Server } from 'node:http'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import {
  ATTACHMENT_EXT_TO_MIME,
  resolveOutboundAttachmentPath,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelStatusSnapshot,
  type OutboundChannelMessage,
} from '@coworker/channels'
import type { CommunicationTokenRegistry, ConnectionSummary } from '@coworker/core'
import { tr } from '@coworker/i18n'

const DUPLICATE_CLOSE_CODE = 1008
const MAX_STREAM_ATTACHMENT_COUNT = 5
const MAX_STREAM_ATTACHMENT_BYTES = 20 * 1024 * 1024

export interface StreamOutboundPayload {
  type: string
  participant_id: string
  conversation_id?: string | null
  content?: string
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  data?: Record<string, unknown>
  timestamp: string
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
  private wss: WebSocketServer | null = null

  attach(
    server: Server,
    options: {
      tokens: CommunicationTokenRegistry
      pathPrefix?: string
      onInbound?: (participantId: string, raw: string) => void
    },
  ): void {
    const prefix = options.pathPrefix ?? '/ws/'
    const wss = new WebSocketServer({ noServer: true })
    this.wss = wss

    server.on('upgrade', (req: IncomingMessage, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (!url.pathname.startsWith(prefix)) {
        return
      }
      const participantId = decodeURIComponent(url.pathname.slice(prefix.length)).trim()
      if (!participantId) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }

      if (options.tokens.isExplicit) {
        const headerAuth = req.headers['authorization']
        const queryToken = url.searchParams.get('token')
        const effectiveAuth =
          typeof headerAuth === 'string' && headerAuth
            ? headerAuth
            : queryToken
              ? `Bearer ${queryToken}`
              : undefined
        if (!options.tokens.matches(effectiveAuth)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
          socket.destroy()
          return
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const previous = this.connections.get(participantId)
        if (previous && previous.readyState === WebSocket.OPEN) {
          previous.close(DUPLICATE_CLOSE_CODE, 'Replaced by a newer connection')
        }
        this.connections.set(participantId, ws)

        ws.on('message', (data) => {
          this.recordReceived(participantId)
          options.onInbound?.(participantId, data.toString('utf8'))
        })
        ws.on('close', () => {
          if (this.connections.get(participantId) === ws) {
            this.connections.delete(participantId)
          }
        })
      })
    })
  }

  registerSse(
    participantId: string,
    listener: (payload: StreamOutboundPayload) => void,
  ): () => void {
    let set = this.sseConnections.get(participantId)
    if (!set) {
      set = new Set()
      this.sseConnections.set(participantId, set)
    }
    set.add(listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = this.sseConnections.get(participantId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.sseConnections.delete(participantId)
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
      timestamp: now,
    }
    let delivered = false
    if (hasWs && ws) {
      ws.send(JSON.stringify(envelope))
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
    this.wss?.close()
    this.wss = null
  }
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

  constructor(
    private readonly hub: StreamHub,
    private readonly workspaceRoot?: string,
  ) {}

  capabilitiesFor(): ChannelCapabilities {
    return {
      conversation_id: true,
      attachments: true,
      extra: true,
    }
  }

  agentInstructions(): string {
    return tr('prompt.channel.stream')
  }

  listConnections(): ConnectionSummary[] {
    return this.hub.connectedParticipants().map((pid) => {
      const act = this.hub.activityFor(pid)
      return {
        participant_id: pid,
        channel: this.name,
        kind: this.hub.hasWebsocket(pid) ? 'websocket' : 'sse',
        active: true,
        last_sent_at: act.sent,
        last_received_at: act.received,
      }
    })
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async send(message: OutboundChannelMessage): Promise<string> {
    const encodedAttachments =
      message.attachments && message.attachments.length > 0
        ? encodeStreamAttachments(message.attachments, this.workspaceRoot)
        : undefined
    const ok = this.hub.send(message.participant_id, {
      type: 'chat.reply',
      conversation_id: message.conversation_id ?? null,
      content: message.content,
      ...(encodedAttachments && encodedAttachments.length > 0
        ? { attachments: encodedAttachments }
        : {}),
      ...(message.extra && Object.keys(message.extra).length > 0
        ? { extra: message.extra }
        : {}),
    })
    if (!ok) {
      throw new Error(
        tr('tool_result.communicate.desktop_disconnected', {
          participant: message.participant_id,
        }),
      )
    }
    return tr('tool_result.communicate.websocket_sent', {
      participant: message.participant_id,
    })
  }

  status(): ChannelStatusSnapshot {
    return {
      name: this.name,
      running: true,
      details: { connected: this.hub.connectedParticipants().length },
    }
  }
}
