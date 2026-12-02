import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isAttentionMode, type AttentionMode } from './types.js'

export type MailboxSpeakerKind = 'user' | 'main' | 'sprite' | 'bubble' | 'local_agent' | 'system'

export interface MailboxMessage {
  id: number
  channel_key: string
  seq: number
  message_id: string
  channel_label: string
  speaker_kind: MailboxSpeakerKind
  speaker_id: string
  speaker_name: string
  content: string
  attachments: unknown[]
  mentions: string[]
  extra: Record<string, unknown>
  created_at: string
}

export interface MailboxMessageInput {
  channel_key: string
  channel_label: string
  speaker_kind: MailboxSpeakerKind
  speaker_id: string
  speaker_name: string
  content: string
  attachments?: unknown[]
  mentions?: string[]
  extra?: Record<string, unknown>
  message_id?: string
  created_at?: string
}

export interface MailboxCursor {
  owner_id: string
  channel_key: string
  last_read_seq: number
  attention_mode: AttentionMode
  locked: boolean
  updated_at: string
}

export interface UnreadChannelSummary {
  channel_key: string
  channel_label: string
  unread_count: number
  latest_seq: number
  last_read_seq: number
  mention_count: number
  latest_speakers: string[]
  latest_at: string
  attention_mode: AttentionMode
  locked: boolean
}

export interface ReadUnreadResult {
  messages: MailboxMessage[]
  cursor: MailboxCursor
  has_more: boolean
}

export interface MailboxStoreOptions {
  /** Explicit database file (`:memory:` for tests). */
  filePath?: string
  /** Convenience path: `<dataDir>/attention/mailbox.sqlite`. */
  dataDir?: string
  /** Observes cursor writes so the HTTP/SSE layer can publish them. */
  onCursorChange?: (cursor: MailboxCursor, reason: 'read' | 'mode') => void
}

const DEFAULT_ATTENTION_MODE: AttentionMode = 'immediate'
const ATTENTION_PIN_ID = 'unread_notifications'

/** The canonical mailbox database location for an instance. */
export function mailboxDatabasePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'attention', 'mailbox.sqlite')
}

function nowIso(): string {
  return new Date().toISOString()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function parseUnknownArray(raw: unknown): unknown[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    return asRecord(JSON.parse(raw) as unknown)
  } catch {
    return {}
  }
}

function normalizeMode(raw: unknown): AttentionMode {
  return isAttentionMode(raw) ? raw : DEFAULT_ATTENTION_MODE
}

function ownerMentionTokens(ownerId: string): string[] {
  const tokens = new Set<string>([ownerId, `@${ownerId}`])
  if (ownerId.startsWith('sprite:')) {
    const bare = ownerId.slice('sprite:'.length)
    tokens.add(bare)
    tokens.add(`@${bare}`)
  }
  return [...tokens]
}

function mentionsOwner(mentions: readonly string[], ownerId: string): boolean {
  const wanted = new Set(ownerMentionTokens(ownerId).map((token) => token.trim().toLowerCase()))
  return mentions.some((mention) => wanted.has(mention.trim().toLowerCase()))
}

function rowToMessage(row: Record<string, unknown>): MailboxMessage {
  return {
    id: Number(row['id'] ?? 0),
    channel_key: String(row['channel_key'] ?? ''),
    seq: Number(row['seq'] ?? 0),
    message_id: String(row['message_id'] ?? ''),
    channel_label: String(row['channel_label'] ?? ''),
    speaker_kind: String(row['speaker_kind'] ?? 'system') as MailboxSpeakerKind,
    speaker_id: String(row['speaker_id'] ?? ''),
    speaker_name: String(row['speaker_name'] ?? ''),
    content: String(row['content'] ?? ''),
    attachments: parseUnknownArray(row['attachments_json']),
    mentions: parseStringArray(row['mentions_json']),
    extra: parseRecord(row['extra_json']),
    created_at: String(row['created_at'] ?? ''),
  }
}

