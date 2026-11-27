import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteMemoryStore } from '@coworker/memory'
import { applyMigration, readChromaSqliteMemories, runMigrationPreflight } from '../src/index.js'

describe('@coworker/migrate torture & edge cases', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('handles brand-new non-existent directory and empty sqlite without crashing', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-mig-empty-'))
    dirs.push(tmp)

    const report = runMigrationPreflight({ dataDir: path.join(tmp, 'does-not-exist'), env: {} })
    expect(report.alreadyMigrated).toBe(false)
    expect(report.chromaRecordCount).toBe(0)
    expect(report.seamlessAssets).toEqual([])

    // Empty SQLite file with no Chroma tables
    const emptyDbPath = path.join(tmp, 'empty.sqlite3')
    const db = new DatabaseSync(emptyDbPath)
    db.exec('CREATE TABLE unrelated (x INT);')
    db.close()
    expect(readChromaSqliteMemories(emptyDbPath)).toEqual([])
  })

  it('is idempotent on repeated applyMigration and handles chroma:document + bad tags + preserves source bytes', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-mig-idemp-'))
    dirs.push(tmp)

    const chromaPath = path.join(tmp, 'memory', 'chroma.sqlite3')
    mkdirSync(path.dirname(chromaPath), { recursive: true })
    const db = new DatabaseSync(chromaPath)
    db.exec(`
      CREATE TABLE embeddings (id INTEGER PRIMARY KEY, embedding_id TEXT NOT NULL);
      CREATE TABLE embedding_metadata (
        id INTEGER NOT NULL, key TEXT NOT NULL,
        string_value TEXT, int_value INTEGER, float_value REAL, bool_value INTEGER
      );
    `)
    db.prepare('INSERT INTO embeddings (id, embedding_id) VALUES (?, ?)').run(1, 'e1')
    db.prepare('INSERT INTO embeddings (id, embedding_id) VALUES (?, ?)').run(2, 'e2')
    const ins = db.prepare(
      'INSERT INTO embedding_metadata (id, key, string_value) VALUES (?, ?, ?)',
    )
    ins.run(1, 'chroma:document', 'Fallback document content')
    ins.run(1, 'tags', 'corrupt-json[')
    ins.run(2, 'data', '   ') // blank memory should be skipped
    db.close()

    const originalBytes = readFileSync(chromaPath)
    const report = runMigrationPreflight({ dataDir: tmp, env: {} })
    expect(report.chromaRecordCount).toBe(1)

    const first = await applyMigration(report, { memory_chroma_transition: 'sqlite_import' })
    expect(first.importedMemoryCount).toBe(1)

    // Second apply must not duplicate the record
    const second = await applyMigration(report, { memory_chroma_transition: 'sqlite_import' })
    expect(second.importedMemoryCount).toBe(0)

    // Original chroma.sqlite3 is completely untouched
    expect(readFileSync(chromaPath).equals(originalBytes)).toBe(true)

    const store = new SqliteMemoryStore(first.targetSqlitePath!)
    await store.init()
    expect(await store.list('coworker')).toHaveLength(1)
    await store.close()
  })
})
