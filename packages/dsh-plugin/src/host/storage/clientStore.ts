import { DatabaseSync } from 'node:sqlite'

/**
 * One message as persisted by the DSH Host's local Client cache.
 *
 * The shape is transport-neutral: the Hub maps teammate SSE payloads into it,
 * the Client reads the same fields back from `baseline` and history RPCs. It
 * intentionally mirrors `MailboxMessage` without importing the server package.
 */
export interface PersistedClientMessage {
  readonly coworkerId: string
  readonly channelId: string
  readonly messageId: string
  readonly eventId?: string
  readonly seq?: number
  readonly actor: string
  readonly actorName?: string
  readonly text?: string
  readonly timestamp: string
  readonly fromUser?: boolean
  readonly replyToId?: string | null
  readonly threadRootId?: string | null
  readonly editedAt?: string | null
  readonly editVersion?: number
  readonly editHistory?: readonly ClientEditRecord[]
  readonly recalledAt?: string | null
  readonly recalledBy?: string | null
  readonly forwardedItems?: readonly ClientForwardedItem[]
  readonly reactions?: Readonly<Record<string, readonly string[]>>
  readonly attachments?: readonly unknown[]
  readonly mentions?: readonly string[]
  readonly extra?: Readonly<Record<string, unknown>>
}

export interface ClientEditRecord {
  readonly version: number
  readonly content: string
  readonly edited_at: string
  readonly edited_by: string
}

export interface ClientForwardedItem {
  readonly speaker_name: string
  readonly content: string
  readonly timestamp: string
  readonly source_channel?: string
  readonly source_message_id?: string
}

/** A persisted message plus the parent-only thread rollup used by the transcript. */
export interface StoredClientMessage extends PersistedClientMessage {
  readonly channelId: string
  readonly text: string
  readonly actorName: string
  readonly fromUser: boolean
  readonly threadReplyCount: number
  readonly threadLatestAt: string | null
  readonly threadLatestSpeaker: string | null
}

export interface ClientChannelRecord {
  readonly coworkerId: string
  readonly channelId: string
  readonly kind: string
  readonly label: string
  readonly room: Record<string, unknown>
  readonly archivedReason: 'left' | 'kicked' | null
  readonly archivedAt: string | null
  readonly latestSeq: number
  readonly updatedAt: string
}

export interface ClientChannelUpsert {
  readonly kind: string
  readonly label: string
  readonly room?: Record<string, unknown>
  readonly latestSeq?: number
  readonly archivedReason?: 'left' | 'kicked' | null
}

export interface ClientListMessagesOptions {
  readonly limit?: number
  readonly threadRootId?: string | null
  readonly includeThreads?: boolean
}

export interface ClientSearchQuery {
  readonly q?: string
  readonly speakerId?: string
  readonly hasAttachments?: boolean
  readonly limit?: number
}

const CLIENT_USER_VERSION = 1
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function json(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  try {
    return JSON.stringify(value)
  } catch {
    return fallback
  }
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback
  try {
    const value = JSON.parse(raw) as T
    return value ?? fallback
  } catch {
    return fallback
  }
}

/** Escape `%`, `_`, and the escape character itself for a LIKE predicate. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

/**
 * Wrap each whitespace-separated token as an FTS5 phrase. Quoting keeps
 * punctuation, operators, and CJK runs from being parsed as query syntax, so
 * an arbitrary user query can never raise a SQLite syntax error.
 */
