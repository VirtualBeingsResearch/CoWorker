import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Atomically write a JSON value to disk by writing to a unique sibling temp
 * file and renaming over the target. Falls back to direct write on Windows if
 * another reader holds a brief lock preventing rename replacement.
 */
export function atomicWriteJsonSync(filePath: string, data: unknown): void {
  const resolved = path.resolve(filePath)
  mkdirSync(path.dirname(resolved), { recursive: true })
  const serialized = JSON.stringify(data, null, 2)
  const tmpPath = `${resolved}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, serialized, 'utf8')
    try {
      renameSync(tmpPath, resolved)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        writeFileSync(resolved, serialized, 'utf8')
      } else {
        throw err
      }
    }
  } finally {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // ignore cleanup failure if already renamed or removed
    }
  }
}

/**
 * Read and parse a JSON file synchronously, returning `null` if the file is
 * missing or cannot be parsed as valid JSON.
 */
export function readJsonFileSync<T = unknown>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    if (!raw.trim()) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}
