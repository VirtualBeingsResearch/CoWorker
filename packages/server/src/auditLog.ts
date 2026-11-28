import { getLogger } from '@coworker/core'
import { appendFileSync, existsSync, mkdirSync, promises as fs } from 'node:fs'
import path from 'node:path'

const log = getLogger('server.auditLog')

export interface AdminAuditEntry {
  ts: string
  action: string
  target: string
  result: string
  source: string
  detail: string
}

/**
 * Append-only metadata audit log (`<logsDir>/admin_audit.jsonl`) aligned with
 * Python's `src/coworker/api/admin/router.py` (`_audit` / `audit_log`).
 * Never logs tokens, secrets, or full request bodies.
 */
export class AdminAuditStore {
  readonly filePath: string | null

  constructor(filePath?: string | null) {
    this.filePath = filePath ? path.resolve(filePath) : null
  }

  record(entry: {
    action: string
    target: string
    result?: string
    source?: string
    detail?: string
  }): AdminAuditEntry {
    const normalized: AdminAuditEntry = {
      ts: new Date().toISOString(),
      action: String(entry.action || 'unknown').slice(0, 120),
      target: String(entry.target || '').slice(0, 200),
      result: String(entry.result || 'ok').slice(0, 40),
      source: String(entry.source || 'unknown').slice(0, 120),
      detail: String(entry.detail || '').slice(0, 500),
    }
    if (this.filePath) {
      try {
        mkdirSync(path.dirname(this.filePath), { recursive: true })
        appendFileSync(this.filePath, `${JSON.stringify(normalized)}\n`, 'utf8')
      } catch (err) {
        log.warn('[admin-audit] write failed:', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return normalized
  }

  async recent(limit = 100): Promise<AdminAuditEntry[]> {
    const bounded = Math.max(0, Math.min(500, Math.trunc(limit)))
    if (bounded === 0 || !this.filePath || !existsSync(this.filePath)) {
      return []
    }
    try {
      const lines = (await fs.readFile(this.filePath, 'utf8'))
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
      const tail = lines.slice(-bounded)
      const entries: AdminAuditEntry[] = []
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(tail[i]!) as Partial<AdminAuditEntry>
          if (parsed && typeof parsed === 'object') {
            entries.push({
              ts: String(parsed.ts ?? ''),
              action: String(parsed.action ?? 'unknown'),
              target: String(parsed.target ?? ''),
              result: String(parsed.result ?? 'ok'),
              source: String(parsed.source ?? 'unknown'),
              detail: String(parsed.detail ?? ''),
            })
          }
        } catch {
          // Ignore malformed audit line
        }
      }
      return entries
    } catch {
      return []
    }
  }
}
