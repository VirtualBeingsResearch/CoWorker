import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tr } from '@coworker/i18n'
import { isAttentionMode, type AttentionMode } from './types.js'

export type MailboxSpeakerKind =
  'user' | 'main' | 'sprite' | 'bubble' | 'local_agent' | 'peer' | 'system'

export interface MessageEditRecord {
  version: number
  content: string
  edited_at: string
  edited_by: string
}

export interface ForwardedMessageSnapshot {
  source_channel?: string
  source_message_id?: string
  speaker_name: string
  content: string
  timestamp: string
}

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
  event_id: string
  reply_to_id: string | null
  thread_root_id: string | null
  edited_at: string | null
  edit_version: number
  edit_history?: MessageEditRecord[]
  recalled_at: string | null
  recalled_by: string | null
  forwarded_items?: ForwardedMessageSnapshot[]
  reactions?: Record<string, string[]>
  thread_reply_count?: number
  thread_latest_at?: string | null
  thread_latest_speaker?: string | null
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
  /** Canonical host sequence for a verified room event; other sources allocate a local sequence. */
  canonical_seq?: number
  /** Trusted delivery recipients, computed locally rather than copied from payload.extra. */
  recipient_owner_ids?: readonly string[]
  extra?: Record<string, unknown>
  message_id?: string
  created_at?: string
  event_id?: string
  reply_to_id?: string | null
  thread_root_id?: string | null
  forwarded_items?: ForwardedMessageSnapshot[]
}

// Stamped messages are visible only to their delivery recipients, even when
// two private conversations interleave in the same peer channel. Legacy public
// channels have no stamp; an IM address never treats an absent stamp as public.
const OWNER_VISIBLE = `((recipient_owner_ids_json IS NULL AND channel_key NOT LIKE 'peer:%'
  AND channel_key NOT LIKE 'room:%@%' AND channel_key NOT LIKE 'room_dm:%') OR EXISTS
  (SELECT 1 FROM json_each(recipient_owner_ids_json) WHERE value = ?))`

export interface MailboxListOptions {
  ownerId?: string
  tail?: number
  afterSeq?: number
  limit?: number
  minSeq?: number
  threadRootId?: string | null
  includeThreads?: boolean
  includeHistory?: boolean
  includeRecalled?: boolean
}

export interface MailboxSearchQuery {
  q?: string
  speakerId?: string
  hasAttachments?: boolean
  minSeq?: number
  afterTs?: string
  beforeTs?: string
  limit?: number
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

export interface MailboxImportResult {
  imported_messages: number
  skipped_messages: number
  imported_cursors: number
}

export interface MailboxStoreOptions {
  /** Explicit database file (`:memory:` for tests). */
  filePath?: string
  /** Convenience path: `<dataDir>/attention/mailbox.sqlite`. */
  dataDir?: string
  /** Local IM node ID used to recognize `<actor>@<node_id>` member mentions. */
  localImNodeId?: string
  /** Observes cursor writes so the HTTP/SSE layer can publish them. */
  onCursorChange?: (cursor: MailboxCursor, reason: 'read' | 'mode') => void
}

const DEFAULT_ATTENTION_MODE: AttentionMode = 'immediate'
const ATTENTION_PIN_ID = 'unread_notifications'
const MAILBOX_USER_VERSION = 3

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

function parseForwarded(raw: unknown): ForwardedMessageSnapshot[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: ForwardedMessageSnapshot[] = []
    for (const item of parsed) {
      const record = asRecord(item)
      const speakerName = typeof record['speaker_name'] === 'string' ? record['speaker_name'] : ''
      const content = typeof record['content'] === 'string' ? record['content'] : ''
      const timestamp = typeof record['timestamp'] === 'string' ? record['timestamp'] : ''
      if (!speakerName && !content) continue
      out.push({
        ...(typeof record['source_channel'] === 'string'
          ? { source_channel: record['source_channel'] }
          : {}),
        ...(typeof record['source_message_id'] === 'string'
          ? { source_message_id: record['source_message_id'] }
          : {}),
        speaker_name: speakerName,
        content,
        timestamp,
      })
    }
    return out
  } catch {
    return []
  }
}

function normalizeMode(raw: unknown): AttentionMode {
  return isAttentionMode(raw) ? raw : DEFAULT_ATTENTION_MODE
}

function ownerMentionTokens(ownerId: string, localNodeId?: string | null): string[] {
  const owner = ownerId.trim()
  if (!owner) return []
  const nodeId = localNodeId?.trim() || ''
  const tokens = new Set<string>([owner])
  if (nodeId) tokens.add(`${owner}@${nodeId}`)
  if (owner.startsWith('sprite:')) {
    const bare = owner.slice('sprite:'.length)
    if (bare) {
      tokens.add(bare)
      if (nodeId) tokens.add(`${bare}@${nodeId}`)
    }
  }
  return [...tokens]
}

/**
 * Checks whether a mention list targets `ownerId`, recognizing both bare actor
 * handles (`main`, `@main`, `spr_x`) and IM member IDs (`main@<localNodeId>`,
 * `sprite:spr_x@<localNodeId>`) without matching identically named actors on
 * other nodes.
 */
