import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { MemoryRecord, MemoryStatus } from '@coworker/contracts'
import { includesArchived, matchesMemoryListFilter } from '../filter.js'
import { parseDocument, serializeDocument } from '../frontmatter.js'
import {
  canonicalEntityId,
  displayEntityName,
  type GraphEdge,
  type MemoryRelationInput,
} from '../graph.js'
import type {
  EmbedderDescriptor,
  MemoryBackupCleanupResult,
  MemoryDeleteOptions,
  MemoryListFilter,
  MemoryLogger,
  MemoryMigrationBackup,
  MemoryMigrationStagingSession,
  MemoryMigrationStatusSnapshot,
  MemorySearchOptions,
  MemoryStore,
} from '../interfaces.js'
import { SHARED_MEMORY_OWNER, SPRITE_ID_PATTERN, spriteIdFromMemoryOwner } from '../namespaces.js'
import { AGENT_USER_ID, canonicalUserId, isSameMemoryUser } from '../users.js'

export { tokenizeMemoryText } from '../lexical.js'

export interface FileMemoryStoreOptions {
  /** Receives the files skipped while loading; nothing is reported without it. */
  logger?: MemoryLogger
  /**
   * Root of the Obsidian entity cards. Defaults to `entities/` beside a
   * `long_term/` memory directory, or inside the memory directory otherwise.
   */
  entitiesDirectory?: string
  /**
   * Directory the source links of entity cards are relative to. Staging stores
   * point this at the live directory, so a link stays valid after the staging
   * directories are renamed into place. Defaults to the store's own directory.
   */
  linkDirectory?: string
  /** Entity-directory counterpart of `linkDirectory`. */
  linkEntitiesDirectory?: string
}

/** Folder the pre-Markdown JSON records are moved into on migration. */
export const LEGACY_JSON_BACKUP_DIR = '_legacy_json_backup'
/** Folder reserved for manually archived memories, never loaded as records. */
const ARCHIVE_DIR = 'archive'
/** Records yielded per `exportMemories` / `exportGraphEdges` batch. */
const EXPORT_BATCH = 200
/** Suffix of a sibling directory holding the previous data of a migration run. */
export const FILE_BACKUP_SUFFIX = '__backup_'
/** Suffix of a sibling staging directory of an in-flight migration run. */
export const FILE_STAGING_SUFFIX = '__migrate_'
/** Prefix of an archived local Chroma data directory. */
export const CHROMA_BACKUP_DIR_PREFIX = 'chroma__backup_'
/** Names of the two live directories a migration never deletes. */
const FILE_BACKUP_PATTERN = /^(long_term|entities)__backup_/
const FILE_STAGING_PATTERN = /^(long_term|entities)__migrate_/
const CHROMA_BACKUP_PREFIX = CHROMA_BACKUP_DIR_PREFIX
const FILE_DIRECTORY_ID_PREFIX = 'file_directory:'
const CHROMA_DIRECTORY_ID_PREFIX = 'chroma_directory:'

/** Accepts a backup id or a bare directory name from a cleanup caller. */
function directoryBackupName(token: string): string {
  if (token.startsWith(FILE_DIRECTORY_ID_PREFIX)) {
    return token.slice(FILE_DIRECTORY_ID_PREFIX.length)
  }
  if (token.startsWith(CHROMA_DIRECTORY_ID_PREFIX)) {
    return token.slice(CHROMA_DIRECTORY_ID_PREFIX.length)
  }
  return token
}
const CHROMA_SEGMENT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Metadata a migration writes beside a backup so listing stays cheap. */
interface FileBackupMeta {
  runId?: string
  createdAt?: string
  recordCount?: number
  graphEdgeCount?: number
  dimension?: number | null
  embedderModel?: string | null
}

/** Metadata of an archived Chroma data directory. */
export interface ChromaDirectoryBackupMeta {
  createdAt?: string
  recordCount?: number
  graphEdgeCount?: number
  dimension?: number | null
  embedderModel?: string | null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

/** Counts Markdown files below a directory, used when a backup has no metadata. */
function countMarkdownFiles(directory: string): number {
  let entries: Dirent[]
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) total += countMarkdownFiles(full)
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) total += 1
  }
  return total
}

function readBackupMeta(directory: string): FileBackupMeta {
  for (const name of ['.backup_meta.json', 'backup_meta.json']) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as unknown
      if (isPlainObject(parsed)) return parsed as FileBackupMeta
    } catch {
      // Try the other spelling, then fall back to counting files.
    }
  }
  return {}
}

function backupCreatedAt(directory: string, meta: FileBackupMeta): string | null {
  const recorded = nullableText(meta.createdAt)
  if (recorded) return recorded
  try {
    return statSync(directory).mtime.toISOString()
  } catch {
    return null
  }
}

function fileBackupSource(name: string): MemoryMigrationBackup['source'] {
  return name.startsWith('entities__') ? 'entities' : 'long_term'
}

/**
 * Lists migrations backups and leftover staging directories beside
 * `long_term/` and `entities/`.
 */
