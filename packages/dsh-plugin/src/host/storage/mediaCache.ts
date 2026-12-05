import { createHash, randomBytes } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'

export interface MediaCacheEntryMeta {
  readonly coworkerId: string
  readonly roomId: string
  readonly attachmentId: string
  readonly filename: string
  readonly mediaType: string
  readonly sha256?: string
  readonly kind?: string
}

export interface MediaCacheEntry extends MediaCacheEntryMeta {
  readonly key: string
  readonly size: number
  /** Absolute path on this machine; never sent to the Client. */
  readonly localPath: string
  readonly downloadedAt: string
  readonly lastAccessAt: string
}

export interface MediaCacheStats {
  readonly fileCount: number
  readonly totalBytes: number
}

export interface MediaCachePruneOptions {
  readonly maxBytes?: number
  readonly olderThanMs?: number
}

export interface MediaCachePruneResult {
  readonly removedCount: number
  readonly freedBytes: number
}

interface MediaIndex {
  version: number
  entries: MediaCacheEntry[]
}

const INDEX_VERSION = 1
const INDEX_FILE = 'index.json'

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'entry'
}

function extensionOf(filename: string, mediaType: string): string {
  const fromName = path.extname(filename).toLowerCase()
  if (/^\.[a-z0-9]{1,12}$/.test(fromName)) return fromName
  const fromType =
    mediaType
      .split('/')[1]
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, '') ?? ''
  return fromType ? `.${fromType}` : '.bin'
}

/**
 * Local downloaded-media cache under `<dshHome>/coworker/cache/media/`.
 *
 * Files are stored by a hashed safe key (room/attachment ids may contain `:`
 * or path separators), while `index.json` records the original metadata. The
 * index is written atomically (temp file + rename) so a crash never leaves a
 * truncated manifest that would orphan every downloaded file.
 */
export class MediaCache {
  private readonly cacheDir: string
  private readonly indexFile: string
  private readonly now: () => Date
  private entries = new Map<string, MediaCacheEntry>()
  private loaded = false
  private writing = false

