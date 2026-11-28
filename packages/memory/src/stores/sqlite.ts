import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryRecord } from '@coworker/contracts'
import type { MemorySearchOptions, MemoryStore } from '../interfaces.js'
import { rankLexically } from '../lexical.js'
import { canonicalUserId, userIdsEquivalentTo } from '../users.js'

interface MemoryRow {
  id: string
  user_id: string
  content: string
  category: string
  tags_json: string
  hash: string
  created_at: string
  updated_at: string
  metadata_json: string
  vector: Uint8Array | null
}

function encodeVector(vec: number[] | null | undefined): Uint8Array | null {
  if (!vec || vec.length === 0) return null
  const f32 = new Float32Array(vec)
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
}

function decodeVector(blob: Uint8Array | null): Float32Array | null {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

function cosineSimilarity(a: number[], b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0
    const vb = b[i] ?? 0
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (denom === 0) return 0
  return Math.max(0, Math.min(1, (dot / denom + 1) / 2))
}

function rowToRecord(row: MemoryRow, score?: number): MemoryRecord {
  return {
    id: row.id,
    user_id: row.user_id,
    content: row.content,
    category: row.category,
    tags: JSON.parse(row.tags_json) as string[],
    hash: row.hash,
    created_at: row.created_at,
    updated_at: row.updated_at,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    ...(score !== undefined ? { score } : {}),
  }
}

/**
 * Single-file embedded SQLite (node:sqlite) memory store with FTS5 full-text
 * indexing + dense Float32 vector hybrid scoring. Not selectable at runtime:
 * the `file` backend uses the file store and the `mem0` backend uses Chroma.
 * Tests rely on it as an in-process store that also accepts vectors.
 */
export class SqliteMemoryStore implements MemoryStore {
  readonly name = 'sqlite'
  readonly usesVectors = true
  private db: DatabaseSync | null = null

  constructor(private readonly dbPath: string) {}

  async init(): Promise<void> {
    if (this.db) return
    if (this.dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        tags_json TEXT NOT NULL DEFAULT '[]',
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        vector BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_memories_user_hash ON memories(user_id, hash);
      CREATE INDEX IF NOT EXISTS idx_memories_user_cat ON memories(user_id, category);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        content,
        tags
      );
    `)
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error('SqliteMemoryStore not initialized; call init() first')
    return this.db
  }

  async upsert(record: MemoryRecord, vector?: number[] | null): Promise<void> {
    const db = this.requireDb()
    const encoded = encodeVector(vector)
    db.prepare(
      `
      INSERT INTO memories (id, user_id, content, category, tags_json, hash, created_at, updated_at, metadata_json, vector)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        category = excluded.category,
        tags_json = excluded.tags_json,
        hash = excluded.hash,
        updated_at = excluded.updated_at,
        metadata_json = excluded.metadata_json,
        vector = excluded.vector
    `,
    ).run(
      record.id,
      record.user_id,
      record.content,
      record.category,
      JSON.stringify(record.tags),
      record.hash,
      record.created_at,
      record.updated_at,
      JSON.stringify(record.metadata),
      encoded,
    )
    db.prepare('DELETE FROM memories_fts WHERE id = ?').run(record.id)
    db.prepare('INSERT INTO memories_fts (id, content, tags) VALUES (?, ?, ?)').run(
      record.id,
      record.content,
      record.tags.join(' '),
    )
  }

  async findByHash(userId: string, hash: string): Promise<MemoryRecord | null> {
    const db = this.requireDb()
    const user = this.userPredicate(userId)
    const row = db
      .prepare(`SELECT * FROM memories WHERE ${user.sql} AND hash = ? LIMIT 1`)
      .get(...user.params, hash) as MemoryRow | undefined
    return row ? rowToRecord(row) : null
  }

  /** `user_id IN (…)` covering every historical spelling of the requested owner. */
  private userPredicate(userId: string): { sql: string; params: string[] } {
    const ids = userIdsEquivalentTo(userId)
    return { sql: `user_id IN (${ids.map(() => '?').join(', ')})`, params: ids }
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    const db = this.requireDb()
    const user = this.userPredicate(canonicalUserId(options.user_id))
    const rows = (options.category
      ? db
          .prepare(`SELECT * FROM memories WHERE ${user.sql} AND category = ?`)
          .all(...user.params, options.category)
      : db
          .prepare(`SELECT * FROM memories WHERE ${user.sql}`)
          .all(...user.params)) as unknown as MemoryRow[]

    const queryVec = options.queryVector ?? null
    const filterTags = options.tags && options.tags.length > 0 ? options.tags : null
    const candidates: Array<{ record: MemoryRecord; vector: Uint8Array | null }> = []
    for (const row of rows) {
      const record = rowToRecord(row)
      if (filterTags) {
        const tagSet = new Set(record.tags)
        if (!filterTags.some((t) => tagSet.has(t))) continue
      }
      candidates.push({ record, vector: row.vector })
    }

    // Lexical relevance uses the tokenizer every store shares: Latin word
    // stems plus CJK unigrams and bigrams, weighted by how rare each term is
    // among the candidates. Scoring used to split on whitespace and
    // punctuation only, which made a Chinese sentence a single token that a
    // shorter or rephrased Chinese query could never match.
    const lexical = rankLexically(
      options.query,
      candidates.map(({ record }) => ({ content: record.content, tags: record.tags })),
    )
    const threshold = options.threshold ?? 0.1
    const scored: Array<{ record: MemoryRecord; score: number }> = []

    for (const [index, candidate] of candidates.entries()) {
      const lex = lexical[index] ?? 0
      const storedVec = queryVec ? decodeVector(candidate.vector) : null
      let score: number
      if (queryVec && storedVec && storedVec.length === queryVec.length) {
        const vecScore = cosineSimilarity(queryVec, storedVec)
        score = 0.8 * vecScore + 0.2 * lex
      } else {
        score = lex
      }
      if (score >= threshold) {
        scored.push({
          record: { ...candidate.record, score: Number(score.toFixed(4)) },
          score,
        })
      }
    }

    // Newest first among equals, as the file and Chroma stores rank ties.
    scored.sort(
      (a, b) => b.score - a.score || b.record.updated_at.localeCompare(a.record.updated_at),
    )
    return scored.slice(0, options.top_k).map((item) => item.record)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const db = this.requireDb()
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
    return row ? rowToRecord(row) : null
  }

  async list(userId: string, limit = 100): Promise<MemoryRecord[]> {
    const db = this.requireDb()
    const user = this.userPredicate(userId)
    const rows = db
      .prepare(`SELECT * FROM memories WHERE ${user.sql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...user.params, limit) as unknown as MemoryRow[]
    return rows.map((row) => rowToRecord(row))
  }

  async delete(id: string): Promise<boolean> {
    const db = this.requireDb()
    const info = db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }
}