function rowToCursor(row: Record<string, unknown>): MailboxCursor {
  return {
    owner_id: String(row['owner_id'] ?? ''),
    channel_key: String(row['channel_key'] ?? ''),
    last_read_seq: Number(row['last_read_seq'] ?? 0),
    attention_mode: normalizeMode(row['attention_mode']),
    locked: Number(row['locked'] ?? 0) !== 0,
    updated_at: String(row['updated_at'] ?? ''),
  }
}

/**
 * Node 24+ unified ordered mailbox. Every inbound message of every channel is
 * appended here first, which gives each `channel_key` a stable monotonic `seq`
 * and lets each owner keep an independent read cursor, delivery mode, and L0
 * lock.
 */
export class MailboxStore {
  private readonly db: DatabaseSync
  private readonly filePath: string
  private readonly onCursorChange: ((cursor: MailboxCursor, reason: 'read' | 'mode') => void) | null
  private closed = false

  constructor(options: string | MailboxStoreOptions = {}) {
    const resolved = typeof options === 'string' ? { filePath: options } : options
    const direct = resolved.filePath?.trim()
    let filePath: string
    if (direct) {
      filePath =
        direct !== ':memory:' && existsSync(direct) && statSync(direct).isDirectory()
          ? mailboxDatabasePath(direct)
          : direct
    } else {
      filePath = resolved.dataDir?.trim() ? mailboxDatabasePath(resolved.dataDir) : ':memory:'
    }
    if (filePath !== ':memory:')
      mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true })
    this.filePath = filePath
    this.onCursorChange = resolved.onCursorChange ?? null
    this.db = new DatabaseSync(filePath)
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        channel_label TEXT NOT NULL,
        speaker_kind TEXT NOT NULL,
        speaker_id TEXT NOT NULL,
        speaker_name TEXT NOT NULL,
        content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        extra_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(channel_key, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_mailbox_messages_channel_seq
        ON mailbox_messages(channel_key, seq);
      CREATE INDEX IF NOT EXISTS idx_mailbox_messages_created_at
        ON mailbox_messages(created_at);
      CREATE TABLE IF NOT EXISTS mailbox_cursors (
        owner_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        attention_mode TEXT NOT NULL DEFAULT 'immediate',
        locked INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, channel_key)
      );
    `)
  }

  get databasePath(): string {
    return this.filePath
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MailboxStore is closed')
  }

  private findMessageById(messageId: string): MailboxMessage | null {
    const row = this.db
      .prepare('SELECT * FROM mailbox_messages WHERE message_id = ?')
      .get(messageId) as Record<string, unknown> | undefined
    return row ? rowToMessage(row) : null
  }

  appendMessage(input: MailboxMessageInput): MailboxMessage {
    this.assertOpen()
    const channelKey = input.channel_key.trim()
    const channelLabel = input.channel_label.trim() || channelKey
    const speakerId = input.speaker_id.trim()
    const speakerName = input.speaker_name.trim() || speakerId
    if (!channelKey) throw new Error('mailbox message requires channel_key')
    if (!speakerId) throw new Error('mailbox message requires speaker_id')
    const requestedId = input.message_id?.trim()
    if (requestedId) {
      const existing = this.findMessageById(requestedId)
      if (existing) return existing
    }
    const messageId = requestedId || `mbx_${randomBytes(10).toString('hex')}`
    const createdAt = input.created_at?.trim() || nowIso()
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const mentions = (input.mentions ?? []).map((value) => String(value).trim()).filter(Boolean)
    const extra = asRecord(input.extra)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const maxRow = this.db
        .prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM mailbox_messages WHERE channel_key = ?',
        )
        .get(channelKey) as Record<string, unknown>
      const seq = Number(maxRow['max_seq'] ?? 0) + 1
      const result = this.db
        .prepare(
          `INSERT INTO mailbox_messages (
            channel_key, seq, message_id, channel_label, speaker_kind, speaker_id,
            speaker_name, content, attachments_json, mentions_json, extra_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          channelKey,
          seq,
          messageId,
          channelLabel,
          input.speaker_kind,
          speakerId,
          speakerName,
          input.content,
          JSON.stringify(attachments),
          JSON.stringify(mentions),
          JSON.stringify(extra),
          createdAt,
        )
      this.db.exec('COMMIT')
      return {
        id: Number(result.lastInsertRowid),
        channel_key: channelKey,
        seq,
        message_id: messageId,
        channel_label: channelLabel,
        speaker_kind: input.speaker_kind,
        speaker_id: speakerId,
        speaker_name: speakerName,
        content: input.content,
        attachments,
        mentions,
        extra,
        created_at: createdAt,
      }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  listMessages(
    channelKey: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): MailboxMessage[] {
    this.assertOpen()
    const afterSeq = Number.isFinite(options.afterSeq) ? Math.max(0, Number(options.afterSeq)) : 0
    const rawLimit = Number(options.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 100
    const rows = this.db
      .prepare(
        `SELECT * FROM mailbox_messages
         WHERE channel_key = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(channelKey.trim(), afterSeq, limit) as Array<Record<string, unknown>>
    return rows.map(rowToMessage)
  }

  latestSeq(channelKey: string): number {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS latest FROM mailbox_messages WHERE channel_key = ?')
      .get(channelKey.trim()) as Record<string, unknown>
    return Number(row['latest'] ?? 0)
  }

  getCursor(ownerId: string, channelKey: string): MailboxCursor {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT * FROM mailbox_cursors WHERE owner_id = ? AND channel_key = ?')
      .get(ownerId.trim(), channelKey.trim()) as Record<string, unknown> | undefined
    if (row) return rowToCursor(row)
    return {
      owner_id: ownerId.trim(),
      channel_key: channelKey.trim(),
      last_read_seq: 0,
      attention_mode: DEFAULT_ATTENTION_MODE,
      locked: false,
      updated_at: '',
    }
  }

  markRead(ownerId: string, channelKey: string, upToSeq: number): MailboxCursor {
    this.assertOpen()
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    if (!owner || !channel) throw new Error('markRead requires owner_id and channel_key')
    const latest = this.latestSeq(channel)
    const requested = Number.isFinite(upToSeq) ? Math.max(0, Math.trunc(upToSeq)) : 0
    const current = this.getCursor(owner, channel)
    const next = Math.max(current.last_read_seq, Math.min(latest, requested))
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO mailbox_cursors
          (owner_id, channel_key, last_read_seq, attention_mode, locked, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, channel_key) DO UPDATE SET
           last_read_seq = excluded.last_read_seq,
           updated_at = excluded.updated_at`,
      )
      .run(owner, channel, next, current.attention_mode, current.locked ? 1 : 0, now)
    const cursor = { ...current, last_read_seq: next, updated_at: now }
    this.onCursorChange?.(cursor, 'read')
    return cursor
  }

  setChannelMode(
    ownerId: string,
    channelKey: string,
    mode: AttentionMode,
    options: { locked?: boolean } = {},
  ): MailboxCursor {
    this.assertOpen()
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    if (!owner || !channel) throw new Error('setChannelMode requires owner_id and channel_key')
    if (!isAttentionMode(mode)) throw new Error(`invalid attention mode: ${String(mode)}`)
    const current = this.getCursor(owner, channel)
    const locked = options.locked === undefined ? current.locked : Boolean(options.locked)
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO mailbox_cursors
          (owner_id, channel_key, last_read_seq, attention_mode, locked, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, channel_key) DO UPDATE SET
           attention_mode = excluded.attention_mode,
           locked = excluded.locked,
           updated_at = excluded.updated_at`,
      )
      .run(owner, channel, current.last_read_seq, mode, locked ? 1 : 0, now)
    const cursor = { ...current, attention_mode: mode, locked, updated_at: now }
    this.onCursorChange?.(cursor, 'mode')
    return cursor
  }

  listCursorsForChannel(channelKey: string): MailboxCursor[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM mailbox_cursors WHERE channel_key = ? ORDER BY owner_id ASC')
      .all(channelKey.trim()) as Array<Record<string, unknown>>
    return rows.map(rowToCursor)
  }

  getUnreadSummaries(ownerId: string): UnreadChannelSummary[] {
    this.assertOpen()
    const owner = ownerId.trim()
    const cursors = this.db
      .prepare('SELECT * FROM mailbox_cursors WHERE owner_id = ?')
      .all(owner) as Array<Record<string, unknown>>
    const cursorByChannel = new Map(
      cursors.map((row) => [String(row['channel_key']), rowToCursor(row)]),
    )
    const channels = this.db
      .prepare(
        `SELECT channel_key, channel_label, MAX(seq) AS latest_seq, MAX(created_at) AS latest_at
         FROM mailbox_messages GROUP BY channel_key`,
      )
      .all() as Array<Record<string, unknown>>
    const byKey = new Map(channels.map((row) => [String(row['channel_key']), row]))
    for (const [key, cursor] of cursorByChannel) {
      if (!byKey.has(key)) {
        byKey.set(key, {
          channel_key: key,
          channel_label: cursor.channel_key,
          latest_seq: cursor.last_read_seq,
          latest_at: cursor.updated_at,
        })
      }
    }

    const summaries: UnreadChannelSummary[] = []
    for (const [channelKey, row] of byKey) {
      const cursor = cursorByChannel.get(channelKey)
      const lastRead = cursor?.last_read_seq ?? 0
      if (!cursor && Number(row['latest_seq'] ?? 0) <= 0) continue
      const latestSeq = Number(row['latest_seq'] ?? 0)
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS total, MIN(created_at) AS oldest
           FROM mailbox_messages WHERE channel_key = ? AND seq > ?`,
        )
        .get(channelKey, lastRead) as Record<string, unknown>
      const unread = Number(countRow['total'] ?? 0)
      if (unread <= 0 && !cursor) continue
      const latestRows = this.db
        .prepare(
          `SELECT speaker_name, seq, created_at, mentions_json
           FROM mailbox_messages WHERE channel_key = ? ORDER BY seq DESC LIMIT 50`,
        )
        .all(channelKey) as Array<Record<string, unknown>>
      const latestSpeakers: string[] = []
      for (const latest of latestRows) {
        const name = String(latest['speaker_name'] ?? '').trim()
        if (name && !latestSpeakers.includes(name)) latestSpeakers.push(name)
        if (latestSpeakers.length >= 3) break
      }
      const unreadRows = this.db
        .prepare(
          `SELECT mentions_json FROM mailbox_messages
           WHERE channel_key = ? AND seq > ? ORDER BY seq DESC LIMIT 5000`,
        )
        .all(channelKey, lastRead) as Array<Record<string, unknown>>
      let mentionCount = 0
      for (const unreadRow of unreadRows) {
        if (mentionsOwner(parseStringArray(unreadRow['mentions_json']), owner)) mentionCount += 1
      }
      summaries.push({
        channel_key: channelKey,
        channel_label: String(row['channel_label'] ?? channelKey),
        unread_count: unread,
        latest_seq: latestSeq,
        last_read_seq: lastRead,
        mention_count: mentionCount,
        latest_speakers: latestSpeakers,
        latest_at: String(row['latest_at'] ?? ''),
        attention_mode: cursor?.attention_mode ?? DEFAULT_ATTENTION_MODE,
        locked: cursor?.locked ?? false,
      })
    }
    return summaries.sort(
      (a, b) =>
        b.unread_count - a.unread_count ||
        b.latest_at.localeCompare(a.latest_at) ||
        a.channel_key.localeCompare(b.channel_key),
    )
  }

  readUnread(
    ownerId: string,
    channelKey: string,
    options: { limit?: number; markRead?: boolean } = {},
  ): ReadUnreadResult {
    this.assertOpen()
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    const rawLimit = Number(options.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 20
    const before = this.getCursor(owner, channel)
    const messages = this.listMessages(channel, {
      afterSeq: before.last_read_seq,
      limit: limit + 1,
    })
    const hasMore = messages.length > limit
    const page = messages.slice(0, limit)
    let cursor = before
    if (options.markRead !== false && page.length > 0) {
      cursor = this.markRead(owner, channel, page[page.length - 1]!.seq)
    }
    return { messages: page, cursor, has_more: hasMore }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

/** The system-managed pin id used by the router for the unread tray. */
export const ATTENTION_UNREAD_PIN_ID = ATTENTION_PIN_ID
