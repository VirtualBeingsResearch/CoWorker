import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export interface StickerRecord {
  readonly id: string
  readonly name: string
  readonly filename: string
  readonly mediaType: string
  readonly size: number
  readonly createdAt: string
}

export interface StickerAddInput {
  readonly name: string
  readonly filename?: string
  readonly mediaType: string
  readonly dataBase64: string
}

export interface StickerBinary {
  readonly record: StickerRecord
  readonly data: Buffer
}

/** 5 MiB per sticker: enough for a detailed GIF, small enough to keep caches sane. */
export const MAX_STICKER_BYTES = 5 * 1024 * 1024

const STICKERS_FILE = 'stickers.json'

const ALLOWED_MEDIA_TYPES: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
}

function normalizeMediaType(raw: string): string {
  return raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 48)
}

/**
 * User-curated sticker collection under `<dshHome>/coworker/cache/stickers/`:
 * `stickers.json` plus one binary per sticker (`<id><ext>`).
 */
export class StickerStore {
  private readonly dir: string
  private readonly indexFile: string
  private readonly now: () => Date
  private records: StickerRecord[] = []
  private loaded = false

  constructor(options: { readonly directory: string; readonly now?: () => Date }) {
    this.dir = path.resolve(options.directory)
    this.indexFile = path.join(this.dir, STICKERS_FILE)
    this.now = options.now ?? (() => new Date())
    mkdirSync(this.dir, { recursive: true })
  }

  get directory(): string {
    return this.dir
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.indexFile)) return
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return
      this.records = parsed
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          id: String(item['id'] ?? ''),
          name: String(item['name'] ?? ''),
          filename: String(item['filename'] ?? ''),
          mediaType: String(item['mediaType'] ?? ''),
          size: Math.max(0, Number(item['size']) || 0),
          createdAt: String(item['createdAt'] ?? ''),
        }))
        .filter((item) => item.id && item.filename)
    } catch {
      this.records = []
    }
  }

  private persist(): void {
    mkdirSync(this.dir, { recursive: true })
    const temp = `${this.indexFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(temp, JSON.stringify(this.records, null, 2), 'utf8')
    renameSync(temp, this.indexFile)
  }

  private binaryPath(record: StickerRecord): string {
    return path.join(this.dir, `${safeId(record.id)}${path.extname(record.filename)}`)
  }

  list(): StickerRecord[] {
    this.load()
    // Drop records whose binary vanished so the picker never renders a broken image.
    const next = this.records.filter((record) => existsSync(this.binaryPath(record)))
    if (next.length !== this.records.length) {
      this.records = next
      this.persist()
    }
    return [...this.records]
  }

  add(input: StickerAddInput): StickerRecord {
    this.load()
    const mediaType = normalizeMediaType(input.mediaType)
    const extension = ALLOWED_MEDIA_TYPES[mediaType]
    if (!extension) {
      throw new Error('stickers must be PNG, JPEG, GIF, or WebP images')
    }
    const encoded = input.dataBase64.trim()
    if (!encoded) throw new Error('sticker data is required')
    const data = Buffer.from(encoded, 'base64')
    if (data.byteLength === 0) throw new Error('sticker data is empty')
    if (data.byteLength > MAX_STICKER_BYTES) {
      throw new Error(
        `sticker exceeds the ${Math.trunc(MAX_STICKER_BYTES / 1024 / 1024)} MiB limit`,
      )
    }
    const name = input.name.trim() || 'sticker'
    const id = randomBytes(8).toString('hex')
    const base = (input.filename || name).replace(/\.[A-Za-z0-9]+$/, '')
    const filename = `${safeId(base) || 'sticker'}${extension}`
    const record: StickerRecord = {
      id,
      name,
      filename,
      mediaType,
      size: data.byteLength,
      createdAt: this.now().toISOString(),
    }
    mkdirSync(this.dir, { recursive: true })
    const target = this.binaryPath(record)
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, data)
    renameSync(temp, target)
    this.records = [...this.records, record]
    this.persist()
    return record
  }

  readBinary(id: string): StickerBinary | null {
    const record = this.list().find((item) => item.id === id)
    if (!record) return null
    const binary = this.binaryPath(record)
    if (!existsSync(binary)) return null
    try {
      return { record, data: readFileSync(binary) }
    } catch {
      return null
    }
  }

  remove(id: string): boolean {
    this.load()
    const existing = this.records.find((item) => item.id === id)
    if (!existing) return false
    this.records = this.records.filter((item) => item.id !== id)
    try {
      rmSync(this.binaryPath(existing), { force: true })
    } catch {
      // The index no longer references the file either way.
    }
    this.persist()
    return true
  }

  /** Total bytes of all sticker binaries, for the cache statistics row. */
  stats(): { fileCount: number; totalBytes: number } {
    const records = this.list()
    let totalBytes = 0
    for (const record of records) {
      try {
        totalBytes += statSync(this.binaryPath(record)).size
      } catch {
        totalBytes += record.size
      }
    }
    return { fileCount: records.length, totalBytes }
  }
}
