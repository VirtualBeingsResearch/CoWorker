import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Storage statistics the attachment store can contribute to a room report. */
export interface RoomStorageStats {
  total_bytes: number
  file_count: number
  by_kind: Record<string, { count: number; bytes: number }>
}

export interface RoomAnalyticsTotals {
  message_count: number
  thread_message_count: number
  edit_count: number
  reaction_count: number
  attachment_count: number
  attachment_bytes: number
}

export interface RoomDailyAnalytics extends RoomAnalyticsTotals {
  day: string
}

export interface RoomMemberAnalytics {
  member_id: string
  speaker_kind: string
  message_count: number
  last_active_at: string
}

export interface RoomAnalyticsReport {
  room_id: string
  days: number
  totals: RoomAnalyticsTotals
  daily: RoomDailyAnalytics[]
  top_members: RoomMemberAnalytics[]
  storage: RoomStorageStats
}

export interface NodeTokenAttribution {
  owner_id: string
  prompt_tokens: number
  completion_tokens: number
  call_count: number
}

export interface NodeChannelAttribution {
  channel_key: string
  prompt_tokens: number
  completion_tokens: number
  call_count: number
}

export interface NodeAttentionAttribution {
  route: string
  count: number
}

/** Node-private, metadata-only peer transport statistics. */
export interface NodePeerStats {
  peer_node_id: string
  transport: string
  requests: number
  latency_ms_sum: number
  bytes_sent: number
  bytes_received: number
  dedup_hits: number
  outbox_retries: number
}

export interface NodeAnalyticsSummary {
  days: number
  since_day: string
  token_usage: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    call_count: number
  }
  by_owner: NodeTokenAttribution[]
  by_channel: NodeChannelAttribution[]
  attention_routes: NodeAttentionAttribution[]
  room_activity: RoomAnalyticsTotals
  peers: NodePeerStats[]
}

export interface AnalyticsStoreOptions {
  dataDir?: string
  filePath?: string
  now?: () => Date
}

const MAX_DAYS = 365
const EMPTY_STORAGE: RoomStorageStats = { total_bytes: 0, file_count: 0, by_kind: {} }

/** The canonical analytics database location for an instance. */
export function analyticsDatabasePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'analytics', 'stats.sqlite')
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function normalizeDays(raw: unknown): number {
  const value = Number(raw)
  if (!Number.isFinite(value)) return 14
  return Math.min(MAX_DAYS, Math.max(1, Math.trunc(value)))
}

function dayStart(day: string): string {
  return `${day}T00:00:00.000Z`
}

function emptyTotals(): RoomAnalyticsTotals {
  return {
    message_count: 0,
    thread_message_count: 0,
    edit_count: 0,
    reaction_count: 0,
    attachment_count: 0,
    attachment_bytes: 0,
  }
}

/**
 * Dual-layer, metadata-only analytics.
 *
 * `room_*_stats` belongs to a Room Host and is exposed by the room analytics
 * endpoint with role checks. `node_*_stats` belongs to this Node and is only
 * exposed through the administrator summary. No message text (or any content
 * derived from it) is ever persisted here.
 */
export class AnalyticsStore {
  private readonly db: DatabaseSync
  private readonly filePath: string
  private readonly now: () => Date
  private closed = false

