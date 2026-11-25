import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteMemoryStore } from '@coworker/memory'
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

  it('reads legacy Python chroma.sqlite3 directly without Python and runs preflight + non-destructive apply', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-migrate-test-'))
    dirs.push(dataDir)

    writeFileSync(path.join(dataDir, 'providers.json'), '{"openai":{}}', 'utf8')
    const chromaPath = path.join(dataDir, 'memory', 'chroma.sqlite3')
    createFakeChromaDb(chromaPath)

    // 1. Direct chroma.sqlite3 read
    const rawRecords = readChromaSqliteMemories(chromaPath)
    expect(rawRecords).toHaveLength(2)
    expect(rawRecords[0]?.content).toContain('dark mode')

    // 2. Preflight surfaces DDGS removal + Chroma migration choices
    const report = runMigrationPreflight({ dataDir, env: {} })
    expect(report.alreadyMigrated).toBe(false)
    expect(report.seamlessAssets).toContain('providers.json')
    expect(report.chromaRecordCount).toBe(2)
    const decisionIds = report.decisionsRequired.map((d) => d.id)
    expect(decisionIds).toContain('web_search_ddgs_removed')
    expect(decisionIds).toContain('memory_chroma_transition')

    // When a search key IS configured, DDGS warning is not surfaced
    const reportWithSearch = runMigrationPreflight({
      dataDir,
      env: { WEB_SEARCH__TAVILY_API_KEY: 'tvly-test' },
    })
    expect(reportWithSearch.decisionsRequired.map((d) => d.id)).not.toContain(
      'web_search_ddgs_removed',
    )

    // 3. Apply creates backup, imports all memories into coworker.sqlite, writes marker
    const result = await applyMigration(report, {
      web_search_ddgs_removed: 'disable_search',
      memory_chroma_transition: 'sqlite_import',
    })
    expect(existsSync(result.backupDir)).toBe(true)
    expect(existsSync(path.join(result.backupDir, 'chroma.sqlite3'))).toBe(true)
    expect(result.importedMemoryCount).toBe(2)
    expect(result.targetSqlitePath).not.toBeNull()

    // Verify imported records are immediately searchable via FTS5/lexical in SqliteMemoryStore
    const store = new SqliteMemoryStore(result.targetSqlitePath!)
    await store.init()
    const hits = await store.search({
      query: 'Electron',
      user_id: 'coworker',
      top_k: 5,
      threshold: 0.1,
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.content).toContain('Electron')
    await store.close()

    // Re-running preflight marks alreadyMigrated = true
    expect(runMigrationPreflight({ dataDir, env: {} }).alreadyMigrated).toBe(true)
  })
})
