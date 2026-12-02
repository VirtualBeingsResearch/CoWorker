import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { MemoryRecord, MemoryStatus } from '@coworker/contracts'
import { includesArchived, matchesMemoryListFilter } from '../filter.js'
import { parseDocument, serializeDocument } from '../frontmatter.js'
import type {
  MemoryDeleteOptions,
  MemoryListFilter,
  MemoryLogger,
  MemorySearchOptions,
  MemoryStore,
} from '../interfaces.js'
import { SHARED_MEMORY_OWNER, SPRITE_ID_PATTERN, spriteIdFromMemoryOwner } from '../namespaces.js'
import { AGENT_USER_ID, canonicalUserId, isSameMemoryUser } from '../users.js'

export { tokenizeMemoryText } from '../lexical.js'

export interface FileMemoryStoreOptions {
  /** Receives the files skipped while loading; nothing is reported without it. */
  logger?: MemoryLogger
}

/** Folder the pre-Markdown JSON records are moved into on migration. */
export const LEGACY_JSON_BACKUP_DIR = '_legacy_json_backup'
/** Folder reserved for manually archived memories, never loaded as records. */
const ARCHIVE_DIR = 'archive'

function contentSha256(content: string): string {
  return createHash('sha256').update(content.trim(), 'utf8').digest('hex')
}

/** `YYYY-MM-DD` in UTC, from a stored timestamp; today when it cannot be read. */
function fileDate(value: string | undefined): string {
  const millis = value ? Date.parse(value) : Number.NaN
  const date = Number.isFinite(millis) ? new Date(millis) : new Date()
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

/** Keeps a single path segment harmless on every platform. */
function safeSegment(value: string, fallback: string): string {
  const safe = value
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80)
  return safe || fallback
}