  constructor(options: string | AnalyticsStoreOptions = {}) {
    const resolved = typeof options === 'string' ? { filePath: options } : options
    const direct = resolved.filePath?.trim()
    let filePath: string
    if (direct) {
      filePath =
        direct !== ':memory:' && existsSync(direct) && statSync(direct).isDirectory()
          ? analyticsDatabasePath(direct)
          : direct
    } else {
      filePath = resolved.dataDir?.trim() ? analyticsDatabasePath(resolved.dataDir) : ':memory:'
    }
    if (filePath !== ':memory:')
      mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true })
    this.filePath = filePath
    this.now = resolved.now ?? (() => new Date())
    this.db = new DatabaseSync(filePath)
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room_daily_stats (
        room_id TEXT NOT NULL,
        day TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        thread_message_count INTEGER NOT NULL DEFAULT 0,
        edit_count INTEGER NOT NULL DEFAULT 0,
        reaction_count INTEGER NOT NULL DEFAULT 0,
        attachment_count INTEGER NOT NULL DEFAULT 0,
        attachment_bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (room_id, day)
      );
      CREATE TABLE IF NOT EXISTS room_member_stats (
        room_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        speaker_kind TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_active_at TEXT NOT NULL,
        PRIMARY KEY (room_id, member_id)
      );
      CREATE TABLE IF NOT EXISTS node_usage_stats (
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, owner_id, channel_key)
      );
      CREATE TABLE IF NOT EXISTS node_attention_stats (
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        route TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, owner_id, route)
      );
      CREATE TABLE IF NOT EXISTS node_peer_stats (
        day TEXT NOT NULL,
        peer_node_id TEXT NOT NULL,
        transport TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        latency_ms_sum INTEGER NOT NULL DEFAULT 0,
        bytes_sent INTEGER NOT NULL DEFAULT 0,
        bytes_received INTEGER NOT NULL DEFAULT 0,
        dedup_hits INTEGER NOT NULL DEFAULT 0,
        outbox_retries INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, peer_node_id, transport)
      );
    `)
  }

  get databasePath(): string {
    return this.filePath
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('AnalyticsStore is closed')
  }

  private dayOf(createdAt?: string): string {
    if (createdAt) {
      const parsed = new Date(createdAt)
      if (!Number.isNaN(parsed.getTime())) return utcDay(parsed)
    }
    return utcDay(this.now())
  }

  recordRoomMessage(input: {
    roomId: string
    memberId: string
    speakerKind: string
    isThread: boolean
    createdAt?: string
  }): void {
    this.assertOpen()
    const roomId = input.roomId.trim()
    const memberId = input.memberId.trim()
    if (!roomId || !memberId) return
    const day = this.dayOf(input.createdAt)
    const createdAt = input.createdAt?.trim() || this.now().toISOString()
    const threadIncrement = input.isThread ? 1 : 0
    this.db
      .prepare(
        `INSERT INTO room_daily_stats
           (room_id, day, message_count, thread_message_count)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(room_id, day) DO UPDATE SET
           message_count = room_daily_stats.message_count + 1,
           thread_message_count = room_daily_stats.thread_message_count + excluded.thread_message_count`,
      )
      .run(roomId, day, threadIncrement)
    this.db
      .prepare(
        `INSERT INTO room_member_stats
           (room_id, member_id, speaker_kind, message_count, last_active_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(room_id, member_id) DO UPDATE SET
           speaker_kind = excluded.speaker_kind,
           message_count = room_member_stats.message_count + 1,
           last_active_at = excluded.last_active_at`,
      )
      .run(roomId, memberId, input.speakerKind, createdAt)
  }

  recordRoomEvent(input: {
    roomId: string
    kind: 'edit' | 'reaction' | 'attachment'
    bytes?: number
    createdAt?: string
  }): void {
    this.assertOpen()
    const roomId = input.roomId.trim()
    if (!roomId) return
    const day = this.dayOf(input.createdAt)
    const bytes =
      input.kind === 'attachment' && Number.isFinite(input.bytes)
        ? Math.max(0, Math.trunc(Number(input.bytes)))
        : 0
    const column =
      input.kind === 'edit'
        ? 'edit_count'
        : input.kind === 'reaction'
          ? 'reaction_count'
          : 'attachment_count'
    const attachmentBytes = input.kind === 'attachment' ? bytes : 0
    this.db
      .prepare(
        `INSERT INTO room_daily_stats
           (room_id, day, ${column}, attachment_bytes)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(room_id, day) DO UPDATE SET
           ${column} = room_daily_stats.${column} + 1,
           attachment_bytes = room_daily_stats.attachment_bytes + excluded.attachment_bytes`,
      )
      .run(roomId, day, attachmentBytes)
  }

  recordNodeUsage(input: {
    ownerId: string
    channelKey: string
    promptTokens?: number
    completionTokens?: number
    createdAt?: string
  }): void {
    this.assertOpen()
    const ownerId = input.ownerId.trim()
    const channelKey = input.channelKey.trim()
    if (!ownerId || !channelKey) return
    const day = this.dayOf(input.createdAt)
    const prompt = Math.max(0, Math.trunc(Number(input.promptTokens) || 0))
    const completion = Math.max(0, Math.trunc(Number(input.completionTokens) || 0))
    this.db
      .prepare(
        `INSERT INTO node_usage_stats
           (day, owner_id, channel_key, prompt_tokens, completion_tokens, call_count)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(day, owner_id, channel_key) DO UPDATE SET
           prompt_tokens = node_usage_stats.prompt_tokens + excluded.prompt_tokens,
           completion_tokens = node_usage_stats.completion_tokens + excluded.completion_tokens,
           call_count = node_usage_stats.call_count + 1`,
      )
      .run(day, ownerId, channelKey, prompt, completion)
  }

  recordAttentionRoute(input: { ownerId: string; route: string; createdAt?: string }): void {
    this.assertOpen()
    const ownerId = input.ownerId.trim()
    const route = input.route.trim()
    if (!ownerId || !route) return
    const day = this.dayOf(input.createdAt)
    this.db
      .prepare(
        `INSERT INTO node_attention_stats (day, owner_id, route, count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(day, owner_id, route) DO UPDATE SET
           count = node_attention_stats.count + 1`,
      )
      .run(day, ownerId, route)
  }

  /**
   * Record one peer transport interaction. This table is node-private: it is
   * exposed only through the administrator summary and never carries message
   * text, peer names, or anything derived from content.
   */
  recordPeerMetric(input: {
    peerNodeId: string
    transport?: string
    requests?: number
    latencyMs?: number
    bytesSent?: number
    bytesReceived?: number
    dedupHits?: number
    outboxRetries?: number
    createdAt?: string
  }): void {
    this.assertOpen()
    const peerNodeId = input.peerNodeId.trim()
    const transport = input.transport?.trim() || 'direct'
    if (!peerNodeId) return
    const day = this.dayOf(input.createdAt)
    const requests = Math.max(0, Math.trunc(Number(input.requests) || 0))
    const latency = Math.max(0, Math.trunc(Number(input.latencyMs) || 0))
    const sent = Math.max(0, Math.trunc(Number(input.bytesSent) || 0))
    const received = Math.max(0, Math.trunc(Number(input.bytesReceived) || 0))
    const dedup = Math.max(0, Math.trunc(Number(input.dedupHits) || 0))
    const retries = Math.max(0, Math.trunc(Number(input.outboxRetries) || 0))
    this.db
      .prepare(
        `INSERT INTO node_peer_stats
           (day, peer_node_id, transport, requests, latency_ms_sum, bytes_sent,
            bytes_received, dedup_hits, outbox_retries)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, peer_node_id, transport) DO UPDATE SET
           requests = node_peer_stats.requests + excluded.requests,
           latency_ms_sum = node_peer_stats.latency_ms_sum + excluded.latency_ms_sum,
           bytes_sent = node_peer_stats.bytes_sent + excluded.bytes_sent,
           bytes_received = node_peer_stats.bytes_received + excluded.bytes_received,
           dedup_hits = node_peer_stats.dedup_hits + excluded.dedup_hits,
           outbox_retries = node_peer_stats.outbox_retries + excluded.outbox_retries`,
      )
      .run(day, peerNodeId, transport, requests, latency, sent, received, dedup, retries)
  }

  getRoomAnalytics(
    roomId: string,
    options: { days?: number; storageStats?: RoomStorageStats } = {},
  ): RoomAnalyticsReport {
    this.assertOpen()
    const id = roomId.trim()
    const days = normalizeDays(options.days)
    const today = this.now()
    const since = new Date(today.getTime() - (days - 1) * 24 * 60 * 60 * 1000)
    const sinceDay = utcDay(since)
    const rows = this.db
      .prepare(
        `SELECT day, message_count, thread_message_count, edit_count, reaction_count,
                attachment_count, attachment_bytes
         FROM room_daily_stats
         WHERE room_id = ? AND day >= ?
         ORDER BY day ASC`,
      )
      .all(id, sinceDay) as Array<Record<string, unknown>>
    const byDay = new Map(rows.map((row) => [String(row['day'] ?? ''), row]))
    const daily: RoomDailyAnalytics[] = []
    const totals = emptyTotals()
    const cursor = new Date(`${sinceDay}T00:00:00.000Z`)
    const last = utcDay(today)
    for (;;) {
      const day = utcDay(cursor)
      const row = byDay.get(day)
      const entry: RoomDailyAnalytics = {
        day,
        message_count: Number(row?.['message_count'] ?? 0),
        thread_message_count: Number(row?.['thread_message_count'] ?? 0),
        edit_count: Number(row?.['edit_count'] ?? 0),
        reaction_count: Number(row?.['reaction_count'] ?? 0),
        attachment_count: Number(row?.['attachment_count'] ?? 0),
        attachment_bytes: Number(row?.['attachment_bytes'] ?? 0),
      }
      daily.push(entry)
      totals.message_count += entry.message_count
      totals.thread_message_count += entry.thread_message_count
      totals.edit_count += entry.edit_count
      totals.reaction_count += entry.reaction_count
      totals.attachment_count += entry.attachment_count
      totals.attachment_bytes += entry.attachment_bytes
      if (day >= last) break
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
    const topMembers = this.db
      .prepare(
        `SELECT member_id, speaker_kind, message_count, last_active_at
         FROM room_member_stats
         WHERE room_id = ? AND last_active_at >= ?
         ORDER BY message_count DESC, member_id ASC
         LIMIT 10`,
      )
      .all(id, dayStart(sinceDay)) as Array<Record<string, unknown>>
    return {
      room_id: id,
      days,
      totals,
      daily,
      top_members: topMembers.map((row) => ({
        member_id: String(row['member_id'] ?? ''),
        speaker_kind: String(row['speaker_kind'] ?? ''),
        message_count: Number(row['message_count'] ?? 0),
        last_active_at: String(row['last_active_at'] ?? ''),
      })),
      storage: options.storageStats ?? { ...EMPTY_STORAGE, by_kind: {} },
    }
  }

  getNodeAnalyticsSummary(options: { days?: number } = {}): NodeAnalyticsSummary {
    this.assertOpen()
    const days = normalizeDays(options.days)
    const today = this.now()
    const sinceDay = utcDay(new Date(today.getTime() - (days - 1) * 24 * 60 * 60 * 1000))
    const usageRows = this.db
      .prepare(
        `SELECT owner_id, channel_key, SUM(prompt_tokens) AS prompt_tokens,
                SUM(completion_tokens) AS completion_tokens, SUM(call_count) AS call_count
         FROM node_usage_stats WHERE day >= ? GROUP BY owner_id, channel_key`,
      )
      .all(sinceDay) as Array<Record<string, unknown>>
    const ownerMap = new Map<string, NodeTokenAttribution>()
    const channelMap = new Map<string, NodeChannelAttribution>()
    let promptTokens = 0
    let completionTokens = 0
    let callCount = 0
    for (const row of usageRows) {
      const ownerId = String(row['owner_id'] ?? '')
      const channelKey = String(row['channel_key'] ?? '')
      const prompt = Number(row['prompt_tokens'] ?? 0)
      const completion = Number(row['completion_tokens'] ?? 0)
      const calls = Number(row['call_count'] ?? 0)
      promptTokens += prompt
      completionTokens += completion
      callCount += calls
      const owner = ownerMap.get(ownerId) ?? {
        owner_id: ownerId,
        prompt_tokens: 0,
        completion_tokens: 0,
        call_count: 0,
      }
      owner.prompt_tokens += prompt
      owner.completion_tokens += completion
      owner.call_count += calls
      ownerMap.set(ownerId, owner)
      const channel = channelMap.get(channelKey) ?? {
        channel_key: channelKey,
        prompt_tokens: 0,
        completion_tokens: 0,
        call_count: 0,
      }
      channel.prompt_tokens += prompt
      channel.completion_tokens += completion
      channel.call_count += calls
      channelMap.set(channelKey, channel)
    }
    const attentionRows = this.db
      .prepare(
        `SELECT route, SUM(count) AS total FROM node_attention_stats
         WHERE day >= ? GROUP BY route ORDER BY total DESC, route ASC`,
      )
      .all(sinceDay) as Array<Record<string, unknown>>
    const activityRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(message_count), 0) AS message_count,
                COALESCE(SUM(thread_message_count), 0) AS thread_message_count,
                COALESCE(SUM(edit_count), 0) AS edit_count,
                COALESCE(SUM(reaction_count), 0) AS reaction_count,
                COALESCE(SUM(attachment_count), 0) AS attachment_count,
                COALESCE(SUM(attachment_bytes), 0) AS attachment_bytes
         FROM room_daily_stats WHERE day >= ?`,
      )
      .get(sinceDay) as Record<string, unknown> | undefined
    const roomActivity = emptyTotals()
    for (const key of Object.keys(roomActivity) as Array<keyof RoomAnalyticsTotals>) {
      roomActivity[key] = Number(activityRow?.[key] ?? 0)
    }
    const peerRows = this.db
      .prepare(
        `SELECT peer_node_id, transport,
                SUM(requests) AS requests,
                SUM(latency_ms_sum) AS latency_ms_sum,
                SUM(bytes_sent) AS bytes_sent,
                SUM(bytes_received) AS bytes_received,
                SUM(dedup_hits) AS dedup_hits,
                SUM(outbox_retries) AS outbox_retries
         FROM node_peer_stats
         WHERE day >= ?
         GROUP BY peer_node_id, transport
         ORDER BY peer_node_id ASC, transport ASC`,
      )
      .all(sinceDay) as Array<Record<string, unknown>>
    return {
      days,
      since_day: sinceDay,
      token_usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        call_count: callCount,
      },
      by_owner: [...ownerMap.values()].sort(
        (a, b) => b.prompt_tokens + b.completion_tokens - (a.prompt_tokens + a.completion_tokens),
      ),
      by_channel: [...channelMap.values()].sort(
        (a, b) => b.prompt_tokens + b.completion_tokens - (a.prompt_tokens + a.completion_tokens),
      ),
      attention_routes: attentionRows.map((row) => ({
        route: String(row['route'] ?? ''),
        count: Number(row['total'] ?? 0),
      })),
      room_activity: roomActivity,
      peers: peerRows.map((row) => ({
        peer_node_id: String(row['peer_node_id'] ?? ''),
        transport: String(row['transport'] ?? ''),
        requests: Number(row['requests'] ?? 0),
        latency_ms_sum: Number(row['latency_ms_sum'] ?? 0),
        bytes_sent: Number(row['bytes_sent'] ?? 0),
        bytes_received: Number(row['bytes_received'] ?? 0),
        dedup_hits: Number(row['dedup_hits'] ?? 0),
        outbox_retries: Number(row['outbox_retries'] ?? 0),
      })),
    }
  }

  deleteRoomAnalytics(roomId: string): void {
    this.assertOpen()
    const id = roomId.trim()
    if (!id) return
    this.db.prepare('DELETE FROM room_daily_stats WHERE room_id = ?').run(id)
    this.db.prepare('DELETE FROM room_member_stats WHERE room_id = ?').run(id)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
