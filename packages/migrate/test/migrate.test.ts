import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigration, readChromaSqliteMemories, runMigrationPreflight } from '../src/index.js'

function createFakeChromaDb(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const db = new DatabaseSync(filePath)
  db.exec(`
    CREATE TABLE embeddings (id INTEGER PRIMARY KEY, embedding_id TEXT NOT NULL);
    CREATE TABLE embedding_metadata (
      id INTEGER NOT NULL,
      key TEXT NOT NULL,
      string_value TEXT,
      int_value INTEGER,
      float_value REAL,
      bool_value INTEGER
    );
  `)
  db.prepare('INSERT INTO embeddings (id, embedding_id) VALUES (?, ?)').run(1, 'mem-uuid-1')
  db.prepare('INSERT INTO embeddings (id, embedding_id) VALUES (?, ?)').run(2, 'mem-uuid-2')

  const insertMeta = db.prepare(
    'INSERT INTO embedding_metadata (id, key, string_value) VALUES (?, ?, ?)',
  )
  insertMeta.run(1, 'data', 'User prefers dark mode and concise answers')
  insertMeta.run(1, 'user_id', 'coworker')
  insertMeta.run(1, 'category', 'preference')
  insertMeta.run(1, 'tags', '["ui","style"]')

  insertMeta.run(2, 'data', 'Project desktop client is migrating to Electron')
  insertMeta.run(2, 'user_id', 'coworker')
  insertMeta.run(2, 'category', 'project')
  db.close()
}

describe('@coworker/migrate', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads legacy Python chroma.sqlite3 directly without Python and runs preflight + non-destructive apply', () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-migrate-test-'))
    dirs.push(dataDir)

    writeFileSync(path.join(dataDir, 'providers.json'), '{"openai":{}}', 'utf8')
    const chromaPath = path.join(dataDir, 'memory', 'chroma.sqlite3')
    createFakeChromaDb(chromaPath)
    const originalBytes = readFileSync(chromaPath)

    // 1. Direct chroma.sqlite3 read
    const rawRecords = readChromaSqliteMemories(chromaPath)
    expect(rawRecords).toHaveLength(2)
    expect(rawRecords[0]?.content).toContain('dark mode')

    // 2. Preflight reports the legacy Chroma memories as a notice that asks for no choice
    const report = runMigrationPreflight({ dataDir })
    expect(report.alreadyMigrated).toBe(false)
    expect(report.seamlessAssets).toContain('providers.json')
    expect(report.chromaRecordCount).toBe(2)
    expect(report.notices.map((notice) => notice.id)).toEqual(['legacy_chroma'])
    expect(report.notices[0]?.severity).toBe('info')

    // 3. Apply copies the inherited files and the Chroma database into a backup
    // and writes the marker; the source data stays untouched
    const result = applyMigration(report)
    expect(existsSync(path.join(result.backupDir, 'providers.json'))).toBe(true)
    expect(existsSync(path.join(result.backupDir, 'chroma.sqlite3'))).toBe(true)
    expect(existsSync(result.stateFilePath)).toBe(true)
    expect(readFileSync(chromaPath).equals(originalBytes)).toBe(true)

    // Re-running preflight marks alreadyMigrated = true
    expect(runMigrationPreflight({ dataDir }).alreadyMigrated).toBe(true)
  })
})
