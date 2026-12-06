import { randomUUID } from 'node:crypto'

export type HubStatus = 'online' | 'offline' | 'connecting' | 'error'

/** A transient workbench delivery to the local DSH agent orchestrator. */
export interface ProactiveMessage {
  readonly id: string
  readonly coworkerId: string
  readonly channelId: string
  readonly actor: string
  readonly actorName?: string
  readonly text: string
  readonly attachments: readonly unknown[]
  readonly extra: Record<string, unknown>
  readonly timestamp: string
  readonly fromUser: boolean
}

interface WorkbenchStatus {
  readonly coworkerId: string
  readonly status: HubStatus
  readonly detail?: string
  readonly participantId?: string
}

export interface HubEvent {
  readonly type: 'workbench.status'
  readonly data: WorkbenchStatus
}

export interface ProactiveHubOptions {
  readonly onCommand?: (id: string, payload: Record<string, unknown>) => void | Promise<void>
  readonly onSessionMessage?: (
    id: string,
    payload: Record<string, unknown>,
  ) => boolean | Promise<boolean>
  readonly onMessage?: (message: ProactiveMessage) => void | Promise<void>
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Only connection status is published. Agent deliveries never enter the human IM stream. */
export class ProactiveHub {
  private readonly states = new Map<string, WorkbenchStatus>()
  private readonly listeners = new Set<(event: HubEvent) => void>()

  constructor(private readonly options: ProactiveHubOptions = {}) {}

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setStatus(coworkerId: string, status: HubStatus, detail?: string, participantId?: string): void {
    const data = {
      coworkerId,
      status,
      ...(detail ? { detail } : {}),
      ...(participantId ? { participantId } : {}),
    }
    this.states.set(coworkerId, data)
    for (const listener of this.listeners) {
      try {
        listener({ type: 'workbench.status', data })
      } catch {
        // A disconnected subscriber cannot interrupt the workbench stream.
      }
    }
  }

  baseline(): { coworkers: WorkbenchStatus[] } {
    return { coworkers: [...this.states.values()] }
  }

  async ingest(coworkerId: string, value: unknown): Promise<void> {
    const payload = record(value)
    if (payload.type !== 'chat.reply') return
    const extra = record(payload.extra)
    if (typeof extra.operation === 'string' && extra.operation.trim()) {
      await this.options.onCommand?.(coworkerId, payload)
      return
    }
    const id = typeof payload.conversation_id === 'string' ? payload.conversation_id : ''
    // Legacy room, sprite, and bubble traffic isn't a local-agent session.
    if (/^(room|sprite|bubble|dsh-bridge):/.test(id)) return
    if (id && id !== 'main' && (await this.options.onSessionMessage?.(coworkerId, payload))) return
    // Preserve the explicitly configured workbench proactive session routing
    // and agent reply waiters; do not cache, broadcast or expose the transcript.
    const text = payload.content ?? payload.message
    if (typeof text !== 'string' || !text.trim()) return
    await this.options.onMessage?.({
      id: typeof payload.id === 'string' ? payload.id : randomUUID(),
      coworkerId,
      actor: typeof payload.actor === 'string' ? payload.actor : 'main',
      ...(typeof payload.actor_name === 'string' ? { actorName: payload.actor_name } : {}),
      channelId: id || 'main',
      text,
      extra,
      attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
      timestamp:
        typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
      fromUser: false,
    })
  }
}