/** Text a filename may carry for a record id: a compact or hashed id. */
function idSuffixBasis(id: string): string {
  const compact = String(id).replace(/[^A-Za-z0-9_-]+/g, '')
  return compact || createHash('sha1').update(id, 'utf8').digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function memoryStatus(value: unknown): MemoryStatus | undefined {
  return value === 'active' || value === 'superseded' || value === 'archived' ? value : undefined
}

function isActive(record: MemoryRecord): boolean {
  return (record.status ?? 'active') === 'active'
}

/** ISO text for a stored timestamp, accepting Python's numeric `timestamp`. */
function timestampText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Python wrote `time.time()` seconds; TypeScript wrote milliseconds.
    const millis = Math.abs(value) < 1e11 ? value * 1000 : value
    const date = new Date(millis)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function uniqueStrings(values: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const text = typeof value === 'string' ? value : String(value)
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/**
 * File-backed long-term memory store in an Obsidian-friendly Markdown layout.
 *
 * Each memory is one Markdown file under an owner subdirectory:
 * `main/` for the agent, `shared/` for the shared namespace,
 * `sprite_<id>/` for a sprite, and `user_<safe>/` for any other owner. The
 * filename is `<YYYY-MM-DD>_<category>_<shortId>.md`, with YAML frontmatter
 * holding the record fields and the raw Markdown content as the body.
 *
 * The store keeps no lexical index and does not rank searches: the model
 * inspects the files with `grep_files`, `find_files` and `read_file`, which is
 * what `supportsSearch = false` tells the runtime. Legacy Python/TypeScript
 * JSON records are migrated into the same layout on `init()` and kept in
 * `<dir>/_legacy_json_backup/`.
 */
export class FileMemoryStore implements MemoryStore {
  readonly name = 'file'
  readonly usesVectors = false
  readonly supportsSearch = false
  private readonly records = new Map<string, MemoryRecord>()
  /** Where each record's Markdown file lives, so an update replaces the right one. */
  private readonly filePaths = new Map<string, string>()
  private readonly logger: MemoryLogger | undefined

  constructor(
    private readonly directory: string,
    options: FileMemoryStoreOptions = {},
  ) {
    this.logger = options.logger
  }

  async init(): Promise<void> {
    mkdirSync(this.directory, { recursive: true })
    this.records.clear()
    this.filePaths.clear()
    this.migrateLegacyJsonFiles()
    this.loadMarkdownFiles()
  }

  /** The owner subdirectory a record belongs in, never outside `directory`. */
  private ownerDirName(userId: string): string {
    const owner = canonicalUserId(userId)
    if (owner === AGENT_USER_ID) return 'main'
    if (owner === SHARED_MEMORY_OWNER) return 'shared'
    const spriteId = spriteIdFromMemoryOwner(owner)
    if (spriteId && SPRITE_ID_PATTERN.test(spriteId)) return `sprite_${spriteId}`
    return `user_${safeSegment(owner, 'unknown')}`
  }

  private directoryFor(record: MemoryRecord): string {
    const ownerDir = path.join(this.directory, this.ownerDirName(record.user_id))
    return isActive(record) ? ownerDir : path.join(ownerDir, ARCHIVE_DIR)
  }

  /**
   * `<date>_<category>_<shortId>.md`, widening the id suffix and finally
   * appending a hash until no other record owns the same name.
   */
  private fileNameFor(record: MemoryRecord): string {
    const base = `${fileDate(record.created_at)}_${safeSegment(record.category, 'general')}_`
    const basis = idSuffixBasis(record.id)
    const ownerDir = path.resolve(this.directoryFor(record))
    const taken = new Set<string>()
    for (const [id, file] of this.filePaths) {
      const resolved = path.resolve(file)
      if (id !== record.id && path.dirname(resolved) === ownerDir) {
        taken.add(path.basename(resolved))
      }
    }
    const lengths = [8, 12, 16, 24, 32, basis.length].filter((length) => length > 0)
    for (const length of new Set(lengths)) {
      const candidate = `${base}${basis.slice(0, length)}.md`
      if (!taken.has(candidate)) return candidate
    }
    const hashed = `${basis.slice(0, 32)}-${createHash('sha1').update(record.id, 'utf8').digest('hex').slice(0, 8)}`
    return `${base}${hashed}.md`
  }

  private frontmatterFor(record: MemoryRecord): Record<string, unknown> {
    return {
      id: record.id,
      user_id: record.user_id,
      category: record.category,
      tags: record.tags,
      hash: record.hash,
      created_at: record.created_at,
      updated_at: record.updated_at,
      metadata: record.metadata,
      status: record.status ?? 'active',
      ...(record.superseded_by ? { superseded_by: record.superseded_by } : {}),
    }
  }

  /** Writes one record atomically and answers the path it now lives at. */
  private writeRecordFile(record: MemoryRecord): string {
    const target = path.join(this.directoryFor(record), this.fileNameFor(record))
    mkdirSync(path.dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, serializeDocument(this.frontmatterFor(record), record.content), 'utf8')
    renameSync(tmp, target)
    return target
  }

  /** Reads one Markdown memory file, or `null` when it is not a valid record. */
  private readRecordFile(fullPath: string, fallbackStatus?: MemoryStatus): MemoryRecord | null {
    const parsed = parseDocument(readFileSync(fullPath, 'utf8'))
    if (!parsed) return null
    const fields = parsed.frontmatter
    const id = typeof fields['id'] === 'string' ? fields['id'].trim() : ''
    const content = parsed.body
    if (!id || !content.trim()) return null
    const createdAt =
      timestampText(fields['created_at']) ??
      timestampText(fields['updated_at']) ??
      new Date().toISOString()
    const updatedAt = timestampText(fields['updated_at']) ?? createdAt
    const tags = Array.isArray(fields['tags'])
      ? uniqueStrings(fields['tags']).filter((tag) => tag.trim().length > 0)
      : []
    const category =
      typeof fields['category'] === 'string' && fields['category'].trim()
        ? fields['category']
        : 'general'
    const hash =
      typeof fields['hash'] === 'string' && fields['hash'] ? fields['hash'] : contentSha256(content)
    const status = memoryStatus(fields['status']) ?? fallbackStatus
    const supersededBy =
      typeof fields['superseded_by'] === 'string' && fields['superseded_by']
        ? fields['superseded_by']
        : undefined
    return {
      id,
      user_id: canonicalUserId(
        typeof fields['user_id'] === 'string' ? fields['user_id'] : undefined,
      ),
      content,
      category,
      tags,
      hash,
      created_at: createdAt,
      updated_at: updatedAt,
      metadata: isPlainObject(fields['metadata']) ? fields['metadata'] : {},
      ...(status !== undefined ? { status } : {}),
      ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}),
    }
  }

  /** A migrated record must survive a write/parse round trip unchanged. */
  private verifyWrittenRecord(fullPath: string, expected: MemoryRecord): boolean {
    try {
      const parsed = this.readRecordFile(fullPath)
      if (!parsed) return false
      return (
        parsed.id === expected.id &&
        parsed.user_id === expected.user_id &&
        parsed.content === expected.content &&
        parsed.category === expected.category &&
        parsed.hash === expected.hash &&
        parsed.created_at === expected.created_at &&
        parsed.updated_at === expected.updated_at &&
        (parsed.status ?? 'active') === (expected.status ?? 'active') &&
        (parsed.superseded_by ?? '') === (expected.superseded_by ?? '') &&
        JSON.stringify(parsed.tags) === JSON.stringify(expected.tags) &&
        JSON.stringify(parsed.metadata) === JSON.stringify(expected.metadata)
      )
    } catch {
      return false
    }
  }

  /** Builds a record from a legacy FileBackend JSON object. */
  private legacyRecord(raw: unknown, fallbackId: string): MemoryRecord | null {
    if (!isPlainObject(raw)) return null
    const content = typeof raw['content'] === 'string' ? raw['content'] : ''
    if (!content.trim()) return null
    const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : fallbackId
    if (!id) return null
    const createdAt =
      timestampText(raw['created_at']) ??
      timestampText(raw['timestamp']) ??
      timestampText(raw['updated_at']) ??
      new Date().toISOString()
    const updatedAt = timestampText(raw['updated_at']) ?? createdAt
    return {
      id,
      user_id: canonicalUserId(raw['user_id']),
      content,
      category:
        typeof raw['category'] === 'string' && raw['category'] ? raw['category'] : 'general',
      tags: Array.isArray(raw['tags'])
        ? uniqueStrings(raw['tags']).filter((tag) => tag.trim().length > 0)
        : [],
      hash: typeof raw['hash'] === 'string' && raw['hash'] ? raw['hash'] : contentSha256(content),
      created_at: createdAt,
      updated_at: updatedAt,
      metadata: isPlainObject(raw['metadata']) ? raw['metadata'] : {},
    }
  }

  /**
   * Moves one root-level legacy JSON file into `_legacy_json_backup/`. An
   * existing backup is never overwritten: an identical copy lets the source go,
   * a different one is stored beside it under a hash suffix.
   */
  private moveToLegacyBackup(source: string, name: string): boolean {
    try {
      const backupDir = path.join(this.directory, LEGACY_JSON_BACKUP_DIR)
      mkdirSync(backupDir, { recursive: true })
      const target = path.join(backupDir, name)
      if (!existsSync(target)) {
        renameSync(source, target)
        return true
      }
      const bytes = readFileSync(source)
      if (bytes.equals(readFileSync(target))) {
        rmSync(source, { force: true })
        return true
      }
      const parsed = path.parse(name)
      const suffix = createHash('sha1').update(bytes).digest('hex').slice(0, 8)
      renameSync(source, path.join(backupDir, `${parsed.name}-${suffix}${parsed.ext}`))
      return true
    } catch (err) {
      this.logger?.warn(`Could not back up legacy memory file: ${source}`, err)
      return false
    }
  }

  /**
   * Converts every root-level `*.json` record into the Markdown layout. Each
   * written file is parsed back before its JSON source is moved aside, so a
   * failed migration leaves the original untouched. Files that cannot be read
   * are reported and left in place.
   */
  private migrateLegacyJsonFiles(): void {
    let entries: Dirent[]
    try {
      entries = readdirSync(this.directory, { withFileTypes: true })
    } catch {
      return
    }
    const legacyFiles = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right))

    for (const name of legacyFiles) {
      const source = path.join(this.directory, name)
      let record: MemoryRecord | null
      try {
        const raw = JSON.parse(readFileSync(source, 'utf8')) as unknown
        record = this.legacyRecord(raw, path.basename(name, path.extname(name)))
      } catch {
        record = null
      }
      if (!record) {
        this.logger?.warn(`Skipping unreadable memory file: ${source}`)
        continue
      }
      let target: string
      try {
        target = this.writeRecordFile(record)
      } catch (err) {
        this.logger?.warn(`Could not migrate memory file: ${source}`, err)
        continue
      }
      if (!this.verifyWrittenRecord(target, record)) {
        this.logger?.warn(`Skipping unreadable memory file: ${source}`)
        continue
      }
      this.filePaths.set(record.id, target)
      this.moveToLegacyBackup(source, name)
    }
  }

  /** Loads every Markdown record under the owner subdirectories and their archives. */
  private loadMarkdownFiles(): void {
    let entries: Dirent[]
    try {
      entries = readdirSync(this.directory, { withFileTypes: true })
    } catch {
      return
    }
    const ownerDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter(
        (name) => name !== LEGACY_JSON_BACKUP_DIR && name !== ARCHIVE_DIR && !name.startsWith('.'),
      )
      .sort((left, right) => left.localeCompare(right))

    for (const dirName of ownerDirs) {
      const ownerDir = path.join(this.directory, dirName)
      // Archived files load first, so a stale copy left in the live directory
      // wins only when it is actually the record a restore wrote there.
      this.loadMarkdownDir(path.join(ownerDir, ARCHIVE_DIR), 'archived')
      this.loadMarkdownDir(ownerDir)
    }
  }

  private loadMarkdownDir(dir: string, fallbackStatus?: MemoryStatus): void {
    let files: Dirent[]
    try {
      files = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const markdown = files
      .filter((file) => file.isFile() && file.name.toLowerCase().endsWith('.md'))
      .map((file) => file.name)
      .sort((left, right) => left.localeCompare(right))
    for (const fileName of markdown) {
      const fullPath = path.join(dir, fileName)
      let record: MemoryRecord | null
      try {
        record = this.readRecordFile(fullPath, fallbackStatus)
      } catch {
        record = null
      }
      if (!record) {
        this.logger?.warn(`Skipping unreadable memory file: ${fullPath}`)
        continue
      }
      this.records.set(record.id, record)
      this.filePaths.set(record.id, fullPath)
    }
  }

  /**
   * No search engine: the backend is a folder of Markdown files. Callers that
   * need matches list or inspect it instead.
   */
  async search(_options: MemorySearchOptions): Promise<MemoryRecord[]> {
    return []
  }

  async upsert(record: MemoryRecord, _vector?: number[] | null): Promise<void> {
    const previous = this.filePaths.get(record.id)
    const target = this.writeRecordFile(record)
    this.records.set(record.id, record)
    this.filePaths.set(record.id, target)
    // A changed category or owner gives the record a new path; the old file
    // must not linger as a stale duplicate.
    if (previous && path.resolve(previous) !== path.resolve(target)) {
      try {
        rmSync(previous, { force: true })
      } catch {
        // A leftover file is harmless; the next write of this id retries.
      }
    }
  }

  async findByHash(userId: string, hash: string): Promise<MemoryRecord | null> {
    for (const record of this.records.values()) {
      if (isActive(record) && isSameMemoryUser(record.user_id, userId) && record.hash === hash) {
        return record
      }
    }
    return null
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.records.get(id) ?? null
  }

  async list(userId: string, limit = 100, filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    const out: MemoryRecord[] = []
    for (const record of this.records.values()) {
      if (!includesArchived(filter) && !isActive(record)) continue
      if (!isSameMemoryUser(record.user_id, userId)) continue
      if (!matchesMemoryListFilter(record, filter)) continue
      out.push(record)
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return out.slice(0, limit)
  }

  /** Resolved owner directories, for a model that inspects the store itself. */
  readableStorageDirs(owners: string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const owner of owners) {
      const dir = path.resolve(this.directory, this.ownerDirName(owner))
      if (seen.has(dir)) continue
      seen.add(dir)
      out.push(dir)
    }
    return out
  }

  async delete(id: string, options: MemoryDeleteOptions = {}): Promise<boolean> {
    const record = this.records.get(id)
    if (!record) return false
    const previous = this.filePaths.get(id)
    if (options.hard === true) {
      this.records.delete(id)
      this.filePaths.delete(id)
      if (previous) {
        try {
          rmSync(previous, { force: true })
        } catch {
          // Ignore removal errors
        }
      }
      return true
    }
    const archived: MemoryRecord = { ...record, status: options.status ?? 'archived' }
    if (options.supersededBy) archived.superseded_by = options.supersededBy
    else delete archived.superseded_by
    await this.upsert(archived)
    return true
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    const record = this.records.get(id)
    if (!record) return null
    if (isActive(record)) return record
    const restored: MemoryRecord = { ...record, status: 'active' }
    delete restored.superseded_by
    await this.upsert(restored)
    return this.records.get(id) ?? null
  }

  async close(): Promise<void> {
    this.records.clear()
    this.filePaths.clear()
  }
}
