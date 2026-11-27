import type { Embedder } from './interfaces.js'

/**
 * Fallback embedder for Desktop/Lite mode when no embedding API or local model
 * is configured. Memory stores automatically fall back to lexical / FTS5 search.
 */
export class NoopEmbedder implements Embedder {
  readonly name = 'noop'
  readonly dimension = null

  async embed(_text: string): Promise<number[] | null> {
    return null
  }

  async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
    return texts.map(() => null)
  }
}

export interface OpenAICompatEmbedderOptions {
  baseUrl: string
  apiKey?: string
  model: string
  dimension?: number | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * OpenAI-compatible embeddings client. Works with OpenAI, SiliconFlow,
 * Ollama (/v1), HuggingFace TEI (/v1), and vLLM.
 */
export class OpenAICompatEmbedder implements Embedder {
  readonly name = 'openai_compat'
  readonly dimension: number | null
  private readonly endpoint: string
  private readonly apiKey: string
  private readonly model: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(options: OpenAICompatEmbedderOptions) {
    const trimmed = options.baseUrl.replace(/\/+$/, '')
    this.endpoint = trimmed.endsWith('/embeddings') ? trimmed : `${trimmed}/embeddings`
    this.apiKey = options.apiKey?.trim() ?? ''
    this.model = options.model
    this.dimension = options.dimension ?? null
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async embed(text: string, signal?: AbortSignal): Promise<number[] | null> {
    const [first] = await this.embedBatch([text], signal)
    return first ?? null
  }

  async embedBatch(texts: string[], signal?: AbortSignal): Promise<Array<number[] | null>> {
    if (texts.length === 0) return []
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.apiKey) {
      headers['authorization'] = `Bearer ${this.apiKey}`
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: combinedSignal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText)
      throw new Error(`Embedding request failed (${response.status}): ${detail}`)
    }
    const payload = (await response.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>
    }
    const items = payload.data ?? []
    const sorted = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    return texts.map((_, idx) => sorted[idx]?.embedding ?? null)
  }
}
