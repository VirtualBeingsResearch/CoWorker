import { getLogger } from '@coworker/core'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

const log = getLogger('channels.activity')

const SCHEMA_VERSION = 1

export interface ChannelActivity {
  last_sent_at: string | null
  last_received_at: string | null
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/**
 * Local time with second precision and its offset, e.g. `2026-11-28T09:05:00+08:00`,
 * the format of Python's `channel_activity.json`.
 */
export function formatLocalTimestamp(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
  )
}

/** The single source of the current time, replaceable in tests. */
export type ActivityClock = () => Date

/** Remove a leftover temporary file; failing to do so is not worth another error. */
function removeQuietly(filePath: string): void {
  try {
    rmSync(filePath, { force: true })
  } catch {
    // nothing more to do about it
  }
}

/**
 * Directory that holds channel state files (poll offsets, contact maps, pairing
 * state). Python keeps them under `memory.db_path`, which is `<dataDir>/memory`
 * unless `MEMORY__DB_PATH` points somewhere else; `stateDir` is that setting.
 */
export function channelStateDir(dataDir: string, stateDir?: string): string {
  const custom = stateDir?.trim()
  return custom ? path.join(custom) : path.join(dataDir, 'memory')
}

/** `channel_activity.json` in the channel state directory, where Python keeps it. */
export function channelActivityPath(dataDir: string, stateDir?: string): string {
  return path.join(channelStateDir(dataDir, stateDir), 'channel_activity.json')
}

/**
 * Last-send and last-receive times per participant
 * (Python `channels/activity.py::ChannelActivityStore`).
 *
 * Without a file the times live in memory only. With a file they survive a
 * restart, and every write merges into what is on disk, so several stores in
 * one process (one per channel) can share the same file.
 */
export class ChannelActivityStore {
  private readonly filePath: string | null
  private readonly clock: ActivityClock
  private readonly participants = new Map<string, ChannelActivity>()

  constructor(filePath?: string | null, options: { clock?: ActivityClock } = {}) {
    this.filePath = filePath ?? null
    this.clock = options.clock ?? (() => new Date())
    this.load()
  }

  recordSent(participantId: string): void {
    this.record(participantId, 'last_sent_at')
  }

  recordReceived(participantId: string): void {
    this.record(participantId, 'last_received_at')
  }

  activityFor(participantId: string): ChannelActivity {
    return this.participants.get(participantId) ?? { last_sent_at: null, last_received_at: null }
  }

  /** Participant ids something was recorded for. */
  participantIds(): string[] {
    return [...this.participants.keys()]
  }

  private record(participantId: string, field: keyof ChannelActivity): void {
    const id = participantId.trim()
    if (!id) return
    const activity = this.participants.get(id) ?? { last_sent_at: null, last_received_at: null }
    activity[field] = formatLocalTimestamp(this.clock())
    this.participants.set(id, activity)
    this.save()
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const payload = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        version?: unknown
        participants?: unknown
      }
      if (!payload || payload.version !== SCHEMA_VERSION) return
      if (!payload.participants || typeof payload.participants !== 'object') return
      for (const [participantId, raw] of Object.entries(
        payload.participants as Record<string, unknown>,
      )) {
        if (!raw || typeof raw !== 'object') continue
        const activity = raw as Record<string, unknown>
        this.participants.set(participantId, {
          last_sent_at:
            typeof activity['last_sent_at'] === 'string' ? activity['last_sent_at'] : null,
          last_received_at:
            typeof activity['last_received_at'] === 'string' ? activity['last_received_at'] : null,
        })
      }
    } catch (err) {
      log.warn('Failed to read channel activity:', err)
    }
  }

  private save(): void {
    if (!this.filePath) return
    // A random suffix keeps concurrent stores (and a Windows rename racing a
    // second write) from clobbering each other's temporary file.
    const temporary = path.join(
      path.dirname(this.filePath),
      `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    )
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true })
      // Keep what other stores wrote to the same file.
      const merged: Record<string, ChannelActivity> = {}
      if (existsSync(this.filePath)) {
        try {
          const onDisk = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
            version?: unknown
            participants?: Record<string, ChannelActivity>
          }
          if (onDisk?.version === SCHEMA_VERSION && onDisk.participants) {
            for (const [participantId, activity] of Object.entries(onDisk.participants)) {
              if (activity && typeof activity === 'object') merged[participantId] = activity
            }
          }
        } catch {
          // an unreadable file is replaced
        }
      }
      for (const [participantId, activity] of this.participants) {
        merged[participantId] = activity
      }
      writeFileSync(
        temporary,
        JSON.stringify({ version: SCHEMA_VERSION, participants: merged }, null, 2),
      )
      renameSync(temporary, this.filePath)
    } catch (err) {
      removeQuietly(temporary)
      log.warn('Failed to persist channel activity:', err)
    }
  }
}
