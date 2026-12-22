import { randomBytes } from 'node:crypto'
import {
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { getLogger } from '@coworker/core'

const log = getLogger('channels.detailStore')

const DETAIL_SUBDIR = 'detail'
export const DEFAULT_DETAIL_MAX_FILES = 200
export const DEFAULT_DETAIL_MAX_AGE_MS = 7 * 24 * 3600 * 1000

/**
 * Sanitize an arbitrary request/message identifier into a safe filename stem,
 * matching Python's `src/coworker/channels/detail_store.py::_safe`.
 */
export function safeDetailKey(value: string): string {
  const safe = value.replace(/[^\p{L}\p{N}_.-]/gu, '-').replace(/^[.-]+|[.-]+$/g, '')
  return safe || 'unknown'
}

export interface DetailStoreOptions {
  maxFiles?: number
  maxAgeMs?: number
}

/**
 * Folded-prompt detail store for channel inbound text.
 *
 * When a rendered desktop prompt exceeds the inline fold threshold, its full
 * text is persisted here so the agent can `read_file` it on demand instead of
 * carrying the whole block in context.
 */
export class DetailStore {
  private readonly dir: string
  private readonly maxFiles: number
  private readonly maxAgeMs: number

  constructor(rootDir: string, options: DetailStoreOptions = {}) {
    this.dir = path.resolve(rootDir)
    this.maxFiles = options.maxFiles ?? DEFAULT_DETAIL_MAX_FILES
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_DETAIL_MAX_AGE_MS
  }

  detailPath(key: string): string {
    return path.join(this.dir, DETAIL_SUBDIR, `${safeDetailKey(key)}.txt`)
  }

  writeDetail(key: string, text: string): string {
    const destination = this.detailPath(key)
    mkdirSync(path.dirname(destination), { recursive: true })
    const tmpPath = `${destination}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmpPath, text, 'utf8')
      try {
        renameSync(tmpPath, destination)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          writeFileSync(destination, text, 'utf8')
        } else {
          throw err
        }
      }
    } finally {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore temp cleanup errors
      }
    }
    this.prune()
    return path.resolve(destination)
  }

  prune(nowMs = Date.now()): void {
    const directory = path.join(this.dir, DETAIL_SUBDIR)
    if (!existsSync(directory)) return
    let entries: string[]
    try {
      entries = readdirSync(directory)
    } catch (err) {
      log.warn(`Failed to list detail dir ${directory}:`, err)
      return
    }
    const files: Array<{ full: string; name: string; mtimeMs: number }> = []
    for (const name of entries) {
      const full = path.join(directory, name)
      try {
        const st = statSync(full)
        if (!st.isFile()) continue
        files.push({ full, name, mtimeMs: st.mtimeMs })
      } catch {
        // ignore vanish during prune
      }
    }

    const cutoff = nowMs - this.maxAgeMs
    const survivors: typeof files = []
    for (const file of files) {
      if (file.mtimeMs < cutoff) {
        try {
          rmSync(file.full, { force: true })
        } catch (err) {
          log.warn(`Failed to prune detail file ${file.full}:`, err)
        }
      } else {
        survivors.push(file)
      }
    }

    const excess = survivors.length - this.maxFiles
    if (excess <= 0) return
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
    for (const file of survivors.slice(0, excess)) {
      try {
        rmSync(file.full, { force: true })
      } catch (err) {
        log.warn(`Failed to prune detail file ${file.full}:`, err)
      }
    }
  }
}
