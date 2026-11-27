import type { MemoryQuery, MemoryRecord } from '@coworker/contracts'

export interface Embedder {
  readonly name: string
  readonly dimension: number | null
  embed(text: string, signal?: AbortSignal): Promise<number[] | null>
  embedBatch(texts: string[], signal?: AbortSignal): Promise<Array<number[] | null>>
  /** Releases any background runtime the embedder owns. */
  close?(): Promise<void>
}

/** Stores accept a raw query; defaults for `top_k` and `threshold` are applied by each store. */
export interface MemorySearchOptions extends Partial<MemoryQuery> {
  query: string
  queryVector?: number[] | null
}

export interface MemoryStore {
  readonly name: string
  /** False when the store ranks lexically and never consumes vectors. */
  readonly usesVectors: boolean
  init(): Promise<void>
  upsert(record: MemoryRecord, vector?: number[] | null): Promise<void>
  findByHash(userId: string, hash: string): Promise<MemoryRecord | null>
  search(options: MemorySearchOptions): Promise<MemoryRecord[]>
  get(id: string): Promise<MemoryRecord | null>
  list(userId: string, limit?: number): Promise<MemoryRecord[]>
  delete(id: string): Promise<boolean>
  close(): Promise<void>
}

export interface ExtractedFact {
  content: string
  category?: string
  tags?: string[]
}

export interface ReconciledMemoryOp {
  action: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE'
  id?: string
  content?: string
  category?: string
  tags?: string[]
}

export interface MemoryFactExtractor {
  extractFacts(
    input: string,
    signal?: AbortSignal,
  ): Promise<{ facts: ExtractedFact[]; usage?: Record<string, number> }>
  reconcileFacts?(
    facts: ExtractedFact[],
    existing: MemoryRecord[],
    signal?: AbortSignal,
  ): Promise<{ ops: ReconciledMemoryOp[]; usage?: Record<string, number> }>
}

export interface MemoryWriteOptions {
  userId?: string
  category?: string
  tags?: string[]
  metadata?: Record<string, unknown>
  infer?: boolean
  signal?: AbortSignal
}

export interface MemoryWriteResult {
  status: 'stored' | 'duplicate' | 'empty'
  ids: string[]
  updatedIds?: string[]
  deletedIds?: string[]
  usage?: Record<string, number>
}