export function listFileMemoryBackups(memoryRootDir: string): {
  backups: MemoryMigrationBackup[]
  stagingLeftovers: string[]
} {
  const root = path.resolve(memoryRootDir)
  const backups: MemoryMigrationBackup[] = []
  const stagingLeftovers: string[] = []
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return { backups, stagingLeftovers }
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (FILE_STAGING_PATTERN.test(name)) {
      stagingLeftovers.push(name)
      continue
    }
    if (!FILE_BACKUP_PATTERN.test(name)) continue
    const directory = path.join(root, name)
    const meta = readBackupMeta(directory)
    backups.push({
      id: `file_directory:${name}`,
      kind: 'file_directory',
      name,
      source: fileBackupSource(name),
      recordCount: finiteNumber(meta.recordCount) ?? countMarkdownFiles(directory),
      dimension: finiteNumber(meta.dimension),
      embedderModel: nullableText(meta.embedderModel),
      createdAt: backupCreatedAt(directory, meta),
    })
  }
  return { backups, stagingLeftovers }
}

/**
 * Deletes confirmed file-directory backups and, when asked, the staging
 * directories a failed run left behind. Only the two documented prefixes are
 * ever touched, so live `long_term/` and `entities/` cannot be removed.
 */
export function cleanupFileMemoryBackups(
  memoryRootDir: string,
  options: {
    names?: string[]
    includeStagingLeftovers?: boolean
    signal?: AbortSignal
  } = {},
): MemoryBackupCleanupResult {
  const root = path.resolve(memoryRootDir)
  const includeStaging = options.includeStagingLeftovers === true
  const pattern = includeStaging
    ? /^(long_term|entities)__(?:backup|migrate)_/
    : /^(long_term|entities)__backup_/
  let names = options.names ? [...options.names] : null
  if (!names) {
    names = []
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && pattern.test(entry.name)) names.push(entry.name)
      }
    } catch {
      return { deleted: [], failed: [] }
    }
  }
  const deleted: string[] = []
  const failed: Array<{ name: string; error: string }> = []
  for (const token of names) {
    if (options.signal?.aborted) break
    const name = directoryBackupName(token)
    if (!pattern.test(name) || name !== path.basename(name) || name.includes('..')) {
      failed.push({ name: token, error: 'Refusing to delete a live or unrelated directory' })
      continue
    }
    try {
      rmSync(path.join(root, name), { recursive: true, force: true })
      deleted.push(token)
    } catch (err) {
      failed.push({ name: token, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { deleted, failed }
}

/**
 * Moves the local Chroma sqlite database and its UUID segment directories into
 * `chroma__backup_<runId>/`. JSON files such as `persons.json`, the memory
 * Markdown trees, and every other file are left exactly where they are.
 */
export function archiveChromaDataDirectory(
  memoryRootDir: string,
  runId: string,
  meta: ChromaDirectoryBackupMeta = {},
): MemoryMigrationBackup | null {
  const root = path.resolve(memoryRootDir)
  const sources: string[] = []
  for (const name of ['chroma.sqlite3', 'chroma.sqlite3-wal', 'chroma.sqlite3-shm']) {
    const candidate = path.join(root, name)
    if (existsSync(candidate)) sources.push(candidate)
  }
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !CHROMA_SEGMENT_PATTERN.test(entry.name)) continue
    sources.push(path.join(root, entry.name))
  }
  if (sources.length === 0) return null

  const name = `${CHROMA_BACKUP_PREFIX}${runId}`
  const target = path.join(root, name)
  mkdirSync(target, { recursive: true })
  for (const source of sources) {
    renameSync(source, path.join(target, path.basename(source)))
  }
  const createdAt = nullableText(meta.createdAt) ?? new Date().toISOString()
  const metadata = {
    runId,
    createdAt,
    recordCount: finiteNumber(meta.recordCount) ?? 0,
    graphEdgeCount: finiteNumber(meta.graphEdgeCount) ?? 0,
    dimension: finiteNumber(meta.dimension),
    embedderModel: nullableText(meta.embedderModel),
  }
  writeFileSync(path.join(target, 'backup_meta.json'), JSON.stringify(metadata, null, 2), 'utf8')
  return {
    id: `chroma_directory:${name}`,
    kind: 'chroma_directory',
    name,
    source: 'chroma',
    recordCount: metadata.recordCount,
    dimension: metadata.dimension,
    embedderModel: metadata.embedderModel,
    createdAt,
  }
}

/** Lists the archived Chroma data directories under a memory root. */
export function listChromaDirectoryBackups(memoryRootDir: string): MemoryMigrationBackup[] {
  const root = path.resolve(memoryRootDir)
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: MemoryMigrationBackup[] = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || !entry.name.startsWith(CHROMA_BACKUP_PREFIX)) continue
    const directory = path.join(root, entry.name)
    const meta = readBackupMeta(directory)
    out.push({
      id: `chroma_directory:${entry.name}`,
      kind: 'chroma_directory',
      name: entry.name,
      source: 'chroma',
      recordCount: finiteNumber(meta.recordCount),
      dimension: finiteNumber(meta.dimension),
      embedderModel: nullableText(meta.embedderModel),
      createdAt: backupCreatedAt(directory, meta),
    })
  }
  return out
}