export function matchesOwnerMention(
  mentions: readonly string[],
  ownerId: string,
  localNodeId?: string | null,
): boolean {
  const wanted = new Set(
    ownerMentionTokens(ownerId, localNodeId).map((token) => token.trim().toLowerCase()),
  )
  if (wanted.size === 0) return false
  return mentions.some((mention) => wanted.has(mention.trim().replace(/^@/, '').toLowerCase()))
}

function rowToMessage(row: Record<string, unknown>): MailboxMessage {
  const messageId = String(row['message_id'] ?? '')
  const eventId = String(row['event_id'] ?? '').trim() || messageId
  const replyToId = row['reply_to_id']
  const threadRootId = row['thread_root_id']
  const editedAt = row['edited_at']
  const recalledAt = row['recalled_at']
  const recalledBy = row['recalled_by']
  return {
    id: Number(row['id'] ?? 0),
    channel_key: String(row['channel_key'] ?? ''),
    seq: Number(row['seq'] ?? 0),
    message_id: messageId,
    channel_label: String(row['channel_label'] ?? ''),
    speaker_kind: String(row['speaker_kind'] ?? 'system') as MailboxSpeakerKind,
    speaker_id: String(row['speaker_id'] ?? ''),
    speaker_name: String(row['speaker_name'] ?? ''),
    content: String(row['content'] ?? ''),
    attachments: parseUnknownArray(row['attachments_json']),
    mentions: parseStringArray(row['mentions_json']),
    extra: parseRecord(row['extra_json']),
    created_at: String(row['created_at'] ?? ''),
    event_id: eventId,
    reply_to_id: typeof replyToId === 'string' && replyToId ? replyToId : null,
    thread_root_id: typeof threadRootId === 'string' && threadRootId ? threadRootId : null,
    edited_at: typeof editedAt === 'string' && editedAt ? editedAt : null,
    edit_version: Math.max(0, Math.trunc(Number(row['edit_version'] ?? 0) || 0)),
    recalled_at: typeof recalledAt === 'string' && recalledAt ? recalledAt : null,
    recalled_by: typeof recalledBy === 'string' && recalledBy ? recalledBy : null,
    forwarded_items: parseForwarded(row['forwarded_json']),
    reactions: {},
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

/** Escape `%`, `_`, and the escape character itself for a LIKE predicate. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

/**
 * Wrap each whitespace-separated token as an FTS5 phrase. Quoting keeps
 * punctuation, operators (`* - : ( )`) and CJK text from being parsed as
 * syntax, so an arbitrary user query can never raise a SQLite syntax error.
 */
function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .split(/\s+/u)
    .map((token) => token.replace(/"/g, '').trim())
    .filter(Boolean)
  return tokens.map((token) => `"${token}"`).join(' ')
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
  private localImNodeId: string | null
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
    this.localImNodeId = resolved.localImNodeId?.trim() || null
    this.db = new DatabaseSync(filePath)
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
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
        event_id TEXT NOT NULL DEFAULT '',
        reply_to_id TEXT,
        thread_root_id TEXT,
        edited_at TEXT,
        edit_version INTEGER NOT NULL DEFAULT 0,
        recalled_at TEXT,
        recalled_by TEXT,
        forwarded_json TEXT NOT NULL DEFAULT '[]',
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
    this.migrate()
  }

  /**
   * Incremental `PRAGMA user_version` migration. The column check is defensive:
   * a pre-versioned database may already carry some columns (or none), and
   * `ALTER TABLE` must never throw a duplicate-column error.
   */
  private migrate(): void {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as
      Record<string, unknown> | undefined
    const version = Math.max(0, Math.trunc(Number(versionRow?.['user_version'] ?? 0)))
    const columns = new Set(
      (
        this.db.prepare('PRAGMA table_info(mailbox_messages)').all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row['name'] ?? '')),
    )
    const additions: Array<{ name: string; ddl: string }> = [
      { name: 'event_id', ddl: "event_id TEXT NOT NULL DEFAULT ''" },
      { name: 'recipient_owner_ids_json', ddl: 'recipient_owner_ids_json TEXT' },
      { name: 'reply_to_id', ddl: 'reply_to_id TEXT' },
      { name: 'thread_root_id', ddl: 'thread_root_id TEXT' },
      { name: 'edited_at', ddl: 'edited_at TEXT' },
      { name: 'edit_version', ddl: 'edit_version INTEGER NOT NULL DEFAULT 0' },
      { name: 'recalled_at', ddl: 'recalled_at TEXT' },
      { name: 'recalled_by', ddl: 'recalled_by TEXT' },
      { name: 'forwarded_json', ddl: "forwarded_json TEXT NOT NULL DEFAULT '[]'" },
    ]
    for (const addition of additions) {
      if (columns.has(addition.name)) continue
      this.db.exec(`ALTER TABLE mailbox_messages ADD COLUMN ${addition.ddl}`)
    }
    this.db.exec(`UPDATE mailbox_messages SET event_id = message_id WHERE event_id = ''`)
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_messages_event_id
         ON mailbox_messages(event_id)`,
    )
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_mailbox_messages_thread_root
         ON mailbox_messages(channel_key, thread_root_id, seq)`,
    )
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox_message_edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        edited_at TEXT NOT NULL,
        edited_by TEXT NOT NULL,
        UNIQUE(message_id, version)
      );
      CREATE TABLE IF NOT EXISTS mailbox_reactions (
        message_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, emoji, actor_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS mailbox_messages_fts USING fts5(
        content,
        speaker_name,
        channel_key UNINDEXED,
        message_id UNINDEXED,
        content='mailbox_messages',
        content_rowid='id',
        tokenize='unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS mailbox_messages_fts_ai AFTER INSERT ON mailbox_messages BEGIN
        INSERT INTO mailbox_messages_fts(rowid, content, speaker_name, channel_key, message_id)
        VALUES (new.id, new.content, new.speaker_name, new.channel_key, new.message_id);
      END;
      CREATE TRIGGER IF NOT EXISTS mailbox_messages_fts_ad AFTER DELETE ON mailbox_messages BEGIN
        INSERT INTO mailbox_messages_fts(
          mailbox_messages_fts, rowid, content, speaker_name, channel_key, message_id
        ) VALUES (
          'delete', old.id, old.content, old.speaker_name, old.channel_key, old.message_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS mailbox_messages_fts_au
        AFTER UPDATE OF content, speaker_name, recalled_at ON mailbox_messages BEGIN
        INSERT INTO mailbox_messages_fts(
          mailbox_messages_fts, rowid, content, speaker_name, channel_key, message_id
        ) VALUES (
          'delete', old.id, old.content, old.speaker_name, old.channel_key, old.message_id
        );
        INSERT INTO mailbox_messages_fts(rowid, content, speaker_name, channel_key, message_id)
        VALUES (new.id, new.content, new.speaker_name, new.channel_key, new.message_id);
      END;
    `)
    if (version < MAILBOX_USER_VERSION) {
      // Rebuild once so rows that predate the FTS table are searchable, and so
      // a partially synced index converges instead of drifting.
      this.db.exec(`INSERT INTO mailbox_messages_fts(mailbox_messages_fts) VALUES('rebuild')`)
      this.db.exec(`PRAGMA user_version = ${MAILBOX_USER_VERSION}`)
    }
  }

  get databasePath(): string {
    return this.filePath
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MailboxStore is closed')
  }

  /**
   * Batched hydration: reactions, edit history, and thread roll-ups are loaded
   * with a bounded number of queries regardless of page size.
   */
  private hydrate(rows: Array<Record<string, unknown>>, includeHistory = true): MailboxMessage[] {
    const messages = rows.map(rowToMessage)
    if (messages.length === 0) return messages
    const messageIds = messages.map((message) => message.message_id)
    const placeholders = messageIds.map(() => '?').join(', ')

    const reactionRows = this.db
      .prepare(
        `SELECT message_id, emoji, actor_id FROM mailbox_reactions
         WHERE message_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...messageIds) as Array<Record<string, unknown>>
    for (const row of reactionRows) {
      const message = messages.find(
        (candidate) => candidate.message_id === String(row['message_id'] ?? ''),
      )
      if (!message) continue
      const emoji = String(row['emoji'] ?? '')
      const actor = String(row['actor_id'] ?? '')
      if (!emoji || !actor) continue
      const bucket = (message.reactions ??= {})
      ;(bucket[emoji] ??= []).push(actor)
    }

    const editRows = includeHistory
      ? (this.db
          .prepare(
            `SELECT message_id, version, content, edited_at, edited_by
             FROM mailbox_message_edits
             WHERE message_id IN (${placeholders})
             ORDER BY version ASC`,
          )
          .all(...messageIds) as Array<Record<string, unknown>>)
      : []
    for (const row of editRows) {
      const message = messages.find(
        (candidate) => candidate.message_id === String(row['message_id'] ?? ''),
      )
      if (!message || message.edit_version <= 0) continue
      ;(message.edit_history ??= []).push({
        version: Math.max(0, Math.trunc(Number(row['version'] ?? 0))),
        content: String(row['content'] ?? ''),
        edited_at: String(row['edited_at'] ?? ''),
        edited_by: String(row['edited_by'] ?? ''),
      })
    }

    // Thread roll-ups are computed from live rows so a recall or delete cannot
    // leave a stale reply counter behind.
    const channels = [...new Set(messages.map((message) => message.channel_key))]
    for (const channel of channels) {
      const channelMessages = messages.filter((message) => message.channel_key === channel)
      const channelIds = channelMessages.map((message) => message.message_id)
      const channelPlaceholders = channelIds.map(() => '?').join(', ')
      const threadRows = this.db
        .prepare(
          `SELECT thread_root_id, speaker_name, created_at
           FROM mailbox_messages
           WHERE channel_key = ? AND thread_root_id IN (${channelPlaceholders})
             AND recalled_at IS NULL
           ORDER BY seq ASC`,
        )
        .all(channel, ...channelIds) as Array<Record<string, unknown>>
      const stats = new Map<string, { count: number; speaker: string; at: string }>()
      for (const row of threadRows) {
        const rootId = String(row['thread_root_id'] ?? '')
        if (!rootId) continue
        const entry = stats.get(rootId) ?? { count: 0, speaker: '', at: '' }
        entry.count += 1
        entry.speaker = String(row['speaker_name'] ?? '')
        entry.at = String(row['created_at'] ?? '')
        stats.set(rootId, entry)
      }
      for (const message of channelMessages) {
        const entry = stats.get(message.message_id)
        if (!entry || entry.count <= 0) continue
        message.thread_reply_count = entry.count
        message.thread_latest_at = entry.at
        message.thread_latest_speaker = entry.speaker
      }
    }
    return messages
  }

  private findMessageRow(messageId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare('SELECT * FROM mailbox_messages WHERE message_id = ?')
      .get(messageId) as Record<string, unknown> | undefined
    return row ?? null
  }

  private findMessageByEventId(eventId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare('SELECT * FROM mailbox_messages WHERE event_id = ?')
      .get(eventId) as Record<string, unknown> | undefined
    return row ?? null
  }

  /** Full message enriched with reactions, edit history, and thread roll-ups. */
  getMessage(messageId: string): MailboxMessage | null {
    this.assertOpen()
    const row = this.findMessageRow(messageId.trim())
    if (!row) return null
    return this.hydrate([row])[0] ?? null
  }

  /**
   * Look up a message by its stable `event_id`. Used to deduplicate an event
   * that may already have arrived through a different transport (for example
   * the DSH bridge and a direct F2F peer link).
   */
  getMessageByEventId(eventId: string): MailboxMessage | null {
    this.assertOpen()
    const id = eventId.trim()
    if (!id) return null
    const row = this.findMessageByEventId(id)
    if (!row) return null
    return this.hydrate([row])[0] ?? null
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
      const existing = this.findMessageRow(requestedId)
      if (existing) return this.hydrate([existing])[0]!
    }
    const requestedEvent = input.event_id?.trim()
    if (requestedEvent) {
      const existing = this.findMessageByEventId(requestedEvent)
      if (existing) return this.hydrate([existing])[0]!
    }
    const messageId = requestedId || `mbx_${randomBytes(10).toString('hex')}`
    const eventId = requestedEvent || requestedId || messageId
    const createdAt = input.created_at?.trim() || nowIso()
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const mentions = (input.mentions ?? []).map((value) => String(value).trim()).filter(Boolean)
    const extra = asRecord(input.extra)
    const replyToId = input.reply_to_id?.trim() || null
    const threadRootId = input.thread_root_id?.trim() || null
    const forwarded = Array.isArray(input.forwarded_items) ? input.forwarded_items : []

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const maxRow = this.db
        .prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM mailbox_messages WHERE channel_key = ?',
        )
        .get(channelKey) as Record<string, unknown>
      const seq = input.canonical_seq ?? Number(maxRow['max_seq'] ?? 0) + 1
      if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('invalid canonical sequence')
      const result = this.db
        .prepare(
          `INSERT INTO mailbox_messages (
            channel_key, seq, message_id, channel_label, speaker_kind, speaker_id,
            speaker_name, content, attachments_json, mentions_json, extra_json, created_at,
            event_id, reply_to_id, thread_root_id, forwarded_json, recipient_owner_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          eventId,
          replyToId,
          threadRootId,
          JSON.stringify(forwarded),
          input.recipient_owner_ids ? JSON.stringify(input.recipient_owner_ids) : null,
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
        event_id: eventId,
        reply_to_id: replyToId,
        thread_root_id: threadRootId,
        edited_at: null,
        edit_version: 0,
        recalled_at: null,
        recalled_by: null,
        forwarded_items: forwarded,
        reactions: {},
      }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** Record durable actor delivery once. Never trust hints inside the envelope payload. */
  addRecipient(messageId: string, ownerId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE mailbox_messages
      SET recipient_owner_ids_json = json_insert(recipient_owner_ids_json, '$[#]', ?)
      WHERE message_id = ? AND recipient_owner_ids_json IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM json_each(recipient_owner_ids_json) WHERE value = ?
      )`,
        )
        .run(ownerId, messageId, ownerId).changes === 1
    )
  }

  listMessages(channelKey: string, options: MailboxListOptions = {}): MailboxMessage[] {
    this.assertOpen()
    const afterSeq = Number.isFinite(options.afterSeq) ? Math.max(0, Number(options.afterSeq)) : 0
    const minSeq = Number.isFinite(options.minSeq) ? Math.max(0, Number(options.minSeq)) : 0
    const tail = Number.isFinite(options.tail)
    const rawLimit = Number(tail ? options.tail : options.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 100
    const where: string[] = ['channel_key = ?', 'seq > ?', 'seq >= ?']
    const params: Array<string | number> = [channelKey.trim(), afterSeq, minSeq]
    if (options.ownerId !== undefined) {
      where.push(OWNER_VISIBLE)
      params.push(options.ownerId)
    }
    if (typeof options.threadRootId === 'string' && options.threadRootId.trim()) {
      where.push('thread_root_id = ?')
      params.push(options.threadRootId.trim())
    } else if (options.threadRootId === null || options.includeThreads === false) {
      where.push('thread_root_id IS NULL')
    }
    if (options.includeRecalled === false) {
      where.push('recalled_at IS NULL')
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM mailbox_messages
         WHERE ${where.join(' AND ')}
         ORDER BY seq ${tail ? 'DESC' : 'ASC'}
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>
    return this.hydrate(tail ? rows.reverse() : rows, options.includeHistory !== false)
  }

  /**
   * Full, untruncated transcript export for one channel, ordered by sequence.
   *
   * `hydrate` is used so the snapshot carries edit history, reactions, and
   * thread roll-ups instead of only the raw `mailbox_messages` row.
   */
  exportChannelMessages(channelKey: string): MailboxMessage[] {
    this.assertOpen()
    const channel = channelKey.trim()
    if (!channel) return []
    const rows = this.db
      .prepare(
        `SELECT * FROM mailbox_messages
         WHERE channel_key = ?
         ORDER BY seq ASC`,
      )
      .all(channel) as Array<Record<string, unknown>>
    return this.hydrate(rows)
  }

  /**
   * Import another host's channel snapshot.
   *
   * The import is transactional and idempotent: a message already present with
   * the same `event_id`, `message_id`, or `(channel_key, seq)` is skipped. The
   * `AFTER INSERT` FTS trigger keeps `mailbox_messages_fts` in sync, so the
   * insert below is enough to make imported text searchable. Read cursors only
   * move forward (`MAX`) and never regress.
   */
  importChannelSnapshot(
    channelKey: string,
    messages: readonly MailboxMessage[],
    cursors: readonly MailboxCursor[],
  ): MailboxImportResult {
    this.assertOpen()
    const channel = channelKey.trim()
    if (!channel) throw new Error('mailbox snapshot requires channel_key')
    const result: MailboxImportResult = {
      imported_messages: 0,
      skipped_messages: 0,
      imported_cursors: 0,
    }
    const existsEvent = this.db.prepare(
      `SELECT 1 AS present FROM mailbox_messages WHERE event_id = ? AND event_id <> ''`,
    )
    const existsMessage = this.db.prepare(
      'SELECT 1 AS present FROM mailbox_messages WHERE message_id = ?',
    )
    const existsSeq = this.db.prepare(
      'SELECT 1 AS present FROM mailbox_messages WHERE channel_key = ? AND seq = ?',
    )
    const insertMessage = this.db.prepare(
      `INSERT INTO mailbox_messages (
        channel_key, seq, message_id, channel_label, speaker_kind, speaker_id,
        speaker_name, content, attachments_json, mentions_json, extra_json, created_at,
        event_id, reply_to_id, thread_root_id, edited_at, edit_version,
        recalled_at, recalled_by, forwarded_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertEdit = this.db.prepare(
      `INSERT OR IGNORE INTO mailbox_message_edits
        (message_id, version, content, edited_at, edited_by)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const insertReaction = this.db.prepare(
      `INSERT OR IGNORE INTO mailbox_reactions (message_id, emoji, actor_id, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    const upsertCursor = this.db.prepare(
      `INSERT INTO mailbox_cursors
        (owner_id, channel_key, last_read_seq, attention_mode, locked, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, channel_key) DO UPDATE SET
         last_read_seq = MAX(mailbox_cursors.last_read_seq, excluded.last_read_seq),
         attention_mode = excluded.attention_mode,
         locked = excluded.locked,
         updated_at = excluded.updated_at`,
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const message of messages ?? []) {
        if (!message || typeof message !== 'object') {
          result.skipped_messages += 1
          continue
        }
        const messageId = String(message.message_id ?? '').trim()
        const eventId = String(message.event_id ?? '').trim()
        const seq = Math.max(0, Math.trunc(Number(message.seq) || 0))
        if (!messageId || seq <= 0) {
          result.skipped_messages += 1
          continue
        }
        const duplicate =
          (eventId !== '' && Boolean(existsEvent.get(eventId))) ||
          Boolean(existsMessage.get(messageId)) ||
          Boolean(existsSeq.get(channel, seq))
        if (duplicate) {
          result.skipped_messages += 1
          continue
        }
        insertMessage.run(
          channel,
          seq,
          messageId,
          String(message.channel_label ?? '').trim() || channel,
          String(message.speaker_kind ?? 'system'),
          String(message.speaker_id ?? ''),
          String(message.speaker_name ?? ''),
          String(message.content ?? ''),
          JSON.stringify(Array.isArray(message.attachments) ? message.attachments : []),
          JSON.stringify(Array.isArray(message.mentions) ? message.mentions : []),
          JSON.stringify(message.extra && typeof message.extra === 'object' ? message.extra : {}),
          String(message.created_at ?? '') || nowIso(),
          eventId || messageId,
          message.reply_to_id ?? null,
          message.thread_root_id ?? null,
          message.edited_at ?? null,
          Math.max(0, Math.trunc(Number(message.edit_version) || 0)),
          message.recalled_at ?? null,
          message.recalled_by ?? null,
          JSON.stringify(Array.isArray(message.forwarded_items) ? message.forwarded_items : []),
        )
        const editVersion = Math.max(0, Math.trunc(Number(message.edit_version) || 0))
        if (editVersion > 0 && Array.isArray(message.edit_history)) {
          for (const edit of message.edit_history) {
            if (!edit || typeof edit !== 'object') continue
            insertEdit.run(
              messageId,
              Math.max(0, Math.trunc(Number(edit.version) || 0)),
              String(edit.content ?? ''),
              String(edit.edited_at ?? '') || String(message.created_at ?? ''),
              String(edit.edited_by ?? ''),
            )
          }
        }
        if (message.reactions && typeof message.reactions === 'object') {
          for (const [emoji, actors] of Object.entries(message.reactions)) {
            if (!emoji || !Array.isArray(actors)) continue
            for (const actor of actors) {
              const actorId = String(actor ?? '').trim()
              if (!actorId) continue
              insertReaction.run(
                messageId,
                emoji,
                actorId,
                String(message.created_at ?? '') || nowIso(),
              )
            }
          }
        }
        result.imported_messages += 1
      }
      for (const cursor of cursors ?? []) {
        if (!cursor || typeof cursor !== 'object') continue
        const ownerId = String(cursor.owner_id ?? '').trim()
        if (!ownerId) continue
        const lastReadSeq = Math.max(0, Math.trunc(Number(cursor.last_read_seq) || 0))
        upsertCursor.run(
          ownerId,
          channel,
          lastReadSeq,
          normalizeMode(cursor.attention_mode),
          cursor.locked ? 1 : 0,
          String(cursor.updated_at ?? '') || nowIso(),
        )
        result.imported_cursors += 1
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return result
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

  /** First stamped sequence. Individual rows remain recipient-filtered. */
  getRecipientVisibilityFloor(ownerId: string, channelKey: string): number | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `
      SELECT MIN(seq) AS floor FROM mailbox_messages WHERE EXISTS (
        SELECT 1 FROM json_each(recipient_owner_ids_json) WHERE value = ?
      ) AND channel_key = ?
    `,
      )
      .get(ownerId.trim(), channelKey.trim())
    return row?.['floor'] == null ? null : Number(row['floor'])
  }

  setLocalImNodeId(nodeId: string | null): void {
    this.localImNodeId = nodeId?.trim() || null
  }

  getLocalImNodeId(): string | null {
    return this.localImNodeId
  }

  /**
   * Counts visible unread messages strictly before `beforeSeq` for `ownerId`
   * in `channelKey`, honoring both the owner's read cursor and `minSeq`.
   */
  countUnreadBefore(
    ownerId: string,
    channelKey: string,
    beforeSeq: number,
    minSeq = 0,
  ): { count: number; afterSeq: number; firstSeq: number | null; lastSeq: number | null } {
    this.assertOpen()
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    const cursor = this.getCursor(owner, channel)
    const floor = Math.max(0, (Number.isFinite(minSeq) ? Math.trunc(minSeq) : 0) - 1)
    const afterSeq = Math.max(cursor.last_read_seq, floor)
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= afterSeq + 1) {
      return { count: 0, afterSeq, firstSeq: null, lastSeq: null }
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, MIN(seq) AS first_seq, MAX(seq) AS last_seq
         FROM mailbox_messages
         WHERE channel_key = ? AND seq > ? AND seq < ? AND recalled_at IS NULL AND ${OWNER_VISIBLE}`,
      )
      .get(channel, afterSeq, beforeSeq, owner) as Record<string, unknown> | undefined
    const count = Number(row?.['total'] ?? 0)
    return {
      count,
      afterSeq,
      firstSeq: count > 0 && row?.['first_seq'] != null ? Number(row['first_seq']) : null,
      lastSeq: count > 0 && row?.['last_seq'] != null ? Number(row['last_seq']) : null,
    }
  }

  getUnreadSummaries(
    ownerId: string,
    getMinSeq?: (channelKey: string) => number | null,
  ): UnreadChannelSummary[] {
    this.assertOpen()
    const owner = ownerId.trim()
    const cursors = this.db
      .prepare('SELECT * FROM mailbox_cursors WHERE owner_id = ?')
      .all(owner) as Array<Record<string, unknown>>
    const cursorByChannel = new Map(
      cursors.map((row) => [String(row['channel_key']), rowToCursor(row)]),
    )
    const channels = this.db.prepare('SELECT DISTINCT channel_key FROM mailbox_messages').all()
    const keys = new Set([
      ...cursorByChannel.keys(),
      ...channels.map((row) => String(row['channel_key'])),
    ])
    const summaries: UnreadChannelSummary[] = []
    for (const channelKey of keys) {
      const minSeq = getMinSeq ? getMinSeq(channelKey) : 0
      if (minSeq === null) continue
      const cursor = cursorByChannel.get(channelKey)
      const lastRead = cursor?.last_read_seq ?? 0
      const unreadAfter = Math.max(lastRead, minSeq - 1)
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM mailbox_messages WHERE channel_key = ? AND seq > ? AND recalled_at IS NULL AND ${OWNER_VISIBLE}`,
        )
        .get(channelKey, unreadAfter, owner) as Record<string, unknown>
      const unread = Number(countRow['total'] ?? 0)
      if (unread <= 0 && !cursor) continue
      const latestRows = this.db
        .prepare(
          `SELECT channel_label, speaker_name, seq, created_at FROM mailbox_messages
           WHERE channel_key = ? AND seq >= ? AND ${OWNER_VISIBLE} ORDER BY seq DESC LIMIT 50`,
        )
        .all(channelKey, minSeq, owner) as Array<Record<string, unknown>>
      const latest = latestRows[0]
      const latestSpeakers: string[] = []
      for (const latest of latestRows) {
        const name = String(latest['speaker_name'] ?? '').trim()
        if (name && !latestSpeakers.includes(name)) latestSpeakers.push(name)
        if (latestSpeakers.length >= 3) break
      }
      const unreadRows = this.db
        .prepare(
          `SELECT mentions_json, extra_json FROM mailbox_messages
           WHERE channel_key = ? AND seq > ? AND recalled_at IS NULL AND ${OWNER_VISIBLE} ORDER BY seq DESC LIMIT 5000`,
        )
        .all(channelKey, unreadAfter, owner) as Array<Record<string, unknown>>
      let mentionCount = 0
      for (const unreadRow of unreadRows) {
        const extra = parseRecord(unreadRow['extra_json'])
        if (
          extra['mention_all'] === true ||
          matchesOwnerMention(
            parseStringArray(unreadRow['mentions_json']),
            owner,
            this.localImNodeId,
          )
        )
          mentionCount += 1
      }
      summaries.push({
        channel_key: channelKey,
        channel_label: String(latest?.['channel_label'] ?? channelKey),
        unread_count: unread,
        latest_seq: Number(latest?.['seq'] ?? 0),
        last_read_seq: lastRead >= minSeq ? lastRead : 0,
        mention_count: mentionCount,
        latest_speakers: latestSpeakers,
        latest_at: String(latest?.['created_at'] ?? ''),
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
    options: { limit?: number; markRead?: boolean; minSeq?: number } = {},
  ): ReadUnreadResult {
    this.assertOpen()
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    const rawLimit = Number(options.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 20
    const before = this.getCursor(owner, channel)
    // A member with `history_visible_from_seq` must never read a message that
    // predates its join boundary, even if its cursor is older.
    const floor = Math.max(0, (Number.isFinite(options.minSeq) ? Number(options.minSeq) : 1) - 1)
    const afterSeq = Math.max(before.last_read_seq, floor)
    const messages = this.listMessages(channel, {
      afterSeq,
      ownerId: owner,
      ...(Number.isFinite(options.minSeq) ? { minSeq: Number(options.minSeq) } : {}),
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

  /** Appends one edit snapshot and returns the enriched message. */
  editMessage(
    messageId: string,
    input: { content: string; editedBy: string; editedAt?: string },
  ): MailboxMessage {
    this.assertOpen()
    const id = messageId.trim()
    if (!id) throw new Error(tr('attention.mailbox.message_missing', { id: messageId }))
    const editedBy = input.editedBy?.trim()
    if (!editedBy) throw new Error(tr('attention.mailbox.editor_required'))
    const content = String(input.content ?? '')
    const editedAt = input.editedAt?.trim() || nowIso()
    const row = this.findMessageRow(id)
    if (!row) throw new Error(tr('attention.mailbox.message_missing', { id }))
    const original = rowToMessage(row)
    if (original.recalled_at) throw new Error(tr('attention.mailbox.message_recalled', { id }))
    const nextVersion = original.edit_version + 1

    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (original.edit_version === 0) {
        this.db
          .prepare(
            `INSERT INTO mailbox_message_edits
              (message_id, version, content, edited_at, edited_by)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(id, 0, original.content, original.created_at || editedAt, editedBy)
      }
      this.db
        .prepare(
          `INSERT INTO mailbox_message_edits
            (message_id, version, content, edited_at, edited_by)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, nextVersion, content, editedAt, editedBy)
      this.db
        .prepare(
          `UPDATE mailbox_messages
           SET content = ?, edited_at = ?, edit_version = ?
           WHERE message_id = ?`,
        )
        .run(content, editedAt, nextVersion, id)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return this.getMessage(id)!
  }

  /** Hides a message's text from listings and search while preserving its tombstone. */
  recallMessage(
    messageId: string,
    input: { recalledBy: string; recalledAt?: string },
  ): MailboxMessage {
    this.assertOpen()
    const id = messageId.trim()
    if (!id) throw new Error(tr('attention.mailbox.message_missing', { id: messageId }))
    const recalledBy = input.recalledBy?.trim()
    if (!recalledBy) throw new Error(tr('attention.mailbox.recaller_required'))
    const row = this.findMessageRow(id)
    if (!row) throw new Error(tr('attention.mailbox.message_missing', { id }))
    const existing = rowToMessage(row)
    if (existing.recalled_at) return this.getMessage(id)!
    const recalledAt = input.recalledAt?.trim() || nowIso()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `UPDATE mailbox_messages
           SET recalled_at = ?, recalled_by = ?, content = '',
               attachments_json = '[]', forwarded_json = '[]',
               mentions_json = '[]',
               extra_json = json_remove(extra_json, '$.mention_all')
           WHERE message_id = ?`,
        )
        .run(recalledAt, recalledBy, id)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return this.getMessage(id)!
  }

  toggleReaction(
    messageId: string,
    emoji: string,
    actorId: string,
    mode: 'toggle' | 'add' | 'remove' = 'toggle',
  ): { message: MailboxMessage; added: boolean } {
    this.assertOpen()
    const id = messageId.trim()
    const normalizedEmoji = String(emoji ?? '').trim()
    const actor = actorId.trim()
    if (!normalizedEmoji || normalizedEmoji.length > 32) {
      throw new Error(tr('attention.mailbox.reaction_invalid'))
    }
    if (!actor) throw new Error(tr('attention.mailbox.reaction_actor_required'))
    const row = this.findMessageRow(id)
    if (!row) throw new Error(tr('attention.mailbox.message_missing', { id }))
    if (rowToMessage(row).recalled_at)
      throw new Error(tr('attention.mailbox.message_recalled', { id }))
    if (mode !== 'toggle' && mode !== 'add' && mode !== 'remove') {
      throw new Error(tr('attention.mailbox.reaction_mode_invalid', { mode: String(mode) }))
    }
    const current = this.db
      .prepare(
        'SELECT 1 AS present FROM mailbox_reactions WHERE message_id = ? AND emoji = ? AND actor_id = ?',
      )
      .get(id, normalizedEmoji, actor) as Record<string, unknown> | undefined
    let added = Boolean(current)
    if (mode === 'add') {
      if (!current) {
        this.db
          .prepare(
            `INSERT INTO mailbox_reactions (message_id, emoji, actor_id, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(id, normalizedEmoji, actor, nowIso())
        added = true
      }
    } else if (mode === 'remove') {
      if (current) {
        this.db
          .prepare(
            'DELETE FROM mailbox_reactions WHERE message_id = ? AND emoji = ? AND actor_id = ?',
          )
          .run(id, normalizedEmoji, actor)
        added = false
      }
    } else if (current) {
      this.db
        .prepare(
          'DELETE FROM mailbox_reactions WHERE message_id = ? AND emoji = ? AND actor_id = ?',
        )
        .run(id, normalizedEmoji, actor)
      added = false
    } else {
      this.db
        .prepare(
          `INSERT INTO mailbox_reactions (message_id, emoji, actor_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, normalizedEmoji, actor, nowIso())
      added = true
    }
    return { message: this.getMessage(id)!, added }
  }

  /**
   * Room-scoped full-text search.
   *
   * The privacy boundary (`channel_key`, `recalled_at`, `seq >= minSeq`) is
   * always applied. Word-like queries use the maintained FTS5 index; because
   * the `unicode61` tokenizer treats a whole CJK run as one token, the same
   * predicate also falls back to `LIKE` so a substring such as `周报` still
   * matches `项目周报总结`.
   */
  searchMessages(channelKey: string, query: MailboxSearchQuery): MailboxMessage[] {
    this.assertOpen()
    const channel = channelKey.trim()
    const minSeq = Number.isFinite(query.minSeq) ? Math.max(0, Number(query.minSeq)) : 0
    const rawLimit = Number(query.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50
    const where: string[] = ['channel_key = ?', 'recalled_at IS NULL', 'seq >= ?']
    const params: Array<string | number> = [channel, minSeq]
    const q = typeof query.q === 'string' ? query.q.trim() : ''
    if (q) {
      const ftsQuery = sanitizeFtsQuery(q)
      const like = `%${escapeLike(q)}%`
      if (ftsQuery) {
        where.push(
          `(id IN (SELECT rowid FROM mailbox_messages_fts WHERE mailbox_messages_fts MATCH ?)
            OR content LIKE ? ESCAPE '\\'
            OR speaker_name LIKE ? ESCAPE '\\')`,
        )
        params.push(ftsQuery, like, like)
      } else {
        where.push(`(content LIKE ? ESCAPE '\\' OR speaker_name LIKE ? ESCAPE '\\')`)
        params.push(like, like)
      }
    }
    if (query.speakerId?.trim()) {
      const speaker = query.speakerId.trim()
      where.push(`(speaker_id = ? OR json_extract(extra_json, '$.member_id') = ?)`)
      params.push(speaker, speaker)
    }
    if (query.hasAttachments !== undefined) {
      where.push(query.hasAttachments ? `attachments_json <> '[]'` : `attachments_json = '[]'`)
    }
    if (query.afterTs?.trim()) {
      where.push('created_at > ?')
      params.push(query.afterTs.trim())
    }
    if (query.beforeTs?.trim()) {
      where.push('created_at < ?')
      params.push(query.beforeTs.trim())
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM mailbox_messages
         WHERE ${where.join(' AND ')}
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>
    return this.hydrate(rows)
  }

  /** Removes a deleted room's transcript, edits, reactions, and cursors. */
  deleteChannelMessages(channelKey: string): void {
    this.assertOpen()
    const channel = channelKey.trim()
    if (!channel) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `DELETE FROM mailbox_reactions
           WHERE message_id IN (SELECT message_id FROM mailbox_messages WHERE channel_key = ?)`,
        )
        .run(channel)
      this.db
        .prepare(
          `DELETE FROM mailbox_message_edits
           WHERE message_id IN (SELECT message_id FROM mailbox_messages WHERE channel_key = ?)`,
        )
        .run(channel)
      this.db.prepare('DELETE FROM mailbox_messages WHERE channel_key = ?').run(channel)
      this.db.prepare('DELETE FROM mailbox_cursors WHERE channel_key = ?').run(channel)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

/** The system-managed pin id used by the router for the unread tray. */
export const ATTENTION_UNREAD_PIN_ID = ATTENTION_PIN_ID
