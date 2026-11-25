import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WireMessage } from '@coworker/contracts'

/**
 * Short-term conversation memory backed by embedded SQLite (node:sqlite)
 * when a dbPath is supplied, or pure in-memory when omitted.
 */
export class ShortTermMemory {
  private readonly messages: WireMessage[] = []
  private earliestTs: string | null = null
  private db: DatabaseSync | null = null

  constructor(dbPath?: string) {
    if (dbPath) {
      if (dbPath !== ':memory:') {
        mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
      }
      this.db = new DatabaseSync(dbPath)
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS short_term_messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `)
      const rows = this.db
        .prepare('SELECT timestamp, payload_json FROM short_term_messages ORDER BY seq ASC')
        .all() as Array<{ timestamp: string; payload_json: string }>
      for (const row of rows) {
        if (!this.earliestTs) this.earliestTs = row.timestamp
        this.messages.push(JSON.parse(row.payload_json) as WireMessage)
      }
    }
  }

  append(message: WireMessage): void {
    const ts = message.timestamp ?? new Date().toISOString()
    const record: WireMessage = { ...message, timestamp: ts }
    if (!this.earliestTs) this.earliestTs = ts
    this.messages.push(record)
    if (this.db) {
      this.db
        .prepare('INSERT INTO short_term_messages (timestamp, payload_json) VALUES (?, ?)')
        .run(ts, JSON.stringify(record))
    }
  }

  all(): readonly WireMessage[] {
    return this.messages
  }

  get earliestTimestamp(): string | null {
    return this.earliestTs
  }

  close(): void {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }
}
