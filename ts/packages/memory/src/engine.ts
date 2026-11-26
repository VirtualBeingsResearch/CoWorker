import { createHash, randomUUID } from 'node:crypto'
import { MemoryQuerySchema, type MemoryQuery, type MemoryRecord } from '@coworker/contracts'
import type {
  Embedder,
  MemoryFactExtractor,
  MemoryStore,
  MemoryWriteOptions,
  MemoryWriteResult,
} from './interfaces.js'

export interface MemoryEngineOptions {
  store: MemoryStore
  embedder: Embedder
  extractor?: MemoryFactExtractor | null
  defaultUserId?: string
}

function contentHash(text: string): string {
  return createHash('md5').update(text.trim(), 'utf8').digest('hex')
}

/**
 * First-party lightweight MemoryEngine replacing the opaque mem0ai black box.
 * - Fact extraction delegates to Coworker's own Brain (preserving exact usage, fallback, AbortSignal).
 * - Embedding & vector storage are cleanly pluggable for both Desktop (SQLite/FTS5) and Server (Chroma/TEI).
 */
export class MemoryEngine {
  private readonly store: MemoryStore
  private readonly embedder: Embedder
  private readonly extractor: MemoryFactExtractor | null
  private readonly defaultUserId: string

  constructor(options: MemoryEngineOptions) {
    this.store = options.store
    this.embedder = options.embedder
    this.extractor = options.extractor ?? null
    this.defaultUserId = options.defaultUserId ?? 'coworker'
  }

  get storeName(): string {
    return this.store.name
  }

  get embedderName(): string {
    return this.embedder.name
  }

  async init(): Promise<void> {
    await this.store.init()
  }

  async write(content: string, options: MemoryWriteOptions = {}): Promise<MemoryWriteResult> {
    const trimmed = content.trim()
    if (!trimmed) return { status: 'empty', ids: [] }

    const userId = options.userId ?? this.defaultUserId
    let usage: Record<string, number> | undefined
    let items: Array<{ content: string; category: string; tags: string[] }>

    if (options.infer && this.extractor) {
      const extracted = await this.extractor.extractFacts(trimmed, options.signal)
      usage = extracted.usage
      items = extracted.facts
        .map((f) => ({
          content: f.content.trim(),
          category: f.category ?? options.category ?? 'general',
          tags: f.tags ?? options.tags ?? [],
        }))
        .filter((f) => f.content.length > 0)
      if (items.length === 0) return { status: 'empty', ids: [], ...(usage ? { usage } : {}) }
    } else {
      items = [
        {
          content: trimmed,
          category: options.category ?? 'general',
          tags: options.tags ?? [],
        },
      ]
    }

    const ids: string[] = []
    let allDuplicate = true
    const now = new Date().toISOString()

    for (const item of items) {
      const hash = contentHash(item.content)
      const existing = await this.store.findByHash(userId, hash)
      if (existing) {
        ids.push(existing.id)
        continue
      }
      allDuplicate = false
      const vector = await this.embedder.embed(item.content, options.signal)
      const record: MemoryRecord = {
        id: randomUUID(),
        user_id: userId,
        content: item.content,
        category: item.category,
        tags: item.tags,
        hash,
        created_at: now,
        updated_at: now,
        metadata: options.metadata ?? {},
      }
      await this.store.upsert(record, vector)
      ids.push(record.id)
    }

    return {
      status: allDuplicate ? 'duplicate' : 'stored',
      ids,
      ...(usage ? { usage } : {}),
    }
  }

  async search(input: Partial<MemoryQuery> & { query: string }, signal?: AbortSignal): Promise<MemoryRecord[]> {
    const parsed = MemoryQuerySchema.parse({
      user_id: this.defaultUserId,
      ...input,
    })
    const queryVector = await this.embedder.embed(parsed.query, signal)
    return this.store.search({ ...parsed, queryVector })
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.store.get(id)
  }

  async update(
    id: string,
    content: string,
    options: { tags?: string[]; category?: string; signal?: AbortSignal } = {},
  ): Promise<MemoryRecord | null> {
    const existing = await this.store.get(id)
    if (!existing) return null
    const trimmed = content.trim()
    if (!trimmed) {
      throw new Error('Memory content cannot be empty')
    }
    const vector = await this.embedder.embed(trimmed, options.signal)
    const updated: MemoryRecord = {
      ...existing,
      content: trimmed,
      hash: contentHash(trimmed),
      tags: options.tags !== undefined ? [...new Set(options.tags.map((t) => t.trim()).filter(Boolean))] : existing.tags,
      category: options.category !== undefined ? options.category : existing.category,
      updated_at: new Date().toISOString(),
    }
    await this.store.upsert(updated, vector)
    return updated
  }

  async list(userId = this.defaultUserId, limit = 100): Promise<MemoryRecord[]> {
    return this.store.list(userId, limit)
  }

  async delete(id: string): Promise<boolean> {
    return this.store.delete(id)
  }

  async close(): Promise<void> {
    await this.store.close()
  }
}
