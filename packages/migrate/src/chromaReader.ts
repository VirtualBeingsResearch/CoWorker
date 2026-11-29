import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryRecord } from '@coworker/contracts'

interface EmbeddingRow {
  id: number
  embedding_id: string
}

interface MetadataRow {
  id: number
  key: string
  string_value: string | null
  int_value: number | null
  float_value: number | null
  bool_value: number | null
}

/**
 * Directly reads Python Chroma's on-disk `chroma.sqlite3` using Node's built-in
 * `node:sqlite` (read-only, zero Python process required).
 */
export function readChromaSqliteMemories(chromaSqlitePath: string): MemoryRecord[] {
  if (!existsSync(chromaSqlitePath)) return []
  try {
    return readChromaSqliteMemoriesUnchecked(chromaSqlitePath)
  } catch {
    // A truncated, locked, or foreign file simply holds nothing to import.
    return []
  }
}

function readChromaSqliteMemoriesUnchecked(chromaSqlitePath: string): MemoryRecord[] {
  const db = new DatabaseSync(chromaSqlitePath, { open: true, readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string
    }>
    const tableSet = new Set(tables.map((t) => t.name))
    if (!tableSet.has('embeddings') || !tableSet.has('embedding_metadata')) {
      return []
    }

    const embRows = db
      .prepare('SELECT id, embedding_id FROM embeddings ORDER BY id ASC')
      .all() as unknown as EmbeddingRow[]

    const metaRows = db
      .prepare(
        'SELECT id, key, string_value, int_value, float_value, bool_value FROM embedding_metadata',
      )
      .all() as unknown as MetadataRow[]

    const metaByRowId = new Map<number, Record<string, unknown>>()
    for (const row of metaRows) {
      let bucket = metaByRowId.get(row.id)
      if (!bucket) {
        bucket = {}
        metaByRowId.set(row.id, bucket)
      }
      if (row.string_value !== null) bucket[row.key] = row.string_value
      else if (row.int_value !== null) bucket[row.key] = row.int_value
      else if (row.float_value !== null) bucket[row.key] = row.float_value
      else if (row.bool_value !== null) bucket[row.key] = Boolean(row.bool_value)
    }

    const now = new Date().toISOString()
    const records: MemoryRecord[] = []

    for (const emb of embRows) {
      const meta = metaByRowId.get(emb.id) ?? {}
      const rawContent =
        typeof meta['data'] === 'string'
          ? meta['data']
          : typeof meta['chroma:document'] === 'string'
            ? meta['chroma:document']
            : ''
      const content = rawContent.trim()
      if (!content) continue

      let tags: string[] = []
      if (typeof meta['tags'] === 'string') {
        try {
          const parsed = JSON.parse(meta['tags']) as unknown
          if (Array.isArray(parsed)) tags = parsed.map(String)
        } catch {
          tags = []
        }
      }

      const hash =
        typeof meta['hash'] === 'string' && meta['hash'].trim()
          ? meta['hash'].trim()
          : createHash('md5').update(content, 'utf8').digest('hex')

      records.push({
        id: emb.embedding_id,
        user_id: typeof meta['user_id'] === 'string' ? meta['user_id'] : 'coworker',
        content,
        category: typeof meta['category'] === 'string' ? meta['category'] : 'general',
        tags,
        hash,
        created_at: typeof meta['created_at'] === 'string' ? meta['created_at'] : now,
        updated_at: typeof meta['updated_at'] === 'string' ? meta['updated_at'] : now,
        metadata: meta,
      })
    }

    return records
  } finally {
    db.close()
  }
}
