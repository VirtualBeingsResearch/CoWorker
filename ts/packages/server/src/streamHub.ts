import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { CommunicationTokenRegistry } from '@coworker/core'

const DUPLICATE_CLOSE_CODE = 1008

export interface StreamOutboundPayload {
  type: string
  participant_id: string
  content?: string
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

  connectedParticipants(): string[] {
    return [...this.connections.keys()]
  }

  send(participantId: string, payload: Omit<StreamOutboundPayload, 'participant_id' | 'timestamp'>): boolean {
    const ws = this.connections.get(participantId)
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    const envelope: StreamOutboundPayload = {
      ...payload,
      participant_id: participantId,
      timestamp: new Date().toISOString(),
    }
    ws.send(JSON.stringify(envelope))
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
