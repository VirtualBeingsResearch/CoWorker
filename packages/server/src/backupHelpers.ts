import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import type { WireMessage } from '@coworker/contracts'
import type { AgentRuntime, RuntimeConfig } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { buildEffectiveConfig } from './adminConfigSnapshot.js'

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
export async function listBackupEntries(backupDir: string): Promise<BackupEntrySummary[]> {
  let names: string[]
  try {
    names = await fs.readdir(backupDir)
  } catch {
    return []
  }
  const out: BackupEntrySummary[] = []
  const files = names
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
      const parsed = JSON.parse(await fs.readFile(path.join(backupDir, filename), 'utf8')) as {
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

/**
 * Directories that may hold emergency backups, in lookup order:
 *
 * 1. next to the short-term snapshot (the memory database directory), which is
 *    where Python writes them and where the TypeScript runtime now writes them;
 * 2. `<dataDir>/backups`, where earlier TypeScript versions wrote them.
 *
 * Both are read so backups written by either runtime stay listed, restorable,
 * and deletable.
 */
export function resolveBackupSearchDirs(options: {
  dataDir: string
  memoryDbDir: string
}): string[] {
  return [...new Set([path.resolve(options.memoryDbDir), path.resolve(options.dataDir, 'backups')])]
}

/** Directory of the short-term snapshot, i.e. the effective `memory.db_path`. */
export function memoryDbDirOf(options: {
  config: RuntimeConfig
  inheritedConfig?: RuntimeConfig
  adminToken?: string
  workspaceRoot?: string
}): string {
  const { effective } = buildEffectiveConfig(
    options.inheritedConfig ?? options.config,
    options.adminToken ?? '',
  )
  const memory = effective['memory'] as Record<string, unknown> | null | undefined
  const dbPath = memory?.['db_path']
  const raw =
    typeof dbPath === 'string' && dbPath.trim()
      ? dbPath.trim()
      : options.config.memory.chromaDataPath
  if (path.isAbsolute(raw)) return raw
  const workspaceRoot =
    options.workspaceRoot ?? process.env['COWORKER_WORKSPACE_PATH']?.trim() ?? process.cwd()
  return path.join(workspaceRoot, raw)
}

/** Backups from every search directory, newest first, each filename listed once. */
export async function listAllBackupEntries(dirs: readonly string[]): Promise<BackupEntrySummary[]> {
  const seen = new Set<string>()
  const out: BackupEntrySummary[] = []
  for (const dir of dirs) {
    for (const entry of await listBackupEntries(dir)) {
      if (seen.has(entry.filename)) continue
      seen.add(entry.filename)
      out.push(entry)
    }
  }
  // `listBackupEntries` already orders each directory newest first; a stable sort
  // by timestamp interleaves the directories without breaking that order.
  return out
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        (b.entry.timestamp ?? '').localeCompare(a.entry.timestamp ?? '') || a.index - b.index,
    )
    .map((item) => item.entry)
}

/** Find one emergency backup by filename across the search directories. */
export function locateBackupFile(
  dirs: readonly string[],
  name: string,
): ReturnType<typeof resolveBackupFile> {
  const validName =
    Boolean(name) &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    name.startsWith(BACKUP_PREFIX) &&
    name.endsWith('.json')
  if (!validName) {
    return { ok: false, status: 400, detail: 'Invalid backup filename' }
  }
  for (const dir of dirs) {
    const resolved = resolveBackupFile(dir, name)
    if (resolved.ok) return resolved
  }
  return { ok: false, status: 404, detail: 'Backup file not found' }
}

export type BackupRestoreOutcome =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 404 | 500; detail: string }

/**
 * Restore short-term memory from one emergency backup, shared by the public
 * `POST /backups/restore` and the admin route (Python `api/routes.py`
 * `restore_backup`, which the admin router reuses).
 *
 * `mode="full"` replaces the primary context and drops dangling tool calls;
 * `mode="summarize"` feeds a summary of the backup to the agent instead.
 */
export async function restoreEmergencyBackup(options: {
  runtime: AgentRuntime
  /** One directory or the search directories of `resolveBackupSearchDirs`. */
  backupDir: string | readonly string[]
  filename: string
  mode: 'full' | 'summarize'
}): Promise<BackupRestoreOutcome> {
  const { runtime, filename, mode } = options
  const searchDirs = typeof options.backupDir === 'string' ? [options.backupDir] : options.backupDir
  const resolved = locateBackupFile(searchDirs, filename)
  if (!resolved.ok) {
    return {
      ok: false,
      status: resolved.status,
      detail:
        resolved.status === 400 ? tr('api.backup.invalid_filename') : tr('api.backup.missing'),
    }
  }
  let primary: WireMessage[]
  try {
    const parsed = JSON.parse(await fs.readFile(resolved.filePath, 'utf8')) as {
      primary?: unknown
    }
    primary = Array.isArray(parsed.primary) ? (parsed.primary as WireMessage[]) : []
  } catch (err) {
    return {
      ok: false,
      status: 400,
      detail: tr('api.backup.read_failed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    }
  }
  if (primary.length === 0) {
    return { ok: false, status: 400, detail: tr('api.backup.empty') }
  }
  const notify = (content: string) =>
    runtime.enqueue({ sender_id: 'system', content, conversation_id: null, source: 'system' })

  if (mode === 'summarize') {
    let summaryText: string
    try {
      summaryText = await runtime.brain.summarize(primary, {
        contextHint: tr('notification.backup_restore_hint', { name: filename }),
      })
    } catch (err) {
      return {
        ok: false,
        status: 500,
        detail: tr('api.backup.summary_failed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      }
    }
    let summary = summaryText
    try {
      const parsedSummary = JSON.parse(summaryText) as Record<string, unknown>
      if (typeof parsedSummary['summary'] === 'string') summary = parsedSummary['summary']
    } catch {
      // plain string summary
    }
    notify(
      tr('notification.backup_summary', {
        name: filename,
        count: primary.length,
        summary,
      }),
    )
    return { ok: true, body: { status: 'restored', mode, message_count: primary.length, summary } }
  }

  runtime.shortTerm.setMessages(primary)
  const removedDangling = runtime.shortTerm.cleanupIncompleteToolCalls()
  const messageCount = runtime.shortTerm.all().length
  notify(tr('notification.backup_full', { name: filename, count: messageCount }))
  return {
    ok: true,
    body: {
      status: 'restored',
      mode,
      message_count: messageCount,
      removed_dangling: removedDangling,
    },
  }
}
