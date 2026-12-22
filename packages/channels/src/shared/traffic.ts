import { getLogger, tr } from '@coworker/core'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'

const log = getLogger('channels.traffic')

export type TrafficDirection = 'inbound' | 'outbound'
export type TrafficStatus = 'received' | 'sent' | 'denied' | 'failed' | 'duplicate'

export interface ChannelTrafficActor {
  /** Standardized partner-side identity: `main`, `sprite:<id>`, or `bubble:<id>`. */
  actor: string
  /** Optional human-readable label (e.g. main-line or sprite display name). */
  actor_name?: string
}

export type ChannelTrafficInboundResolver = (input: {
  participant_id: string
  conversation_id?: string | null
  channel: string
  source: string
}) => ChannelTrafficActor | null

export interface ChannelTrafficEntry {
  ts: string
  direction: TrafficDirection
  channel: string
  participant_id: string
  status: TrafficStatus
  source: string
  reason: string
  /** Partner-side sender (outbound) or recipient (inbound): `main`, `sprite:<id>`, `bubble:<id>`. */
  actor?: string
  /** Human-readable name for `actor` at the time of delivery. */
  actor_name?: string
}

export interface ChannelTrafficFilter {
  direction?: TrafficDirection | null
  status?: TrafficStatus | null
  channel?: string
  actor?: string
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_BACKUPS = 6
const DEFAULT_MEMORY_LIMIT = 1000
const READ_CHUNK_BYTES = 64 * 1024

function readLinesReverse(filePath: string): string[] {
  const size = statSync(filePath).size
  if (size === 0) return []
  const out: string[] = []
  const fd = openSync(filePath, 'r')
  try {
    let position = size
    let remainder = Buffer.alloc(0)
    while (position > 0) {
      const readSize = Math.min(position, READ_CHUNK_BYTES)
      position -= readSize
      const chunk = Buffer.alloc(readSize)
      readSync(fd, chunk, 0, readSize, position)
      const combined = Buffer.concat([chunk, remainder])
      const text = combined.toString('utf8')
      const parts = text.split('\n')
      remainder = Buffer.from(parts[0] ?? '', 'utf8')
      for (let i = parts.length - 1; i >= 1; i -= 1) {
        const line = parts[i]?.trim()
        if (line) out.push(line)
      }
    }
    const tail = remainder.toString('utf8').trim()
    if (tail) out.push(tail)
  } finally {
    closeSync(fd)
  }
  return out
}

/**
 * Append-only metadata-only channel traffic store (`<logsDir>/channel_traffic.jsonl`)
 * aligned with Python's `src/coworker/channels/traffic.py`.
 */
export class ChannelTrafficStore {
  readonly filePath: string | null
  private readonly maxBytes: number
  private readonly backups: number
  private readonly memoryLimit: number
  private readonly memory: ChannelTrafficEntry[] = []
  private inboundActorResolver: ChannelTrafficInboundResolver | null = null
  private defaultOutboundActor: (() => ChannelTrafficActor | null) | null = null

  constructor(
    filePath?: string | null,
    options: { maxBytes?: number; backups?: number; memoryLimit?: number } = {},
  ) {
    this.filePath = filePath ? path.resolve(filePath) : null
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES)
    this.backups = Math.max(0, options.backups ?? DEFAULT_BACKUPS)
    this.memoryLimit = Math.max(1, options.memoryLimit ?? DEFAULT_MEMORY_LIMIT)
  }

  /** Sets a read-only resolver that names which partner runtime receives an inbound message. */
  setInboundActorResolver(resolver: ChannelTrafficInboundResolver | null): void {
    this.inboundActorResolver = resolver
  }

  /** Sets the default partner-side sender when an outbound record does not name a sprite/bubble. */
  setDefaultOutboundActor(resolver: (() => ChannelTrafficActor | null) | null): void {
    this.defaultOutboundActor = resolver
  }