/** Deletes confirmed archived Chroma data directories, and nothing else. */
export function cleanupChromaDirectoryBackups(
  memoryRootDir: string,
  names?: string[],
): MemoryBackupCleanupResult {
  const root = path.resolve(memoryRootDir)
  let targets = names ? [...names] : null
  if (!targets) {
    targets = []
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(CHROMA_BACKUP_PREFIX)) {
          targets.push(entry.name)
        }
      }
    } catch {
      return { deleted: [], failed: [] }
    }
  }
  const deleted: string[] = []
  const failed: Array<{ name: string; error: string }> = []
  for (const token of targets) {
    const name = directoryBackupName(token)
    if (
      !name.startsWith(CHROMA_BACKUP_PREFIX) ||
      name !== path.basename(name) ||
      name.includes('..')
    ) {
      failed.push({ name: token, error: 'Refusing to delete a live or unrelated directory' })
      continue
    }
    try {
      rmSync(path.join(root, name), { recursive: true, force: true })
      deleted.push(token)
    } catch (err) {
      failed.push({ name: token, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { deleted, failed }
}

/** The metadata written inside a file backup directory. */
function writeFileBackupMeta(
  directory: string,
  runId: string,
  recordCount: number,
  graphEdgeCount: number,
): void {
  const metadata: FileBackupMeta = {
    runId,
    createdAt: new Date().toISOString(),
    recordCount,
    graphEdgeCount,
  }
  writeFileSync(
    path.join(directory, '.backup_meta.json'),
    JSON.stringify(metadata, null, 2),
    'utf8',
  )
}

/** Whether a directory exists and holds at least one entry. */
function hasEntries(directory: string): boolean {
  try {
    return readdirSync(directory).length > 0
  } catch {
    return false
  }
}

/** Normalizes a relation date: date-only becomes midnight UTC, ISO is kept. */
function normalizeRelationDate(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${text}T00:00:00.000Z`
  return text
}

/** Maps an entity owner directory name back to its namespace. */
function ownerFromEntityDirectory(name: string): string {
  if (name === 'main') return AGENT_USER_ID
  if (name === 'shared') return SHARED_MEMORY_OWNER
  if (name.startsWith('sprite_')) return `sprite:${name.slice('sprite_'.length)}`
  return ''
}

function deterministicEdgeId(
  owner: string,
  subjectId: string,
  predicate: string,
  objectId: string,
  validFrom: string,
  validTo: string | null,
): string {
  const digest = createHash('sha1')
    .update(
      [
        owner,
        subjectId,
        predicate.normalize('NFKC').trim().toLowerCase(),
        objectId,
        validFrom,
        validTo ?? '',
      ].join('\u0000'),
      'utf8',
    )
    .digest('hex')
  return `edge_${digest.slice(0, 16)}`
}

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

/** One relation line of an Obsidian entity card. */
interface EntityRelationEntry {
  predicate: string
  objectId: string
  objectName: string
  validFrom: string
  validTo: string | null
  source?: string
}

interface EntityCard {
  name: string
  aliases: string[]
  current: EntityRelationEntry[]
  historical: EntityRelationEntry[]
}

const ENTITY_CURRENT_TITLE = '## Current Relations'
const ENTITY_HISTORICAL_TITLE = '## Historical Relations'
/** `- predicate → [[slug|Name]] (from~) · source: `path``, or the closed form. */
const ENTITY_RELATION_LINE =
  /^-\s+(.+?)\s+→\s+\[\[([^\]|]+)\|([^\]]+)\]\]\s+\(([^)]*)\)(?:\s+·\s+source:\s+`([^`]+)`)?\s*$/

function sanitizeLinkText(value: string): string {
  return value
    .replace(/[|\][\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Reads one date range written between the parentheses of a relation line. */
function parseRelationDates(text: string): { validFrom: string; validTo: string | null } {
  const [fromRaw = '', toRaw = ''] = text.split('~').map((part) => part.trim())
  return { validFrom: fromRaw, validTo: toRaw || null }
}

function parseEntityRelationLine(line: string): EntityRelationEntry | null {
  const match = ENTITY_RELATION_LINE.exec(line.trim())
  if (!match) return null
  const predicate = match[1]!.trim()
  const objectId = match[2]!.trim()
  const objectName = match[3]!.trim()
  if (!predicate || !objectId || !objectName) return null
  const { validFrom, validTo } = parseRelationDates(match[4] ?? '')
  const source = match[5]?.trim()
  return {
    predicate,
    objectId,
    objectName,
    validFrom,
    validTo,
    ...(source ? { source } : {}),
  }
}

function sameRelation(
  left: Pick<EntityRelationEntry, 'predicate' | 'objectId'>,
  right: Pick<EntityRelationEntry, 'predicate' | 'objectId'>,
): boolean {
  return (
    left.objectId === right.objectId &&
    left.predicate.normalize('NFKC').trim().toLowerCase() ===
      right.predicate.normalize('NFKC').trim().toLowerCase()
  )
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
  /** Root of the Obsidian entity cards written by `applyRelations`. */
  private readonly entitiesDirectory: string
  /** Directory post-commit source links are relative to; the live directory. */
  private readonly linkDirectory: string
  private readonly linkEntitiesDirectory: string

  constructor(
    private readonly directory: string,
    options: FileMemoryStoreOptions = {},
  ) {
    this.logger = options.logger
    const resolved = path.resolve(directory)
    const explicit = options.entitiesDirectory?.trim()
    this.entitiesDirectory = explicit
      ? path.resolve(explicit)
      : path.basename(resolved) === 'long_term'
        ? path.join(path.dirname(resolved), 'entities')
        : path.join(resolved, 'entities')
    this.linkDirectory = options.linkDirectory ? path.resolve(options.linkDirectory) : resolved
    this.linkEntitiesDirectory = options.linkEntitiesDirectory
      ? path.resolve(options.linkEntitiesDirectory)
      : this.entitiesDirectory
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

  /** Resolved entity-card directories, one per namespace. */
  readableEntityDirs(owners: string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const owner of owners) {
      const dir = path.resolve(this.entitiesDirectory, this.ownerDirName(owner))
      if (seen.has(dir)) continue
      seen.add(dir)
      out.push(dir)
    }
    return out
  }

  private entityPath(owner: string, entityId: string): string {
    return path.join(this.entitiesDirectory, this.ownerDirName(owner), `${entityId}.md`)
  }

  /**
   * Reads the two relation sections of one entity card. A missing or
   * hand-edited file yields whatever could be parsed, never an error.
   */
  private readEntityCard(file: string, fallbackName: string): EntityCard {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return { name: fallbackName, aliases: [], current: [], historical: [] }
    }
    const parsed = parseDocument(text)
    const frontmatter = parsed?.frontmatter ?? {}
    const rawName = typeof frontmatter['name'] === 'string' ? frontmatter['name'].trim() : ''
    const name = rawName || fallbackName
    const aliases = Array.isArray(frontmatter['aliases'])
      ? uniqueStrings(frontmatter['aliases']).filter((alias) => alias.trim().length > 0)
      : []
    const current: EntityRelationEntry[] = []
    const historical: EntityRelationEntry[] = []
    let section: 'current' | 'historical' | null = null
    for (const line of (parsed?.body ?? text).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === ENTITY_CURRENT_TITLE) {
        section = 'current'
        continue
      }
      if (trimmed === ENTITY_HISTORICAL_TITLE) {
        section = 'historical'
        continue
      }
      if (trimmed.startsWith('## ')) {
        section = null
        continue
      }
      if (!section || !trimmed.startsWith('-')) continue
      const entry = parseEntityRelationLine(trimmed)
      if (!entry) continue
      if (section === 'current') {
        current.push({ ...entry, validTo: null })
      } else {
        historical.push({ ...entry, validTo: entry.validTo ?? '' })
      }
    }
    return { name, aliases, current, historical }
  }

  /** Writes one entity card atomically: `.tmp` then `renameSync`. */
  private writeEntityCard(file: string, owner: string, card: EntityCard, now: string): void {
    const name = displayEntityName(card.name) || 'Entity'
    const aliases = uniqueStrings([...card.aliases, name])
    const lines = [`# ${sanitizeLinkText(name)}`, '', ENTITY_CURRENT_TITLE]
    for (const entry of card.current) lines.push(this.entityRelationLine(entry))
    lines.push('', ENTITY_HISTORICAL_TITLE)
    for (const entry of card.historical) lines.push(this.entityRelationLine(entry))
    const body = `${lines.join('\n').trimEnd()}\n`
    const frontmatter = {
      id: canonicalEntityId(name),
      name,
      owner,
      aliases,
      updated_at: now,
    }
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, serializeDocument(frontmatter, body), 'utf8')
    renameSync(tmp, file)
  }

  private entityRelationLine(entry: EntityRelationEntry): string {
    const predicate = sanitizeLinkText(entry.predicate) || 'related_to'
    const objectName = sanitizeLinkText(entry.objectName) || entry.objectId
    const window = entry.validTo
      ? `(${entry.validFrom} ~ ${entry.validTo})`
      : `(${entry.validFrom}~)`
    const source =
      !entry.validTo && entry.source
        ? ` · source: \`${entry.source.replace(/[`\r\n]+/g, '')}\``
        : ''
    return `- ${predicate} → [[${entry.objectId}|${objectName}]] ${window}${source}`
  }

  /** Creates a minimal target card so the wikilink resolves in Obsidian. */
  private ensureEntityStub(owner: string, entityId: string, name: string, now: string): void {
    const file = this.entityPath(owner, entityId)
    if (existsSync(file)) return
    this.writeEntityCard(
      file,
      owner,
      {
        name: displayEntityName(name),
        aliases: [],
        current: [],
        historical: [],
      },
      now,
    )
  }

  /** Path of a source memory file relative to the entity card linking it. */
  private memoryLinkPath(sourceMemoryId: string | undefined, entityFile: string): string | null {
    if (!sourceMemoryId) return null
    const memoryFile = this.filePaths.get(sourceMemoryId)
    if (!memoryFile) return null
    // A staging store keeps the same internal layout as the live one, so the
    // link is computed between the post-commit locations and survives the
    // directory rename in `commit()`.
    const liveMemory = path.join(this.linkDirectory, path.relative(this.directory, memoryFile))
    const liveEntity = path.join(
      this.linkEntitiesDirectory,
      path.relative(this.entitiesDirectory, entityFile),
    )
    return path.relative(path.dirname(liveEntity), liveMemory).split(path.sep).join('/')
  }

  /**
   * Records temporal relations in Obsidian entity cards. Only the subject
   * card that a relation touches is read and written; no relation graph is
   * held in Node memory.
   */
  async applyRelations(
    owner: string,
    relations: MemoryRelationInput[],
    options: {
      sourceMemoryId?: string
      now?: string
      embed?: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
      signal?: AbortSignal
    } = {},
  ): Promise<{ added: number; invalidated: number }> {
    const ownerId = canonicalUserId(owner)
    const now = options.now ?? new Date().toISOString()
    const nowDate = fileDate(now)
    let added = 0
    let invalidated = 0

    for (const relation of relations) {
      if (options.signal?.aborted) break
      const subject = displayEntityName(relation.subject)
      const predicate = displayEntityName(relation.predicate)
      const object = displayEntityName(relation.object)
      if (!subject || !predicate || !object) continue
      const subjectId = canonicalEntityId(subject)
      const objectId = canonicalEntityId(object)
      if (!subjectId || !objectId) continue
      const subjectFile = this.entityPath(ownerId, subjectId)
      const exists = existsSync(subjectFile)
      if (relation.op === 'add') {
        const card = this.readEntityCard(subjectFile, subject)
        const duplicate = card.current.some((entry) => sameRelation(entry, { predicate, objectId }))
        if (!duplicate) {
          const source = this.memoryLinkPath(options.sourceMemoryId, subjectFile)
          card.current.push({
            predicate,
            objectId,
            objectName: object,
            validFrom: nowDate,
            validTo: null,
            ...(source ? { source } : {}),
          })
          added += 1
        }
        this.ensureEntityStub(ownerId, objectId, object, now)
        if (!exists || !duplicate) this.writeEntityCard(subjectFile, ownerId, card, now)
        continue
      }

      if (!exists) continue
      const card = this.readEntityCard(subjectFile, subject)
      const active = card.current.filter((entry) => sameRelation(entry, { predicate, objectId }))
      if (active.length === 0) continue
      card.current = card.current.filter((entry) => !sameRelation(entry, { predicate, objectId }))
      for (const entry of active) {
        card.historical.push({ ...entry, validTo: nowDate, source: undefined })
      }
      invalidated += active.length
      this.writeEntityCard(subjectFile, ownerId, card, now)
    }

    return { added, invalidated }
  }

  // ---------------------------------------------------------------------------
  // Portability, staging, and migration backups
  // ---------------------------------------------------------------------------

  /** Streams every record, active or archived, in stable batches. */
  async *exportMemories(options: { signal?: AbortSignal } = {}): AsyncIterable<MemoryRecord[]> {
    let batch: MemoryRecord[] = []
    for (const record of this.records.values()) {
      if (options.signal?.aborted) return
      batch.push({
        ...record,
        tags: [...record.tags],
        metadata: { ...record.metadata },
      })
      if (batch.length >= EXPORT_BATCH) {
        yield batch
        batch = []
      }
    }
    if (batch.length > 0) yield batch
  }

  /**
   * Streams every relation on every entity card under every namespace
   * directory. Source paths become memory ids again through the live path map,
   * and the deterministic edge ids make repeated exports idempotent.
   */
  async *exportGraphEdges(options: { signal?: AbortSignal } = {}): AsyncIterable<GraphEdge[]> {
    const reverseMemoryPaths = new Map<string, string>()
    for (const [id, file] of this.filePaths) {
      reverseMemoryPaths.set(path.resolve(file), id)
    }
    let ownerDirs: string[]
    try {
      ownerDirs = readdirSync(this.entitiesDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right))
    } catch {
      return
    }

    const seen = new Set<string>()
    let batch: GraphEdge[] = []
    for (const dirName of ownerDirs) {
      if (options.signal?.aborted) return
      const directory = path.join(this.entitiesDirectory, dirName)
      let files: Dirent[]
      try {
        files = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
          left.name.localeCompare(right.name),
        )
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue
        if (options.signal?.aborted) return
        const entityFile = path.join(directory, file.name)
        let parsed: ReturnType<typeof parseDocument>
        try {
          parsed = parseDocument(readFileSync(entityFile, 'utf8'))
        } catch {
          continue
        }
        if (!parsed) continue
        const frontmatter = parsed.frontmatter
        const fallbackName = path.basename(file.name, path.extname(file.name))
        const cardName =
          (typeof frontmatter['name'] === 'string' && frontmatter['name'].trim()) || fallbackName
        const subjectName = displayEntityName(cardName)
        const subjectId =
          (typeof frontmatter['id'] === 'string' && frontmatter['id'].trim()) ||
          canonicalEntityId(subjectName)
        if (!subjectId) continue
        const ownerRaw = typeof frontmatter['owner'] === 'string' ? frontmatter['owner'] : ''
        const mappedOwner = ownerFromEntityDirectory(dirName)
        const owner = canonicalUserId(ownerRaw.trim() || mappedOwner)
        const card = this.readEntityCard(entityFile, subjectName)
        const entries: Array<{ entry: EntityRelationEntry; active: boolean }> = [
          ...card.current.map((entry) => ({ entry, active: true })),
          ...card.historical.map((entry) => ({ entry, active: false })),
        ]
        for (const { entry, active } of entries) {
          const validFrom = normalizeRelationDate(entry.validFrom) ?? '1970-01-01T00:00:00.000Z'
          const validTo = active ? null : normalizeRelationDate(entry.validTo)
          const edgeId = deterministicEdgeId(
            owner,
            subjectId,
            entry.predicate,
            entry.objectId,
            validFrom,
            validTo,
          )
          if (seen.has(edgeId)) continue
          seen.add(edgeId)
          let sourceMemoryId: string | undefined
          if (entry.source) {
            const resolved = path.resolve(path.dirname(entityFile), entry.source)
            sourceMemoryId = reverseMemoryPaths.get(resolved)
          }
          const edge: GraphEdge = {
            id: edgeId,
            owner,
            subject_id: subjectId,
            subject_name: subjectName,
            predicate: entry.predicate,
            object_id: entry.objectId,
            object_name: entry.objectName,
            valid_from: validFrom,
            valid_to: validTo,
            ...(sourceMemoryId ? { source_memory_id: sourceMemoryId } : {}),
          }
          batch.push(edge)
          if (batch.length >= EXPORT_BATCH) {
            yield batch
            batch = []
          }
        }
      }
    }
    if (batch.length > 0) yield batch
  }

  /**
   * Writes exported relations into Obsidian entity cards: active relations go
   * to `## Current Relations` (with their source-memory link), closed ones to
   * `## Historical Relations`. Cards are rewritten atomically.
   */
  async importGraphEdges(
    edges: GraphEdge[],
    options: {
      embed?: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
      signal?: AbortSignal
    } = {},
  ): Promise<number> {
    if (edges.length === 0) return 0
    interface Group {
      owner: string
      subjectId: string
      subjectName: string
      edges: GraphEdge[]
    }
    const groups = new Map<string, Group>()
    for (const edge of edges) {
      if (options.signal?.aborted) break
      const owner = canonicalUserId(edge.owner)
      const subjectName = displayEntityName(edge.subject_name)
      const subjectId = edge.subject_id || canonicalEntityId(subjectName)
      if (!subjectId) continue
      const key = `${owner}\u0000${subjectId}`
      const group = groups.get(key)
      if (group) group.edges.push(edge)
      else groups.set(key, { owner, subjectId, subjectName, edges: [edge] })
    }

    let added = 0
    for (const group of groups.values()) {
      if (options.signal?.aborted) break
      const now = new Date().toISOString()
      const subjectFile = this.entityPath(group.owner, group.subjectId)
      const existed = existsSync(subjectFile)
      const card = this.readEntityCard(subjectFile, group.subjectName)
      let changed = !existed
      for (const edge of group.edges) {
        const predicate = displayEntityName(edge.predicate)
        const objectName = displayEntityName(edge.object_name)
        const objectId = edge.object_id || canonicalEntityId(objectName)
        if (!predicate || !objectId) continue
        const validFrom = fileDate(edge.valid_from)
        if (edge.valid_to === null || edge.valid_to === undefined || edge.valid_to === '') {
          const duplicate = card.current.find((entry) =>
            sameRelation(entry, { predicate, objectId }),
          )
          const source = this.memoryLinkPath(edge.source_memory_id, subjectFile)
          if (!duplicate) {
            card.current.push({
              predicate,
              objectId,
              objectName,
              validFrom,
              validTo: null,
              ...(source ? { source } : {}),
            })
            added += 1
            changed = true
          } else if (!duplicate.source && source) {
            // A relation copied before its source memory reached the staging
            // store gets its link on the reconciliation pass.
            duplicate.source = source
            changed = true
          }
        } else {
          const validTo = fileDate(edge.valid_to)
          // A closed relation replaces the still-active copy an earlier pass
          // copied, unless the active copy starts after the closing date (a
          // re-added relation keeps both lines).
          const activeIndex = card.current.findIndex(
            (entry) =>
              sameRelation(entry, { predicate, objectId }) &&
              entry.validFrom.localeCompare(validTo) <= 0,
          )
          if (activeIndex >= 0) {
            card.current.splice(activeIndex, 1)
            changed = true
          }
          const duplicate = card.historical.some(
            (entry) =>
              sameRelation(entry, { predicate, objectId }) &&
              entry.validFrom === validFrom &&
              (entry.validTo ?? '') === validTo,
          )
          if (!duplicate) {
            card.historical.push({
              predicate,
              objectId,
              objectName,
              validFrom,
              validTo,
            })
            added += 1
            changed = true
          }
        }
        this.ensureEntityStub(group.owner, objectId, objectName, now)
      }
      if (changed) this.writeEntityCard(subjectFile, group.owner, card, now)
    }
    return added
  }

  /** Live record count plus the number of temporal relations on disk. */
  async countAllRecords(signal?: AbortSignal): Promise<{
    memories: number
    graphEdges: number
    stagedMemories: number
    stagedGraphEdges: number
  }> {
    return {
      memories: this.records.size,
      graphEdges: await this.countGraphEdges(signal),
      stagedMemories: 0,
      stagedGraphEdges: 0,
    }
  }

  private async countGraphEdges(signal?: AbortSignal): Promise<number> {
    let total = 0
    for await (const batch of this.exportGraphEdges({ ...(signal ? { signal } : {}) })) {
      total += batch.length
    }
    return total
  }

  /**
   * Moves the live Markdown trees aside when a migration leaves this backend.
   * Only non-empty directories are renamed, so an unused empty `long_term/`
   * stays available for a later switch back.
   */
  async archiveCurrentToBackup(runId: string): Promise<MemoryMigrationBackup[]> {
    const now = new Date().toISOString()
    const pairs = [
      {
        live: this.directory,
        source: 'long_term' as const,
        recordCount: this.records.size,
        graphEdgeCount: 0,
      },
      {
        live: this.entitiesDirectory,
        source: 'entities' as const,
        recordCount: countMarkdownFiles(this.entitiesDirectory),
        graphEdgeCount: await this.countGraphEdges(),
      },
    ]
    const backups: MemoryMigrationBackup[] = []
    const moved: Array<{ from: string; to: string }> = []
    try {
      for (const pair of pairs) {
        if (!existsSync(pair.live) || !hasEntries(pair.live)) continue
        const target = path.join(
          path.dirname(pair.live),
          `${path.basename(pair.live)}${FILE_BACKUP_SUFFIX}${runId}`,
        )
        if (existsSync(target)) {
          throw new Error(`Migration backup already exists: ${target}`)
        }
        renameSync(pair.live, target)
        moved.push({ from: pair.live, to: target })
        writeFileBackupMeta(target, runId, pair.recordCount, pair.graphEdgeCount)
        backups.push({
          id: `file_directory:${path.basename(target)}`,
          kind: 'file_directory',
          name: path.basename(target),
          source: pair.source,
          recordCount: pair.recordCount,
          dimension: null,
          embedderModel: null,
          createdAt: now,
        })
      }
    } catch (err) {
      for (const action of moved.reverse()) {
        try {
          renameSync(action.to, action.from)
        } catch {
          // A failed rollback is reported by the migration status, not hidden.
        }
      }
      throw err
    }
    return backups
  }

  /**
   * Opens the sibling staging trees of one migration run. The staging store
   * keeps the live directory layout, and computes source links against the
   * live directories, so `commit` can rename them into place unchanged.
   */
  async beginMigrationStaging(options: {
    runId: string
    embedder?: EmbedderDescriptor
    signal?: AbortSignal
  }): Promise<MemoryMigrationStagingSession> {
    const runId = options.runId
    const memoryParent = path.dirname(this.directory)
    const entitiesParent = path.dirname(this.entitiesDirectory)
    const stagingMemory = path.join(
      memoryParent,
      `${path.basename(this.directory)}${FILE_STAGING_SUFFIX}${runId}`,
    )
    const stagingEntities = path.join(
      entitiesParent,
      `${path.basename(this.entitiesDirectory)}${FILE_STAGING_SUFFIX}${runId}`,
    )
    rmSync(stagingMemory, { recursive: true, force: true })
    rmSync(stagingEntities, { recursive: true, force: true })
    mkdirSync(stagingMemory, { recursive: true })
    mkdirSync(stagingEntities, { recursive: true })
    const stagingStore = new FileMemoryStore(stagingMemory, {
      entitiesDirectory: stagingEntities,
      linkDirectory: this.directory,
      linkEntitiesDirectory: this.entitiesDirectory,
    })
    try {
      await stagingStore.init()
    } catch (err) {
      rmSync(stagingMemory, { recursive: true, force: true })
      rmSync(stagingEntities, { recursive: true, force: true })
      throw err
    }
    if (options.signal?.aborted) {
      await stagingStore.close()
      rmSync(stagingMemory, { recursive: true, force: true })
      rmSync(stagingEntities, { recursive: true, force: true })
      throw new Error('Memory migration staging was cancelled')
    }

    const closeStaging = async (): Promise<void> => {
      try {
        await stagingStore.close()
      } catch {
        // Closing only drops in-memory maps.
      }
    }

    const session: MemoryMigrationStagingSession = {
      runId,
      writeMemories: async (batch, signal): Promise<void> => {
        if (signal?.aborted) throw new Error('Memory migration staging was cancelled')
        for (const item of batch) await stagingStore.upsert(item.record)
      },
      deleteMemories: async (ids, signal): Promise<void> => {
        if (signal?.aborted) throw new Error('Memory migration staging was cancelled')
        for (const id of ids) await stagingStore.delete(id, { hard: true })
      },
      writeGraphEdges: async (batch, signal): Promise<void> => {
        if (signal?.aborted) throw new Error('Memory migration staging was cancelled')
        await stagingStore.importGraphEdges(batch.map((item) => item.edge))
      },
      commit: async (commitOptions = {}): Promise<{ backupsCreated: MemoryMigrationBackup[] }> => {
        const existingEntityEdgeCount = await this.countGraphEdges()
        await closeStaging()
        const signal = commitOptions.signal
        const createdAt = new Date().toISOString()
        const backupsCreated: MemoryMigrationBackup[] = []
        const actions: Array<{
          live: string
          staging: string
          backup: string | null
          placed: boolean
        }> = []
        const pairs = [
          {
            live: this.directory,
            staging: stagingMemory,
            source: 'long_term' as const,
            recordCount: () => this.records.size,
            graphEdgeCount: () => 0,
          },
          {
            live: this.entitiesDirectory,
            staging: stagingEntities,
            source: 'entities' as const,
            recordCount: () => countMarkdownFiles(this.entitiesDirectory),
            graphEdgeCount: () => existingEntityEdgeCount,
          },
        ]
        try {
          for (const pair of pairs) {
            if (signal?.aborted) throw new Error('Memory migration commit was cancelled')
            const action = {
              live: pair.live,
              staging: pair.staging,
              backup: null as string | null,
              placed: false,
            }
            actions.push(action)
            if (existsSync(pair.live) && hasEntries(pair.live)) {
              const backup = path.join(
                path.dirname(pair.live),
                `${path.basename(pair.live)}${FILE_BACKUP_SUFFIX}${runId}`,
              )
              if (existsSync(backup)) {
                throw new Error(`Migration backup already exists: ${backup}`)
              }
              const recordCount = pair.recordCount()
              renameSync(pair.live, backup)
              action.backup = backup
              writeFileBackupMeta(backup, runId, recordCount, pair.graphEdgeCount())
              backupsCreated.push({
                id: `file_directory:${path.basename(backup)}`,
                kind: 'file_directory',
                name: path.basename(backup),
                source: pair.source,
                recordCount,
                dimension: null,
                embedderModel: null,
                createdAt,
              })
            } else if (existsSync(pair.live)) {
              rmSync(pair.live, { recursive: true, force: true })
            }
            mkdirSync(path.dirname(pair.live), { recursive: true })
            renameSync(pair.staging, pair.live)
            action.placed = true
          }
        } catch (err) {
          for (const action of actions.reverse()) {
            try {
              if (action.placed) renameSync(action.live, action.staging)
              if (action.backup) renameSync(action.backup, action.live)
            } catch {
              // Best-effort rollback; the thrown error still tells the truth.
            }
          }
          throw err
        }
        await this.init()
        return { backupsCreated }
      },
      abort: async (): Promise<void> => {
        await closeStaging()
        rmSync(stagingMemory, { recursive: true, force: true })
        rmSync(stagingEntities, { recursive: true, force: true })
      },
    }
    return session
  }

  /**
   * File memory is lexical by design: there is neither a vector collection to
   * re-embed nor an embedder the directory depends on, so the answer always
   * reports compatibility. Backups beside the directory are still listed.
   */
  async inspectMigrationStatus(options: {
    embedder: EmbedderDescriptor
    probeDimension?: () => Promise<number | null>
    signal?: AbortSignal
  }): Promise<Omit<MemoryMigrationStatusSnapshot, 'job'>> {
    const listed = await this.listBackups(options.signal)
    return {
      storeName: this.name,
      currentEmbedder: options.embedder,
      needsReembed: false,
      canReembed: false,
      collections: [
        {
          name: 'long_term',
          recordCount: this.records.size,
          stagedLexicalCount: 0,
          dimension: null,
          embedderKind: null,
          embedderModel: null,
          embedderFingerprint: null,
          status: 'compatible',
        },
        {
          name: 'entities',
          recordCount: await this.countGraphEdges(),
          stagedLexicalCount: 0,
          dimension: null,
          embedderKind: null,
          embedderModel: null,
          embedderFingerprint: null,
          status: 'compatible',
        },
      ],
      backups: listed.backups,
      stagingLeftovers: listed.stagingLeftovers,
    }
  }

  async listBackups(signal?: AbortSignal): Promise<{
    backups: MemoryMigrationBackup[]
    stagingLeftovers: string[]
  }> {
    const root = path.dirname(this.directory)
    const file = listFileMemoryBackups(root)
    if (signal?.aborted) return { backups: [], stagingLeftovers: [] }
    const chroma = listChromaDirectoryBackups(root)
    const seen = new Set<string>()
    const backups: MemoryMigrationBackup[] = []
    for (const backup of [...file.backups, ...chroma]) {
      if (seen.has(backup.id)) continue
      seen.add(backup.id)
      backups.push(backup)
    }
    return { backups, stagingLeftovers: [...file.stagingLeftovers] }
  }

  async cleanupBackups(
    options: {
      names?: string[]
      includeStagingLeftovers?: boolean
      signal?: AbortSignal
    } = {},
  ): Promise<MemoryBackupCleanupResult> {
    const root = path.dirname(this.directory)
    const includeStaging = options.includeStagingLeftovers === true
    const requested = options.names
    // Chroma-directory names are handled by their own helper; everything else
    // goes through the file helper, which refuses a live or unrelated name
    // instead of silently dropping it.
    const fileNames = requested
      ? requested.filter((name) => !directoryBackupName(name).startsWith(CHROMA_BACKUP_PREFIX))
      : undefined
    const chromaNames = requested
      ? requested.filter((name) => directoryBackupName(name).startsWith(CHROMA_BACKUP_PREFIX))
      : undefined
    const file = cleanupFileMemoryBackups(root, {
      ...(fileNames ? { names: fileNames } : {}),
      ...(includeStaging ? { includeStagingLeftovers: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const chroma = cleanupChromaDirectoryBackups(root, chromaNames)
    return {
      deleted: [...file.deleted, ...chroma.deleted],
      failed: [...file.failed, ...chroma.failed],
    }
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
