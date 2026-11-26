import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  OutboundChannelMessage,
} from '@coworker/channels'
import type { CommunicationTokenRegistry, ConnectionSummary } from '@coworker/core'
import { tr } from '@coworker/i18n'

const DUPLICATE_CLOSE_CODE = 1008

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

  recordReceived(participantId: string): void {
    const cur = this.activity.get(participantId) ?? { sent: null, received: null }
    cur.received = new Date().toISOString()
    this.activity.set(participantId, cur)
  }

  activityFor(participantId: string): { sent: string | null; received: string | null } {
    return this.activity.get(participantId) ?? { sent: null, received: null }
  }

  connectedParticipants(): string[] {
    return [...this.connections.keys()]
  }

  send(
    participantId: string,
    payload: Omit<StreamOutboundPayload, 'participant_id' | 'timestamp'>,
  ): boolean {
    const ws = this.connections.get(participantId)
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    const now = new Date().toISOString()
    const envelope: StreamOutboundPayload = {
      ...payload,
      participant_id: participantId,
      timestamp: now,
    }
    ws.send(JSON.stringify(envelope))
    const cur = this.activity.get(participantId) ?? { sent: null, received: null }
    cur.sent = now
    this.activity.set(participantId, cur)
    return true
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
    this.wss?.close()
    this.wss = null
  }
}

/**
 * Fallback `ChannelAdapter` backed by `StreamHub`, preserving `conversation_id`,
 * `attachments`, and `extra` over the WebSocket wire envelope.
 */
export class StreamChannelAdapter implements ChannelAdapter {
  readonly name = 'stream'
  readonly participantPrefix = ''
  readonly requiresKnownParticipant = false

  constructor(private readonly hub: StreamHub) {}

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
        kind: 'websocket',
        active: true,
        last_sent_at: act.sent,
        last_received_at: act.received,
      }
    })
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async send(message: OutboundChannelMessage): Promise<string> {
    const ok = this.hub.send(message.participant_id, {
      type: 'chat.reply',
      conversation_id: message.conversation_id ?? null,
      content: message.content,
      ...(message.attachments && message.attachments.length > 0
        ? { attachments: message.attachments }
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