  record(input: {
    direction: TrafficDirection
    channel: string
    participant_id: string
    status: TrafficStatus
    source?: string
    reason?: string
    actor?: string
    actor_name?: string
    conversation_id?: string | null
  }): ChannelTrafficEntry {
    const channel = String(input.channel ?? '').slice(0, 80)
    const participantId = String(input.participant_id ?? '').slice(0, 400)
    const source = String(input.source ?? '').slice(0, 80)
    const reason = String(input.reason ?? '').slice(0, 80)

    let actor = typeof input.actor === 'string' ? input.actor.trim().slice(0, 120) : ''
    let actorName =
      typeof input.actor_name === 'string' ? input.actor_name.trim().slice(0, 120) : ''
    if (!actor) {
      if (
        input.direction === 'inbound' &&
        input.status === 'received' &&
        reason !== 'empty' &&
        this.inboundActorResolver
      ) {
        try {
          const resolved = this.inboundActorResolver({
            participant_id: participantId,
            conversation_id: input.conversation_id ?? null,
            channel,
            source,
          })
          if (resolved?.actor) {
            actor = resolved.actor.trim().slice(0, 120)
            actorName = resolved.actor_name?.trim().slice(0, 120) ?? ''
          }
        } catch {
          // Traffic metadata must never break message delivery.
        }
      } else if (input.direction === 'outbound' && this.defaultOutboundActor) {
        try {
          const resolved = this.defaultOutboundActor()
          if (resolved?.actor) {
            actor = resolved.actor.trim().slice(0, 120)
            actorName = resolved.actor_name?.trim().slice(0, 120) ?? ''
          }
        } catch {
          // Traffic metadata must never break message delivery.
        }
      }
    }

    const entry: ChannelTrafficEntry = {
      ts: new Date().toISOString(),
      direction: input.direction,
      channel,
      participant_id: participantId,
      status: input.status,
      source,
      reason,
      ...(actor ? { actor } : {}),
      ...(actor && actorName ? { actor_name: actorName } : {}),
    }

    this.memory.push(entry)
    if (this.memory.length > this.memoryLimit) {
      this.memory.splice(0, this.memory.length - this.memoryLimit)
    }

    if (this.filePath) {
      try {
        this.appendLine(entry)
      } catch (err) {
        // The error goes out as the cause, so the key's `{{error}}` slot is left empty.
        log.warn(tr('channel.traffic.write_failed', { error: '' }), err)
      }
    }
    return entry
  }

  recent(limit = 300, filter: ChannelTrafficFilter = {}): ChannelTrafficEntry[] {
    const bounded = Math.max(0, Math.min(1000, Math.trunc(limit)))
    if (bounded === 0) return []
    const normalizedChannel = filter.channel?.trim() ?? ''
    const normalizedActor = filter.actor?.trim() ?? ''

    const matches = (entry: ChannelTrafficEntry): boolean => {
      if (filter.direction && entry.direction !== filter.direction) return false
      if (filter.status && entry.status !== filter.status) return false
      if (normalizedChannel && entry.channel !== normalizedChannel) return false
      if (normalizedActor) {
        const entryActor = entry.actor ?? ''
        if (normalizedActor === 'sprite') {
          if (!entryActor.startsWith('sprite:')) return false
        } else if (normalizedActor === 'bubble') {
          if (!entryActor.startsWith('bubble:')) return false
        } else if (entryActor !== normalizedActor) {
          return false
        }
      }
      return true
    }

    if (!this.filePath) {
      const out: ChannelTrafficEntry[] = []
      for (let i = this.memory.length - 1; i >= 0; i -= 1) {
        const entry = this.memory[i]!
        if (!matches(entry)) continue
        out.push(entry)
        if (out.length >= bounded) break
      }
      return out
    }

    const candidates = [this.filePath]
    for (let i = 1; i <= this.backups; i += 1) {
      candidates.push(this.backupPath(i))
    }

    const out: ChannelTrafficEntry[] = []
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      try {
        for (const line of readLinesReverse(candidate)) {
          try {
            const parsed = JSON.parse(line) as Partial<ChannelTrafficEntry>
            if (!parsed || typeof parsed !== 'object') continue
            const actor =
              typeof parsed.actor === 'string' && parsed.actor.trim()
                ? parsed.actor.trim()
                : undefined
            const actorName =
              typeof parsed.actor_name === 'string' && parsed.actor_name.trim()
                ? parsed.actor_name.trim()
                : undefined
            const entry: ChannelTrafficEntry = {
              ts: String(parsed.ts ?? ''),
              direction: parsed.direction === 'outbound' ? 'outbound' : 'inbound',
              channel: String(parsed.channel ?? ''),
              participant_id: String(parsed.participant_id ?? ''),
              status: (parsed.status ?? 'received') as TrafficStatus,
              source: String(parsed.source ?? ''),
              reason: String(parsed.reason ?? ''),
              ...(actor ? { actor } : {}),
              ...(actor && actorName ? { actor_name: actorName } : {}),
            }
            if (!matches(entry)) continue
            out.push(entry)
            if (out.length >= bounded) return out
          } catch {
            // Skip malformed JSON line
          }
        }
      } catch (err) {
        log.warn(tr('channel.traffic.read_failed', { error: '' }), err)
      }
    }
    return out
  }

  private backupPath(index: number): string {
    return `${this.filePath}.${index}`
  }

  private rotate(): void {
    if (!this.filePath) return
    if (this.backups === 0) {
      rmSync(this.filePath, { force: true })
      return
    }
    rmSync(this.backupPath(this.backups), { force: true })
    for (let i = this.backups - 1; i >= 1; i -= 1) {
      const current = this.backupPath(i)
      if (existsSync(current)) {
        renameSync(current, this.backupPath(i + 1))
      }
    }
    if (existsSync(this.filePath)) {
      renameSync(this.filePath, this.backupPath(1))
    }
  }

  private appendLine(entry: ChannelTrafficEntry): void {
    if (!this.filePath) return
    const line = `${JSON.stringify(entry)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    if (existsSync(this.filePath) && statSync(this.filePath).size + bytes > this.maxBytes) {
      this.rotate()
    }
    appendFileSync(this.filePath, line, 'utf8')
  }
}
