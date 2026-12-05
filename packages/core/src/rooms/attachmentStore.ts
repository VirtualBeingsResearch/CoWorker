import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tr } from '@coworker/i18n'
import type { RoomStorageStats } from '../analytics/analyticsStore.js'
import { DEFAULT_MAX_ATTACHMENT_BYTES, DEFAULT_MAX_ROOM_STORAGE_BYTES } from './roomManager.js'

/** Fixed chunk size advertised to uploaders; large files never enter memory whole. */
export const ROOM_ATTACHMENT_CHUNK_SIZE = 4 * 1024 * 1024

export interface RoomAttachmentRecord {
  attachment_id: string
  room_id: string
  sha256: string
  filename: string
  media_type: string
  size: number
  kind: string
  uploader_id: string
  message_seq: number | null
  created_at: string
  last_access_at: string
}

export interface RoomAttachmentWithPath extends RoomAttachmentRecord {
  blobPath: string
}

export interface RoomUploadRecord {
  upload_id: string
  room_id: string
  filename: string
  media_type: string
  expected_size: number
  sha256: string | null
  kind: string
  uploader_id: string
  uploaded_bytes: number
  created_at: string
  /** Preserved attachment id for migration; `null` means generate a new one. */
  attachment_id: string | null
  /** Preserved message sequence for migration. */
  message_seq: number | null
  /** Preserved original creation timestamp for migration. */
  target_created_at: string | null
}

export interface InitRoomUploadInput {
  roomId: string
  filename: string
  mediaType?: string
  expectedSize: number
  sha256?: string
  kind?: string
  uploaderId: string
  maxFileBytes?: number
  maxRoomBytes?: number
  /**
   * Migration hook: reuse the exact attachment id from the source host so
   * migrated messages keep a valid `attachment_id` reference.
   */
  attachmentId?: string
  /** Migration hook: preserved `room_attachments.message_seq`. */
  messageSeq?: number | null
  /** Migration hook: preserved `room_attachments.created_at`. */
  createdAt?: string
}

export interface RoomAttachmentStoreOptions {
  dataDir?: string
  filePath?: string
  now?: () => Date
}

/** `<dataDir>/rooms/attachments` — container of the DB and per-room blob trees. */
export function roomAttachmentsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'rooms', 'attachments')
}

/** `<dataDir>/rooms/attachments/index.sqlite` */
export function roomAttachmentsDatabasePath(dataDir: string): string {
  return path.join(roomAttachmentsDir(dataDir), 'index.sqlite')
}

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function toPositiveInt(raw: unknown): number | null {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.trunc(value)
}

function normalizeKind(raw: unknown): string {
  const kind = typeof raw === 'string' ? raw.trim() : ''
  return kind || 'file'
}

/**
 * Validate a client-supplied attachment id before it is persisted. Only a
 * conservative identifier shape is accepted, so a path traversal or an
 * encoded separator can never become part of a room/blob path.
 */
function normalizeAttachmentId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) return null
  if (id.length > 200 || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new Error(tr('room.attachment.invalid_attachment_id', { id }))
  }
  if (id.includes('%') || id.includes('\u0000') || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(tr('room.attachment.invalid_attachment_id', { id }))
  }
  return id
}

function normalizeMessageSeq(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new Error(tr('room.attachment.invalid_message_seq', { seq: String(raw) }))
  }
  return value
}

function normalizeCreatedAt(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return null
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(tr('room.attachment.invalid_created_at', { value }))
  }
  return value
}

function rowToAttachment(row: Record<string, unknown>): RoomAttachmentRecord {
  const messageSeq = Number(row['message_seq'])
  return {
    attachment_id: String(row['attachment_id'] ?? ''),
    room_id: String(row['room_id'] ?? ''),
    sha256: String(row['sha256'] ?? ''),
    filename: String(row['filename'] ?? ''),
    media_type: String(row['media_type'] ?? 'application/octet-stream'),
    size: Number(row['size'] ?? 0),
    kind: String(row['kind'] ?? 'file'),
    uploader_id: String(row['uploader_id'] ?? ''),
    message_seq: Number.isFinite(messageSeq) ? messageSeq : null,
    created_at: String(row['created_at'] ?? ''),
    last_access_at: String(row['last_access_at'] ?? ''),
  }
}