  constructor(options: { readonly cacheDir: string; readonly now?: () => Date }) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.indexFile = path.join(this.cacheDir, INDEX_FILE)
    this.now = options.now ?? (() => new Date())
    mkdirSync(this.cacheDir, { recursive: true })
  }

  get directory(): string {
    return this.cacheDir
  }

  /** Stable, filesystem-safe key for one attachment in one room. */
  keyFor(coworkerId: string, roomId: string, attachmentId: string): string {
    return JSON.stringify([coworkerId, roomId, attachmentId])
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.indexFile)) return
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8')) as Partial<MediaIndex>
      const entries = Array.isArray(parsed.entries) ? parsed.entries : []
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const key = typeof entry.key === 'string' ? entry.key : ''
        const localPath = typeof entry.localPath === 'string' ? entry.localPath : ''
        if (!key || !localPath) continue
        this.entries.set(key, {
          key,
          coworkerId: String(entry.coworkerId ?? ''),
          roomId: String(entry.roomId ?? ''),
          attachmentId: String(entry.attachmentId ?? ''),
          filename: String(entry.filename ?? path.basename(localPath)),
          mediaType: String(entry.mediaType ?? 'application/octet-stream'),
          ...(entry.sha256 ? { sha256: String(entry.sha256) } : {}),
          ...(entry.kind ? { kind: String(entry.kind) } : {}),
          size: Math.max(0, Number(entry.size) || 0),
          localPath,
          downloadedAt: String(entry.downloadedAt ?? ''),
          lastAccessAt: String(entry.lastAccessAt ?? ''),
        })
      }
    } catch {
      // A corrupt manifest degrades to an empty cache; files are re-fetched.
      this.entries.clear()
    }
  }

  private persist(): void {
    if (this.writing) return
    this.writing = true
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const payload: MediaIndex = {
        version: INDEX_VERSION,
        entries: [...this.entries.values()].sort((a, b) => a.key.localeCompare(b.key)),
      }
      const temp = `${this.indexFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
      renameSync(temp, this.indexFile)
    } finally {
      this.writing = false
    }
  }

  /** Resolve one cached entry, verifying the file still exists on disk. */
  get(key: string): MediaCacheEntry | null {
    this.load()
    const entry = this.entries.get(key)
    if (!entry) return null
    if (!existsSync(entry.localPath)) {
      this.entries.delete(key)
      this.persist()
      return null
    }
    const touched: MediaCacheEntry = { ...entry, lastAccessAt: this.now().toISOString() }
    this.entries.set(key, touched)
    this.persist()
    return touched
  }

  getByLocation(coworkerId: string, roomId: string, attachmentId: string): MediaCacheEntry | null {
    return this.get(this.keyFor(coworkerId, roomId, attachmentId))
  }

  private targetPath(key: string, filename: string, mediaType: string): string {
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
    const base = `${safeSegment(key.split('::').at(-1) ?? 'file')}-${digest}`
    return path.join(this.cacheDir, `${base}${extensionOf(filename, mediaType)}`)
  }

  private commit(meta: MediaCacheEntryMeta, sourcePath: string, size: number): MediaCacheEntry {
    const key = this.keyFor(meta.coworkerId, meta.roomId, meta.attachmentId)
    const target = this.targetPath(key, meta.filename, meta.mediaType)
    if (path.resolve(sourcePath) !== path.resolve(target)) {
      renameSync(sourcePath, target)
    }
    const now = this.now().toISOString()
    const entry: MediaCacheEntry = {
      key,
      coworkerId: meta.coworkerId,
      roomId: meta.roomId,
      attachmentId: meta.attachmentId,
      filename: meta.filename,
      mediaType: meta.mediaType || 'application/octet-stream',
      ...(meta.sha256 ? { sha256: meta.sha256 } : {}),
      ...(meta.kind ? { kind: meta.kind } : {}),
      size,
      localPath: target,
      downloadedAt: now,
      lastAccessAt: now,
    }
    this.entries.set(key, entry)
    this.persist()
    return entry
  }

  /** Store an in-memory buffer, replacing any previous copy for this key. */
  putBuffer(meta: MediaCacheEntryMeta, data: Buffer): MediaCacheEntry {
    this.load()
    mkdirSync(this.cacheDir, { recursive: true })
    const key = this.keyFor(meta.coworkerId, meta.roomId, meta.attachmentId)
    const temp = path.join(
      this.cacheDir,
      `.${safeSegment(key)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    )
    writeFileSync(temp, data)
    return this.commit(meta, temp, data.byteLength)
  }

  /** Stream a response body into the cache without holding it twice in RAM. */
  async putStream(meta: MediaCacheEntryMeta, readable: Readable): Promise<MediaCacheEntry> {
    this.load()
    mkdirSync(this.cacheDir, { recursive: true })
    const key = this.keyFor(meta.coworkerId, meta.roomId, meta.attachmentId)
    const temp = path.join(
      this.cacheDir,
      `.${safeSegment(key)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    )
    await pipeline(readable, createWriteStream(temp))
    return this.commit(meta, temp, statSync(temp).size)
  }

  /** Read a cached file as a stream; the caller owns the response lifecycle. */
  createReadStream(
    key: string,
    range?: { readonly start: number; readonly end: number },
  ): Readable | null {
    const entry = this.get(key)
    if (!entry) return null
    return createReadStream(entry.localPath, range)
  }

  stats(): MediaCacheStats {
    this.load()
    let fileCount = 0
    let totalBytes = 0
    for (const entry of [...this.entries.values()]) {
      if (!existsSync(entry.localPath)) {
        this.entries.delete(entry.key)
        continue
      }
      fileCount += 1
      totalBytes += entry.size
    }
    return { fileCount, totalBytes }
  }

  /**
   * Remove old files first, then evict the least-recently-used entries until
   * the cache fits under `maxBytes`. Both options are independent constraints.
   */
  prune(options: MediaCachePruneOptions = {}): MediaCachePruneResult {
    this.load()
    const now = this.now().getTime()
    const maxBytes =
      options.maxBytes === undefined ? null : Math.max(0, Math.trunc(options.maxBytes))
    const olderThanMs =
      options.olderThanMs === undefined ? null : Math.max(0, Math.trunc(options.olderThanMs))
    const ordered = [...this.entries.values()].sort(
      (a, b) => (Date.parse(a.lastAccessAt) || 0) - (Date.parse(b.lastAccessAt) || 0),
    )
    let removedCount = 0
    let freedBytes = 0
    let total = ordered.reduce((sum, entry) => sum + Math.max(0, entry.size), 0)
    const remove = (entry: MediaCacheEntry): void => {
      this.entries.delete(entry.key)
      removedCount += 1
      total -= Math.max(0, entry.size)
      freedBytes += Math.max(0, entry.size)
      try {
        rmSync(entry.localPath, { force: true })
      } catch {
        // A file already gone or locked by a reader is left out of the index.
      }
    }
    for (const entry of [...ordered]) {
      if (olderThanMs === null) break
      const accessed = Date.parse(entry.lastAccessAt)
      const stamp = Number.isFinite(accessed) ? accessed : 0
      if (now - stamp < olderThanMs) continue
      remove(entry)
      ordered.splice(ordered.indexOf(entry), 1)
    }
    if (maxBytes !== null) {
      for (const entry of [...ordered]) {
        if (total <= maxBytes) break
        remove(entry)
      }
    }
    if (removedCount > 0) this.persist()
    return { removedCount, freedBytes }
  }

  /**
   * Drop one cached attachment; used when a room is purged or a file is found
   * to be corrupt. Returns whether an entry existed.
   */
  remove(key: string): boolean {
    this.load()
    const entry = this.entries.get(key)
    if (!entry) return false
    this.entries.delete(key)
    try {
      rmSync(entry.localPath, { force: true })
    } catch {
      // The index no longer references it either way.
    }
    this.persist()
    return true
  }
}
