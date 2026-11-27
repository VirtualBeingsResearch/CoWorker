import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const BACKUP_PREFIX = 'emergency_backup_'

export interface BackupEntrySummary {
  filename: string
  timestamp: string | null
  message_count: number | null
}

/**
 * Resolve and validate an `emergency_backup_*.json` filename inside `backupDir`,
 * rejecting path traversal and non-backup names.
 */
export function resolveBackupFile(
  backupDir: string,
  name: string,
): { ok: true; filePath: string } | { ok: false; status: 400 | 404; detail: string } {
  if (
    !name ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    !name.startsWith(BACKUP_PREFIX) ||
    !name.endsWith('.json')
  ) {
    return { ok: false, status: 400, detail: 'Invalid backup filename' }
  }
  const baseResolved = path.resolve(backupDir)
  const filePath = path.resolve(baseResolved, name)
  if (path.dirname(filePath) !== baseResolved || !existsSync(filePath)) {
    return { ok: false, status: 404, detail: 'Backup file not found' }
  }
  return { ok: true, filePath }
}

/**
 * List available emergency backups sorted newest-first without letting a single
 * corrupted JSON file break the response.
 */
export function listBackupEntries(backupDir: string): BackupEntrySummary[] {
  if (!existsSync(backupDir)) return []
  const out: BackupEntrySummary[] = []
  const files = readdirSync(backupDir)
    .filter((f) => f.startsWith(BACKUP_PREFIX) && f.endsWith('.json'))
    .sort()
    .reverse()
  for (const filename of files) {
    const stem = filename.slice(BACKUP_PREFIX.length, -'.json'.length)
    let timestamp: string | null = null
    if (/^\d{8}_\d{6}$/.test(stem)) {
      const y = stem.slice(0, 4)
      const m = stem.slice(4, 6)
      const d = stem.slice(6, 8)
      const hh = stem.slice(9, 11)
      const mm = stem.slice(11, 13)
      const ss = stem.slice(13, 15)
      timestamp = `${y}-${m}-${d}T${hh}:${mm}:${ss}`
    } else {
      const parsedTs = stem.replace(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}).*$/,
        '$1T$2:$3:$4Z',
      )
      if (!Number.isNaN(Date.parse(parsedTs))) timestamp = parsedTs
    }
    let messageCount: number | null = null
    try {
      const parsed = JSON.parse(readFileSync(path.join(backupDir, filename), 'utf8')) as {
        primary?: unknown[]
      }
      if (Array.isArray(parsed.primary)) messageCount = parsed.primary.length
    } catch {
      // single malformed backup does not break listing
    }
    out.push({ filename, timestamp, message_count: messageCount })
  }
  return out
}