function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .split(/\s+/u)
    .map((token) => token.replace(/"/g, '').trim())
    .filter(Boolean)
  return tokens.map((token) => `"${token}"`).join(' ')
}

function rowToMessage(
  row: Record<string, unknown>,
  coworkerId: string,
  channelId: string,
): StoredClientMessage {
  const editHistory = parseJson<ClientEditRecord[]>(row['edit_history_json'], [])
  const forwardedItems = parseJson<ClientForwardedItem[]>(row['forwarded_json'], [])
  const reactions = parseJson<Record<string, string[]>>(row['reactions_json'], {})
  const attachments = parseJson<unknown[]>(row['attachments_json'], [])
  const mentions = parseJson<string[]>(row['mentions_json'], [])
  const extra = parseJson<Record<string, unknown>>(row['extra_json'], {})
  return {
    messageId: text(row['message_id']),
    coworkerId,
    channelId,
    ...(text(row['event_id']) ? { eventId: text(row['event_id']) } : {}),
    seq: numberValue(row['seq']),
    actor: text(row['actor'], 'main'),
    actorName: text(row['actor_name']),
    text: text(row['text']),
    timestamp: text(row['timestamp']),
    fromUser: numberValue(row['from_user']) === 1,
    replyToId: typeof row['reply_to_id'] === 'string' ? row['reply_to_id'] : null,
    threadRootId: typeof row['thread_root_id'] === 'string' ? row['thread_root_id'] : null,
    editedAt: typeof row['edited_at'] === 'string' ? row['edited_at'] : null,
    editVersion: numberValue(row['edit_version']),
    editHistory,
    recalledAt: typeof row['recalled_at'] === 'string' ? row['recalled_at'] : null,
    recalledBy: typeof row['recalled_by'] === 'string' ? row['recalled_by'] : null,
    forwardedItems,
    reactions,
    attachments,
    mentions,
    extra,
    threadReplyCount: numberValue(row['thread_reply_count']),
    threadLatestAt: typeof row['thread_latest_at'] === 'string' ? row['thread_latest_at'] : null,
    threadLatestSpeaker:
      typeof row['thread_latest_speaker'] === 'string' ? row['thread_latest_speaker'] : null,
  }
}

function rowToChannel(row: Record<string, unknown>): ClientChannelRecord {
  const reason = text(row['archived_reason'])
  return {
    coworkerId: text(row['coworker_id']),
    channelId: text(row['channel_id']),
    kind: text(row['kind'], 'group'),
    label: text(row['label']),
    room: parseJson<Record<string, unknown>>(row['room_json'], {}),
    archivedReason: reason === 'left' || reason === 'kicked' ? reason : null,
    archivedAt: typeof row['archived_at'] === 'string' ? row['archived_at'] : null,
    latestSeq: numberValue(row['latest_seq']),
    updatedAt: text(row['updated_at']),
  }
}

/**
 * `<dshHome>/coworker/cache/client.sqlite`: durable Client-side cache of room
 * metadata and message history.
 *
 * It is deliberately separate from `<dshHome>/coworker/local/<id>/`, which is
 * the teammate child's own data directory. This store is the *client's* view:
 * it survives DSH restarts, keeps archived (left/kicked) rooms readable, and
 * backs local full-text search even when the remote server is gone.
 */
export class ClientMessageStore {
  private readonly db: DatabaseSync
  private readonly filePath: string
  private closed = false

  constructor(options: string | { readonly filePath?: string } = ':memory:') {
    const raw = typeof options === 'string' ? options : (options.filePath ?? ':memory:')
    this.filePath = raw.trim() || ':memory:'
    if (this.filePath !== ':memory:') {
      // `node:fs` is imported lazily through `mkdirSync` only when a location is
      // needed; the database opens the file itself, so a caller that already
      // created the cache directory pays nothing extra here.
      this.db = new DatabaseSync(this.filePath)
    } else {
      this.db = new DatabaseSync(':memory:')
    }
    if (this.filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.migrate()
  }

  private migrate(): void {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as
      Record<string, unknown> | undefined
    const version = Math.max(0, Math.trunc(numberValue(versionRow?.['user_version'])))
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS client_channels (
        coworker_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        room_json TEXT NOT NULL DEFAULT '{}',
        archived_reason TEXT,
        archived_at TEXT,
        latest_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (coworker_id, channel_id)
      );

      CREATE TABLE IF NOT EXISTS client_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        coworker_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        event_id TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL DEFAULT 0,
        actor TEXT NOT NULL,
        actor_name TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL,
        from_user INTEGER NOT NULL DEFAULT 0,
        reply_to_id TEXT,
        thread_root_id TEXT,
        edited_at TEXT,
        edit_version INTEGER NOT NULL DEFAULT 0,
        edit_history_json TEXT NOT NULL DEFAULT '[]',
        recalled_at TEXT,
        recalled_by TEXT,
        forwarded_json TEXT NOT NULL DEFAULT '[]',
        reactions_json TEXT NOT NULL DEFAULT '{}',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        extra_json TEXT NOT NULL DEFAULT '{}',
        UNIQUE(coworker_id, channel_id, message_id)
      );

      CREATE INDEX IF NOT EXISTS client_messages_channel_seq
        ON client_messages(coworker_id, channel_id, seq, id);
      CREATE INDEX IF NOT EXISTS client_messages_thread
        ON client_messages(coworker_id, channel_id, thread_root_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS client_messages_fts USING fts5(
        text,
        actor_name,
        message_id,
        channel_id,
        content='client_messages',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS client_messages_fts_ai AFTER INSERT ON client_messages BEGIN
        INSERT INTO client_messages_fts(rowid, text, actor_name, message_id, channel_id)
        VALUES (new.id, new.text, new.actor_name, new.message_id, new.channel_id);
      END;

      CREATE TRIGGER IF NOT EXISTS client_messages_fts_ad AFTER DELETE ON client_messages BEGIN
        INSERT INTO client_messages_fts(
          client_messages_fts, rowid, text, actor_name, message_id, channel_id
        )
        VALUES (
          'delete', old.id, old.text, old.actor_name, old.message_id, old.channel_id
        );
      END;

      CREATE TRIGGER IF NOT EXISTS client_messages_fts_au
        AFTER UPDATE OF text, actor_name, channel_id ON client_messages BEGIN
        INSERT INTO client_messages_fts(
          client_messages_fts, rowid, text, actor_name, message_id, channel_id
        )
        VALUES (
          'delete', old.id, old.text, old.actor_name, old.message_id, old.channel_id
        );
        INSERT INTO client_messages_fts(rowid, text, actor_name, message_id, channel_id)
        VALUES (new.id, new.text, new.actor_name, new.message_id, new.channel_id);
      END;
    `)
    if (version < CLIENT_USER_VERSION) {
      // Rebuild once so rows written before the FTS index existed (or by an
      // interrupted migration) become searchable instead of silently missing.
      this.db.exec(`INSERT INTO client_messages_fts(client_messages_fts) VALUES('rebuild')`)
      this.db.exec(`PRAGMA user_version = ${CLIENT_USER_VERSION}`)
    }
  }

  /** Absolute database path, or `:memory:` for an ephemeral unit-test store. */
  get path(): string {
    return this.filePath
  }

  upsertChannel(coworkerId: string, channelId: string, input: ClientChannelUpsert): void {
    const now = new Date().toISOString()
    const existing = this.getChannel(coworkerId, channelId)
    this.db
      .prepare(
        `INSERT INTO client_channels (
           coworker_id, channel_id, kind, label, room_json,
           archived_reason, archived_at, latest_seq, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(coworker_id, channel_id) DO UPDATE SET
           kind = excluded.kind,
           label = excluded.label,
           room_json = excluded.room_json,
           archived_reason = COALESCE(excluded.archived_reason, client_channels.archived_reason),
           archived_at = CASE
             WHEN excluded.archived_reason IS NULL THEN client_channels.archived_at
             ELSE COALESCE(excluded.archived_at, client_channels.archived_at)
           END,
           latest_seq = MAX(client_channels.latest_seq, excluded.latest_seq),
           updated_at = excluded.updated_at`,
      )
      .run(
        coworkerId,
        channelId,
        input.kind,
        input.label,
        json(input.room, '{}'),
        input.archivedReason ?? null,
        input.archivedReason ? now : null,
        Math.max(0, Math.trunc(input.latestSeq ?? existing?.latestSeq ?? 0)),
        now,
      )
  }

  /**
   * Freeze a room as a read-only local archive while keeping every synced
   * message intact. `left` and `kicked` are the only reasons the UI renders.
   */
  archiveChannel(coworkerId: string, channelId: string, reason: 'left' | 'kicked'): void {
    const now = new Date().toISOString()
    const existing = this.getChannel(coworkerId, channelId)
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO client_channels (
             coworker_id, channel_id, kind, label, room_json,
             archived_reason, archived_at, latest_seq, updated_at
           ) VALUES (?, ?, 'group', ?, '{}', ?, ?, 0, ?)`,
        )
        .run(coworkerId, channelId, channelId, reason, now, now)
      return
    }
    this.db
      .prepare(
        `UPDATE client_channels
         SET archived_reason = ?, archived_at = ?, updated_at = ?
         WHERE coworker_id = ? AND channel_id = ?`,
      )
      .run(reason, now, now, coworkerId, channelId)
  }

  getChannel(coworkerId: string, channelId: string): ClientChannelRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM client_channels WHERE coworker_id = ? AND channel_id = ? LIMIT 1`)
      .get(coworkerId, channelId) as Record<string, unknown> | undefined
    return row ? rowToChannel(row) : null
  }

  listChannels(coworkerId: string): ClientChannelRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM client_channels WHERE coworker_id = ? ORDER BY updated_at ASC`)
      .all(coworkerId) as Array<Record<string, unknown>>
    return rows.map(rowToChannel)
  }

  listArchivedChannels(coworkerId: string): ClientChannelRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM client_channels
         WHERE coworker_id = ? AND archived_reason IS NOT NULL
         ORDER BY archived_at ASC`,
      )
      .all(coworkerId) as Array<Record<string, unknown>>
    return rows.map(rowToChannel)
  }

  isArchived(coworkerId: string, channelId: string): boolean {
    const channel = this.getChannel(coworkerId, channelId)
    return channel !== null && channel.archivedReason !== null
  }

  upsertMessage(message: PersistedClientMessage): void {
    const editVersion = Math.max(0, Math.trunc(message.editVersion ?? 0))
    this.db
      .prepare(
        `INSERT INTO client_messages (
           coworker_id, channel_id, message_id, event_id, seq, actor, actor_name,
           text, timestamp, from_user, reply_to_id, thread_root_id, edited_at,
           edit_version, edit_history_json, recalled_at, recalled_by,
           forwarded_json, reactions_json, attachments_json, mentions_json, extra_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(coworker_id, channel_id, message_id) DO UPDATE SET
           event_id = CASE WHEN excluded.event_id = '' THEN client_messages.event_id
                           ELSE excluded.event_id END,
           seq = MAX(client_messages.seq, excluded.seq),
           actor = excluded.actor,
           actor_name = CASE WHEN excluded.actor_name = '' THEN client_messages.actor_name
                             ELSE excluded.actor_name END,
           text = CASE
             WHEN client_messages.recalled_at IS NOT NULL THEN client_messages.text
             WHEN excluded.edit_version >= client_messages.edit_version THEN excluded.text
             ELSE client_messages.text
           END,
           timestamp = CASE WHEN client_messages.timestamp = '' THEN excluded.timestamp
                            ELSE client_messages.timestamp END,
           from_user = MAX(client_messages.from_user, excluded.from_user),
           reply_to_id = COALESCE(excluded.reply_to_id, client_messages.reply_to_id),
           thread_root_id = COALESCE(excluded.thread_root_id, client_messages.thread_root_id),
           edited_at = COALESCE(excluded.edited_at, client_messages.edited_at),
           edit_version = MAX(client_messages.edit_version, excluded.edit_version),
           edit_history_json = CASE
             WHEN excluded.edit_history_json <> '[]' THEN excluded.edit_history_json
             ELSE client_messages.edit_history_json
           END,
           recalled_at = COALESCE(excluded.recalled_at, client_messages.recalled_at),
           recalled_by = COALESCE(excluded.recalled_by, client_messages.recalled_by),
           forwarded_json = CASE
             WHEN client_messages.recalled_at IS NOT NULL THEN client_messages.forwarded_json
             WHEN excluded.forwarded_json <> '[]' THEN excluded.forwarded_json
             ELSE client_messages.forwarded_json
           END,
           reactions_json = CASE
             WHEN excluded.reactions_json <> '{}' THEN excluded.reactions_json
             ELSE client_messages.reactions_json
           END,
           attachments_json = CASE
             WHEN client_messages.recalled_at IS NOT NULL THEN client_messages.attachments_json
             WHEN excluded.attachments_json <> '[]' THEN excluded.attachments_json
             ELSE client_messages.attachments_json
           END,
           mentions_json = CASE
             WHEN excluded.mentions_json <> '[]' THEN excluded.mentions_json
             ELSE client_messages.mentions_json
           END,
           extra_json = CASE
             WHEN excluded.extra_json <> '{}' THEN excluded.extra_json
             ELSE client_messages.extra_json
           END`,
      )
      .run(
        message.coworkerId,
        message.channelId,
        message.messageId,
        message.eventId ?? '',
        Math.max(0, Math.trunc(message.seq ?? 0)),
        message.actor,
        message.actorName ?? '',
        message.text ?? '',
        message.timestamp,
        message.fromUser === true ? 1 : 0,
        message.replyToId ?? null,
        message.threadRootId ?? null,
        message.editedAt ?? null,
        editVersion,
        json(message.editHistory, '[]'),
        message.recalledAt ?? null,
        message.recalledBy ?? null,
        json(message.forwardedItems, '[]'),
        json(message.reactions, '{}'),
        json(message.attachments, '[]'),
        json(message.mentions, '[]'),
        json(message.extra, '{}'),
      )
  }

  upsertMessages(messages: readonly PersistedClientMessage[]): void {
    if (messages.length === 0) return
    this.transaction(() => {
      for (const message of messages) this.upsertMessage(message)
    })
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN')
    try {
      run()
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // A nested or already-aborted transaction is harmless here.
      }
      throw error
    }
  }

  private threadSelectSql(): string {
    return `(SELECT COUNT(*) FROM client_messages r
              WHERE r.coworker_id = m.coworker_id
                AND r.channel_id = m.channel_id
                AND r.thread_root_id = m.message_id
                AND r.recalled_at IS NULL) AS thread_reply_count,
            (SELECT r.timestamp FROM client_messages r
              WHERE r.coworker_id = m.coworker_id
                AND r.channel_id = m.channel_id
                AND r.thread_root_id = m.message_id
              ORDER BY r.seq DESC, r.id DESC LIMIT 1) AS thread_latest_at,
            (SELECT r.actor_name FROM client_messages r
              WHERE r.coworker_id = m.coworker_id
                AND r.channel_id = m.channel_id
                AND r.thread_root_id = m.message_id
              ORDER BY r.seq DESC, r.id DESC LIMIT 1) AS thread_latest_speaker`
  }

  /**
   * Newest `limit` messages of one channel, returned oldest-first.
   *
   * By default thread replies are omitted (`thread_root_id IS NULL`) and their
   * rollup is hydrated on the parent rows. Passing `includeThreads: true`
   * returns the flat transcript; passing `threadRootId` returns that thread.
   */
  listMessages(
    coworkerId: string,
    channelId: string,
    options: ClientListMessagesOptions = {},
  ): StoredClientMessage[] {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT)))
    const filters: string[] = ['coworker_id = ?', 'channel_id = ?']
    const params: Array<string | number> = [coworkerId, channelId]
    if (options.threadRootId !== undefined) {
      filters.push('thread_root_id IS ?')
      params.push(options.threadRootId ?? (null as unknown as string))
    } else if (options.includeThreads !== true) {
      filters.push('thread_root_id IS NULL')
    }
    const where = filters.join(' AND ')
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM client_messages
           WHERE ${where}
           ORDER BY seq DESC, id DESC
           LIMIT ?
         ) m
         ORDER BY m.seq ASC, m.id ASC`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>
    return this.hydrateThreads(rows)
  }

  /**
   * Every cached message of one channel, oldest first.
   *
   * A direct chat opens with the whole retained transcript instead of a newest
   * page, so scrolling to the top reaches the first line this installation
   * still has. Rooms page from the server instead and do not use this.
   */
  listAllMessages(
    coworkerId: string,
    channelId: string,
    options: { includeThreads?: boolean } = {},
  ): StoredClientMessage[] {
    const filters = ['coworker_id = ?', 'channel_id = ?']
    if (options.includeThreads !== true) filters.push('thread_root_id IS NULL')
    const rows = this.db
      .prepare(
        `SELECT id FROM client_messages
         WHERE ${filters.join(' AND ')}
         ORDER BY seq ASC, id ASC`,
      )
      .all(coworkerId, channelId) as Array<Record<string, unknown>>
    return this.hydrateThreads(rows)
  }

  /**
   * One cached message, or `null` when the channel never received it.
   *
   * Used to authorize a local recall: only the human's own line may be
   * retracted from the cache.
   */
  getMessage(coworkerId: string, channelId: string, messageId: string): StoredClientMessage | null {
    const row = this.db
      .prepare(
        `SELECT id FROM client_messages
         WHERE coworker_id = ? AND channel_id = ? AND message_id = ?
         LIMIT 1`,
      )
      .get(coworkerId, channelId, messageId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.hydrateThreads([row])[0] ?? null
  }

  /** Channels that still hold at least one message, most recently used first. */
  listMessageChannels(
    coworkerId: string,
  ): Array<{ channelId: string; messageCount: number; latestAt: string }> {
    const rows = this.db
      .prepare(
        `SELECT channel_id, COUNT(*) AS message_count, MAX(timestamp) AS latest_at
         FROM client_messages
         WHERE coworker_id = ?
         GROUP BY channel_id
         ORDER BY latest_at DESC`,
      )
      .all(coworkerId) as Array<Record<string, unknown>>
    return rows
      .map((row) => ({
        channelId: text(row['channel_id']),
        messageCount: numberValue(row['message_count']),
        latestAt: text(row['latest_at']),
      }))
      .filter((entry) => entry.channelId !== '')
  }

  private hydrateThreads(rows: Array<Record<string, unknown>>): StoredClientMessage[] {
    if (rows.length === 0) return []
    const hydrated = this.db
      .prepare(
        `SELECT m.*, ${this.threadSelectSql()}
         FROM client_messages m
         WHERE m.id IN (${rows.map(() => '?').join(', ')})`,
      )
      .all(...rows.map((row) => numberValue(row['id']))) as Array<Record<string, unknown>>
    const byId = new Map(hydrated.map((row) => [numberValue(row['id']), row]))
    return rows
      .map((row) => byId.get(numberValue(row['id'])) ?? row)
      .map((row) => rowToMessage(row, text(row['coworker_id']), text(row['channel_id'])))
  }

  latestSeq(coworkerId: string, channelId: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(seq) AS seq FROM client_messages WHERE coworker_id = ? AND channel_id = ?`,
      )
      .get(coworkerId, channelId) as Record<string, unknown> | undefined
    const stored = this.getChannel(coworkerId, channelId)?.latestSeq ?? 0
    return Math.max(stored, numberValue(row?.['seq']))
  }

  applyEdit(
    coworkerId: string,
    channelId: string,
    messageId: string,
    input: {
      readonly text: string
      readonly editedAt: string
      readonly editVersion: number
      readonly editHistory?: readonly ClientEditRecord[]
    },
  ): void {
    this.db
      .prepare(
        `UPDATE client_messages
         SET text = ?, edited_at = ?, edit_version = ?, edit_history_json = ?
         WHERE coworker_id = ? AND channel_id = ? AND message_id = ?`,
      )
      .run(
        input.text,
        input.editedAt,
        Math.max(0, Math.trunc(input.editVersion)),
        json(input.editHistory, '[]'),
        coworkerId,
        channelId,
        messageId,
      )
  }

  /**
   * Apply a recall locally. Text, attachments, and the forwarded bundle are
   * cleared together so recalled content can never reappear in search results
   * or in the transcript.
   */
  applyRecall(
    coworkerId: string,
    channelId: string,
    messageId: string,
    input: { readonly recalledAt: string; readonly recalledBy: string },
  ): void {
    this.db
      .prepare(
        `UPDATE client_messages
         SET recalled_at = ?, recalled_by = ?, text = '',
             attachments_json = '[]', forwarded_json = '[]'
         WHERE coworker_id = ? AND channel_id = ? AND message_id = ?`,
      )
      .run(input.recalledAt, input.recalledBy, coworkerId, channelId, messageId)
  }

  applyReactions(
    coworkerId: string,
    channelId: string,
    messageId: string,
    reactions: Readonly<Record<string, readonly string[]>>,
  ): void {
    this.db
      .prepare(
        `UPDATE client_messages SET reactions_json = ?
         WHERE coworker_id = ? AND channel_id = ? AND message_id = ?`,
      )
      .run(json(reactions, '{}'), coworkerId, channelId, messageId)
  }

  /**
   * Full-text search inside one channel, active or archived.
   *
   * Word-like queries use the maintained FTS5 index; because `unicode61` keeps
   * a whole CJK run as one token, the same predicate also falls back to `LIKE`
   * so a substring such as `周报` matches `项目周报总结`. Recalled messages are
   * always excluded.
   */
  searchMessages(
    coworkerId: string,
    channelId: string,
    query: ClientSearchQuery = {},
  ): StoredClientMessage[] {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(query.limit ?? 50)))
    const where: string[] = ['coworker_id = ?', 'channel_id = ?', 'recalled_at IS NULL']
    const params: Array<string | number> = [coworkerId, channelId]
    const q = query.q?.trim() ?? ''
    if (q) {
      const ftsQuery = sanitizeFtsQuery(q)
      const like = `%${escapeLike(q)}%`
      if (ftsQuery) {
        where.push(
          `(id IN (SELECT rowid FROM client_messages_fts
                    WHERE client_messages_fts MATCH ?)
            OR text LIKE ? ESCAPE '\\'
            OR actor_name LIKE ? ESCAPE '\\')`,
        )
        params.push(ftsQuery, like, like)
      } else {
        where.push(`(text LIKE ? ESCAPE '\\' OR actor_name LIKE ? ESCAPE '\\')`)
        params.push(like, like)
      }
    }
    if (query.speakerId?.trim()) {
      where.push('actor = ?')
      params.push(query.speakerId.trim())
    }
    if (query.hasAttachments === true) {
      where.push(`attachments_json <> '[]'`)
    } else if (query.hasAttachments === false) {
      where.push(`attachments_json = '[]'`)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM client_messages
         WHERE ${where.join(' AND ')}
         ORDER BY seq DESC, id DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>
    return this.hydrateThreads(rows)
  }

  deleteChannel(coworkerId: string, channelId: string): void {
    this.transaction(() => {
      this.db
        .prepare(`DELETE FROM client_messages WHERE coworker_id = ? AND channel_id = ?`)
        .run(coworkerId, channelId)
      this.db
        .prepare(`DELETE FROM client_channels WHERE coworker_id = ? AND channel_id = ?`)
        .run(coworkerId, channelId)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.close()
    } catch {
      // Closing an already-closed handle is harmless.
    }
  }
}