/**
 * Content-addressed, chunked room attachment storage.
 *
 * Blobs are deduplicated by SHA-256 inside a room; uploads are staged as
 * `.part` files and only promoted to `blobs/<sha256>` after a complete,
 * streamed hash pass. Heavy files are never buffered in RAM.
 */
export class RoomAttachmentStore {
  readonly dataDir: string
  readonly rootDir: string
  private readonly db: DatabaseSync
  private readonly filePath: string
  private readonly now: () => Date
  private closed = false

  constructor(options: string | RoomAttachmentStoreOptions = {}) {
    const resolved = typeof options === 'string' ? { filePath: options } : options
    const direct = resolved.filePath?.trim()
    const configuredDataDir = resolved.dataDir?.trim()
    let filePath: string
    let dataDir: string
    let rootDir: string
    if (direct) {
      filePath =
        direct !== ':memory:' && existsSync(direct) && statSync(direct).isDirectory()
          ? roomAttachmentsDatabasePath(direct)
          : direct
      if (filePath === ':memory:') {
        dataDir = configuredDataDir ? path.resolve(configuredDataDir) : process.cwd()
        rootDir = configuredDataDir
          ? roomAttachmentsDir(configuredDataDir)
          : path.join(process.cwd(), 'rooms', 'attachments')
      } else {
        rootDir = path.dirname(path.resolve(filePath))
        dataDir = configuredDataDir
          ? path.resolve(configuredDataDir)
          : path.dirname(path.dirname(rootDir))
      }
    } else if (configuredDataDir) {
      dataDir = path.resolve(configuredDataDir)
      rootDir = roomAttachmentsDir(dataDir)
      filePath = roomAttachmentsDatabasePath(dataDir)
    } else {
      dataDir = process.cwd()
      rootDir = path.join(process.cwd(), 'rooms', 'attachments')
      filePath = ':memory:'
    }
    this.dataDir = dataDir
    this.rootDir = rootDir
    this.filePath = filePath
    this.now = resolved.now ?? (() => new Date())
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true })
      mkdirSync(this.rootDir, { recursive: true })
    }
    this.db = new DatabaseSync(filePath)
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room_attachments (
        attachment_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        filename TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL,
        uploader_id TEXT NOT NULL,
        message_seq INTEGER,
        created_at TEXT NOT NULL,
        last_access_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_room_attachments_room
        ON room_attachments(room_id, sha256);
      CREATE INDEX IF NOT EXISTS idx_room_attachments_lru
        ON room_attachments(room_id, last_access_at);
      CREATE TABLE IF NOT EXISTS room_uploads (
        upload_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        media_type TEXT NOT NULL,
        expected_size INTEGER NOT NULL,
        sha256 TEXT,
        kind TEXT NOT NULL,
        uploader_id TEXT NOT NULL,
        uploaded_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        target_attachment_id TEXT,
        target_message_seq INTEGER,
        target_created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_room_uploads_room ON room_uploads(room_id, created_at);
    `)
    this.migrateUploadColumns()
  }

  /**
   * Migration hook columns are added incrementally so an attachment index
   * created by an earlier release keeps opening without a manual reset.
   */
  private migrateUploadColumns(): void {
    const columns = new Set(
      (
        this.db.prepare('PRAGMA table_info(room_uploads)').all() as Array<Record<string, unknown>>
      ).map((row) => String(row['name'] ?? '')),
    )
    for (const addition of [
      { name: 'target_attachment_id', ddl: 'target_attachment_id TEXT' },
      { name: 'target_message_seq', ddl: 'target_message_seq INTEGER' },
      { name: 'target_created_at', ddl: 'target_created_at TEXT' },
    ]) {
      if (columns.has(addition.name)) continue
      this.db.exec(`ALTER TABLE room_uploads ADD COLUMN ${addition.ddl}`)
    }
  }

  get databasePath(): string {
    return this.filePath
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('RoomAttachmentStore is closed')
  }

  private roomDir(roomId: string): string {
    return path.join(this.rootDir, roomId)
  }

  private blobDir(roomId: string): string {
    return path.join(this.roomDir(roomId), 'blobs')
  }

  private uploadDir(roomId: string): string {
    return path.join(this.roomDir(roomId), 'uploads')
  }

  private fileSafeRoomId(roomId: string): string {
    const id = roomId.trim()
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) {
      throw new Error(tr('room.invalid_id', { id }))
    }
    return id
  }

  private uploadRow(uploadId: string): RoomUploadRecord | null {
    const row = this.db
      .prepare('SELECT * FROM room_uploads WHERE upload_id = ?')
      .get(uploadId.trim()) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      upload_id: String(row['upload_id'] ?? ''),
      room_id: String(row['room_id'] ?? ''),
      filename: String(row['filename'] ?? ''),
      media_type: String(row['media_type'] ?? 'application/octet-stream'),
      expected_size: Number(row['expected_size'] ?? 0),
      sha256: typeof row['sha256'] === 'string' && row['sha256'] ? row['sha256'] : null,
      kind: String(row['kind'] ?? 'file'),
      uploader_id: String(row['uploader_id'] ?? ''),
      uploaded_bytes: Number(row['uploaded_bytes'] ?? 0),
      created_at: String(row['created_at'] ?? ''),
      attachment_id:
        typeof row['target_attachment_id'] === 'string' && row['target_attachment_id']
          ? String(row['target_attachment_id'])
          : null,
      message_seq:
        row['target_message_seq'] === null || row['target_message_seq'] === undefined
          ? null
          : Number(row['target_message_seq']),
      target_created_at:
        typeof row['target_created_at'] === 'string' && row['target_created_at']
          ? String(row['target_created_at'])
          : null,
    }
  }

  /** Read an in-flight upload, primarily so the HTTP layer can scope it to a room. */
  getUpload(uploadId: string): RoomUploadRecord | null {
    this.assertOpen()
    return this.uploadRow(uploadId)
  }

  /** Bytes occupied by unique room blobs (CAS dedup is counted once). */
  getRoomUsageBytes(roomId: string): number {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(size), 0) AS total FROM (
           SELECT MAX(size) AS size FROM room_attachments
           WHERE room_id = ? GROUP BY sha256
         )`,
      )
      .get(roomId.trim()) as Record<string, unknown> | undefined
    return Number(row?.['total'] ?? 0)
  }

  initUpload(input: InitRoomUploadInput): {
    upload_id: string
    chunk_size: number
    uploaded_bytes: number
  } {
    this.assertOpen()
    const roomId = this.fileSafeRoomId(input.roomId)
    const filename = String(input.filename ?? '').trim()
    if (!filename) throw new Error(tr('room.attachment.invalid_filename'))
    const expectedSize = toPositiveInt(input.expectedSize)
    if (expectedSize === null) throw new Error(tr('room.attachment.invalid_size'))
    const maxFileBytes = toPositiveInt(input.maxFileBytes) ?? DEFAULT_MAX_ATTACHMENT_BYTES
    const maxRoomBytes = toPositiveInt(input.maxRoomBytes) ?? DEFAULT_MAX_ROOM_STORAGE_BYTES
    if (expectedSize > maxFileBytes) {
      throw new Error(
        tr('room.attachment.file_too_large', { size: expectedSize, limit: maxFileBytes }),
      )
    }
    const mediaType = String(input.mediaType ?? '').trim() || 'application/octet-stream'
    const uploaderId = String(input.uploaderId ?? '').trim()
    if (!uploaderId) throw new Error(tr('room.attachment.uploader_required'))
    const attachmentId = normalizeAttachmentId(input.attachmentId)
    const messageSeq = normalizeMessageSeq(input.messageSeq)
    const targetCreatedAt = normalizeCreatedAt(input.createdAt)
    // Re-uploading an attachment that already exists in this room is a no-op
    // that still creates a staged upload so the streaming caller can complete
    // its chunk sequence idempotently (and without double-counting quota).
    const existing = attachmentId
      ? this.db
          .prepare(
            'SELECT 1 AS present FROM room_attachments WHERE room_id = ? AND attachment_id = ?',
          )
          .get(roomId, attachmentId)
      : undefined
    if (!existing) {
      const usage = this.getRoomUsageBytes(roomId)
      if (usage + expectedSize > maxRoomBytes) {
        throw new Error(
          tr('room.attachment.quota_exceeded', {
            requested: expectedSize,
            used: usage,
            limit: maxRoomBytes,
          }),
        )
      }
    }
    const uploadId = `upl_${randomBytes(10).toString('hex')}`
    const createdAt = nowIso(this.now)
    mkdirSync(this.uploadDir(roomId), { recursive: true })
    const partPath = path.join(this.uploadDir(roomId), `${uploadId}.part`)
    closeSync(openSync(partPath, 'w'))
    this.db
      .prepare(
        `INSERT INTO room_uploads
          (upload_id, room_id, filename, media_type, expected_size, sha256, kind,
           uploader_id, uploaded_bytes, created_at, target_attachment_id,
           target_message_seq, target_created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        uploadId,
        roomId,
        filename,
        mediaType,
        expectedSize,
        input.sha256?.trim() || null,
        normalizeKind(input.kind),
        uploaderId,
        createdAt,
        attachmentId,
        messageSeq,
        targetCreatedAt,
      )
    return { upload_id: uploadId, chunk_size: ROOM_ATTACHMENT_CHUNK_SIZE, uploaded_bytes: 0 }
  }

  appendChunk(
    uploadId: string,
    offset: number,
    data: Buffer | Uint8Array,
  ): { upload_id: string; uploaded_bytes: number } {
    this.assertOpen()
    const upload = this.uploadRow(uploadId)
    if (!upload) {
      throw new Error(tr('room.attachment.upload_missing', { id: uploadId.trim() }))
    }
    const start = Number(offset)
    if (!Number.isFinite(start) || start < 0 || Math.trunc(start) !== upload.uploaded_bytes) {
      throw new Error(
        tr('room.attachment.offset_invalid', {
          offset: String(offset),
          expected: upload.uploaded_bytes,
        }),
      )
    }
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (chunk.byteLength === 0) {
      return { upload_id: upload.upload_id, uploaded_bytes: upload.uploaded_bytes }
    }
    const nextSize = upload.uploaded_bytes + chunk.byteLength
    if (nextSize > upload.expected_size) {
      throw new Error(tr('room.attachment.size_exceeded', { expected: upload.expected_size }))
    }
    const partPath = path.join(this.uploadDir(upload.room_id), `${upload.upload_id}.part`)
    mkdirSync(path.dirname(partPath), { recursive: true })
    const fd = openSync(partPath, existsSync(partPath) ? 'r+' : 'w')
    try {
      writeSync(fd, chunk, 0, chunk.byteLength, upload.uploaded_bytes)
    } finally {
      closeSync(fd)
    }
    this.db
      .prepare('UPDATE room_uploads SET uploaded_bytes = ? WHERE upload_id = ?')
      .run(nextSize, upload.upload_id)
    return { upload_id: upload.upload_id, uploaded_bytes: nextSize }
  }

  private async hashFile(filePath: string): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256')
      const stream = createReadStream(filePath)
      stream.on('error', reject)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', () => resolve(hash.digest('hex')))
    })
  }

  async completeUpload(uploadId: string): Promise<RoomAttachmentRecord> {
    this.assertOpen()
    const upload = this.uploadRow(uploadId)
    if (!upload) {
      throw new Error(tr('room.attachment.upload_missing', { id: uploadId.trim() }))
    }
    if (upload.uploaded_bytes !== upload.expected_size) {
      throw new Error(
        tr('room.attachment.incomplete', {
          id: upload.upload_id,
          uploaded: upload.uploaded_bytes,
          expected: upload.expected_size,
        }),
      )
    }
    const partPath = path.join(this.uploadDir(upload.room_id), `${upload.upload_id}.part`)
    const sha256 = await this.hashFile(partPath)
    const blobDir = this.blobDir(upload.room_id)
    mkdirSync(blobDir, { recursive: true })
    const blobPath = path.join(blobDir, sha256)
    if (existsSync(blobPath)) {
      rmSync(partPath, { force: true })
    } else {
      renameSync(partPath, blobPath)
    }
    // Idempotent migration re-upload: the exact preserved id already exists on
    // this host, so keep the existing row (including its pinned message_seq).
    if (upload.attachment_id) {
      const existing = this.getAttachment(upload.room_id, upload.attachment_id)
      if (existing) {
        this.db.prepare('DELETE FROM room_uploads WHERE upload_id = ?').run(upload.upload_id)
        return {
          attachment_id: existing.attachment_id,
          room_id: existing.room_id,
          sha256: existing.sha256,
          filename: existing.filename,
          media_type: existing.media_type,
          size: existing.size,
          kind: existing.kind,
          uploader_id: existing.uploader_id,
          message_seq: existing.message_seq,
          created_at: existing.created_at,
          last_access_at: existing.last_access_at,
        }
      }
    }
    const attachmentId = upload.attachment_id ?? `att_${randomBytes(10).toString('hex')}`
    const createdAt = upload.target_created_at ?? nowIso(this.now)
    this.db
      .prepare(
        `INSERT INTO room_attachments
          (attachment_id, room_id, sha256, filename, media_type, size, kind,
           uploader_id, message_seq, created_at, last_access_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attachmentId,
        upload.room_id,
        sha256,
        upload.filename,
        upload.media_type,
        upload.uploaded_bytes,
        upload.kind,
        upload.uploader_id,
        upload.message_seq,
        createdAt,
        createdAt,
      )
    this.db.prepare('DELETE FROM room_uploads WHERE upload_id = ?').run(upload.upload_id)
    return {
      attachment_id: attachmentId,
      room_id: upload.room_id,
      sha256,
      filename: upload.filename,
      media_type: upload.media_type,
      size: upload.uploaded_bytes,
      kind: upload.kind,
      uploader_id: upload.uploader_id,
      message_seq: upload.message_seq,
      created_at: createdAt,
      last_access_at: createdAt,
    }
  }

  /** Every attachment row owned by a room, ordered for deterministic migration. */
  listRoomAttachments(roomId: string): RoomAttachmentRecord[] {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    const rows = this.db
      .prepare(
        `SELECT * FROM room_attachments
         WHERE room_id = ?
         ORDER BY created_at ASC, attachment_id ASC`,
      )
      .all(room) as Array<Record<string, unknown>>
    return rows.map(rowToAttachment)
  }

  /** Whether a room already owns this exact attachment id. */
  hasAttachment(roomId: string, attachmentId: string): boolean {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    const id = String(attachmentId ?? '').trim()
    if (!id) return false
    const row = this.db
      .prepare('SELECT 1 AS present FROM room_attachments WHERE room_id = ? AND attachment_id = ?')
      .get(room, id) as Record<string, unknown> | undefined
    return Boolean(row)
  }

  getAttachment(roomId: string, attachmentId: string): RoomAttachmentWithPath | null {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    const id = attachmentId.trim()
    const row = this.db
      .prepare('SELECT * FROM room_attachments WHERE room_id = ? AND attachment_id = ?')
      .get(room, id) as Record<string, unknown> | undefined
    if (!row) return null
    const record = rowToAttachment(row)
    const accessedAt = nowIso(this.now)
    this.db
      .prepare('UPDATE room_attachments SET last_access_at = ? WHERE attachment_id = ?')
      .run(accessedAt, id)
    return {
      ...record,
      last_access_at: accessedAt,
      blobPath: path.join(this.blobDir(record.room_id), record.sha256),
    }
  }

  /** Marks an attachment as posted at a room sequence (pins it from LRU prune). */
  attachToMessage(roomId: string, attachmentId: string, messageSeq: number): boolean {
    this.assertOpen()
    const seq = Math.max(0, Math.trunc(Number(messageSeq) || 0))
    const result = this.db
      .prepare(
        'UPDATE room_attachments SET message_seq = ? WHERE room_id = ? AND attachment_id = ?',
      )
      .run(seq, this.fileSafeRoomId(roomId), attachmentId.trim())
    return Number(result.changes ?? 0) > 0
  }

  getRoomStorageStats(roomId: string): RoomStorageStats {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    const uniqueRows = this.db
      .prepare(`SELECT MAX(size) AS size FROM room_attachments WHERE room_id = ? GROUP BY sha256`)
      .all(room) as Array<Record<string, unknown>>
    let totalBytes = 0
    for (const row of uniqueRows) totalBytes += Number(row['size'] ?? 0)
    const kindRows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
         FROM room_attachments WHERE room_id = ? GROUP BY kind ORDER BY kind ASC`,
      )
      .all(room) as Array<Record<string, unknown>>
    const byKind: Record<string, { count: number; bytes: number }> = {}
    for (const row of kindRows) {
      byKind[String(row['kind'] ?? 'file')] = {
        count: Number(row['count'] ?? 0),
        bytes: Number(row['bytes'] ?? 0),
      }
    }
    return { total_bytes: totalBytes, file_count: uniqueRows.length, by_kind: byKind }
  }

  /**
   * LRU eviction of unpinned attachments. A blob's physical file is removed
   * only once no row in the room references its digest.
   */
  pruneRoomAttachments(
    roomId: string,
    options: {
      maxBytes?: number
      olderThanIso?: string
      excludeIds?: ReadonlySet<string>
    } = {},
  ): { evicted: number; freed_bytes: number } {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    const rows = this.db
      .prepare(
        `SELECT * FROM room_attachments
         WHERE room_id = ? AND message_seq IS NULL
         ORDER BY last_access_at ASC, created_at ASC`,
      )
      .all(room) as Array<Record<string, unknown>>
    const exclude = options.excludeIds ?? new Set<string>()
    const olderThan = options.olderThanIso?.trim()
    const maxBytes =
      options.maxBytes === undefined ? undefined : Math.max(0, Math.trunc(Number(options.maxBytes)))
    let usage = this.getRoomUsageBytes(room)
    let evicted = 0
    let freedBytes = 0
    for (const raw of rows) {
      if (olderThan !== undefined && olderThan !== '') {
        const lastAccess = String(raw['last_access_at'] ?? '')
        if (lastAccess >= olderThan) continue
      }
      if (maxBytes !== undefined && usage <= maxBytes) break
      if (maxBytes === undefined && (olderThan === undefined || olderThan === '')) break
      const record = rowToAttachment(raw)
      if (exclude.has(record.attachment_id)) continue
      this.db
        .prepare('DELETE FROM room_attachments WHERE attachment_id = ?')
        .run(record.attachment_id)
      evicted += 1
      const stillReferenced = this.db
        .prepare('SELECT 1 AS present FROM room_attachments WHERE room_id = ? AND sha256 = ?')
        .get(record.room_id, record.sha256) as Record<string, unknown> | undefined
      if (!stillReferenced) {
        const blobPath = path.join(this.blobDir(record.room_id), record.sha256)
        try {
          const size = statSync(blobPath).size
          rmSync(blobPath, { force: true })
          freedBytes += size
          usage = Math.max(0, usage - size)
        } catch {
          // The blob was already gone; nothing to reclaim.
        }
      }
    }
    return { evicted, freed_bytes: freedBytes }
  }

  /** Removes every row and the whole per-room directory tree. */
  deleteRoomAttachments(roomId: string): void {
    this.assertOpen()
    const room = this.fileSafeRoomId(roomId)
    this.db.prepare('DELETE FROM room_attachments WHERE room_id = ?').run(room)
    this.db.prepare('DELETE FROM room_uploads WHERE room_id = ?').run(room)
    rmSync(this.roomDir(room), { recursive: true, force: true })
  }

  /** Drops abandoned upload staging files/rows older than `maxAgeMs`. */
  gcStaleUploads(maxAgeMs = 24 * 60 * 60 * 1000): number {
    this.assertOpen()
    const cutoff = this.now().getTime() - Math.max(0, maxAgeMs)
    const cutoffIso = new Date(cutoff).toISOString()
    const staleRows = this.db
      .prepare('SELECT upload_id, room_id FROM room_uploads WHERE created_at < ?')
      .all(cutoffIso) as Array<Record<string, unknown>>
    let removed = 0
    for (const row of staleRows) {
      const roomId = String(row['room_id'] ?? '')
      const uploadId = String(row['upload_id'] ?? '')
      try {
        rmSync(path.join(this.uploadDir(roomId), `${uploadId}.part`), { force: true })
      } catch {
        // Best-effort cleanup.
      }
      this.db.prepare('DELETE FROM room_uploads WHERE upload_id = ?').run(uploadId)
      removed += 1
    }
    // Also sweep orphan `.part` files that have no live upload row.
    let roomDirs: string[]
    try {
      roomDirs = readdirSync(this.rootDir)
    } catch {
      roomDirs = []
    }
    for (const roomDirName of roomDirs) {
      if (roomDirName.startsWith('index.sqlite')) continue
      const dir = path.join(this.rootDir, roomDirName, 'uploads')
      let files: string[]
      try {
        files = readdirSync(dir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.endsWith('.part')) continue
        const filePath = path.join(dir, file)
        try {
          const stats = statSync(filePath)
          if (stats.mtimeMs >= cutoff) continue
          const uploadId = file.slice(0, -'.part'.length)
          const live = this.uploadRow(uploadId)
          if (live) continue
          rmSync(filePath, { force: true })
          removed += 1
        } catch {
          // Raced with a concurrent upload; leave it alone.
        }
      }
    }
    return removed
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
