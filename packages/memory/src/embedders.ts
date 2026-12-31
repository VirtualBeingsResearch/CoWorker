import { spawn, type ChildProcess } from 'node:child_process'

import type { Embedder, EmbedderDescriptor } from './interfaces.js'
import { resolvePython } from './python.js'
import { normalizeVector } from './vectors.js'

/**
 * Fallback embedder for Desktop/Lite mode when no embedding API or local model
 * is configured. Memory stores automatically fall back to lexical / FTS5 search.
 */
export class NoopEmbedder implements Embedder {
  readonly name = 'noop'
  readonly model = null
  readonly dimension = null

  async embed(_text: string): Promise<number[] | null> {
    return null
  }

  async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
    return texts.map(() => null)
  }
}

/**
 * The identity a store stamps into a collection's metadata. A model switch that
 * keeps the vector size still changes the fingerprint, so it is detected too.
 */
export function describeEmbedder(embedder: Embedder): EmbedderDescriptor {
  const kind = embedder.name
  const model = embedder.model?.trim() || null
  const dimension = embedder.dimension
  const fingerprint = kind === 'noop' ? 'noop' : model ? `${kind}:${model}` : kind
  return { kind, model, dimension, fingerprint }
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
  readonly model: string
  private readonly endpoint: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  /** Discovered from the first usable answer when the options do not name it. */
  private _dimension: number | null

  constructor(options: OpenAICompatEmbedderOptions) {
    const trimmed = options.baseUrl.replace(/\/+$/, '')
    this.endpoint = trimmed.endsWith('/embeddings') ? trimmed : `${trimmed}/embeddings`
    this.apiKey = options.apiKey?.trim() ?? ''
    this.model = options.model
    this._dimension = options.dimension ?? null
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  get dimension(): number | null {
    return this._dimension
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
    const vectors = texts.map((_, idx) => {
      const embedding = sorted[idx]?.embedding
      return Array.isArray(embedding) && embedding.length > 0 ? normalizeVector(embedding) : null
    })
    // The endpoint is the authority on its vector size; discovering it here is
    // what lets a status check run before any record was written.
    const first = vectors.find((vector): vector is number[] => vector !== null)
    if (first) this._dimension = first.length
    return vectors
  }
}

export type LocalEmbedderStatus =
  | { state: 'starting'; command: string }
  | { state: 'ready'; dimension: number }
  | { state: 'unavailable'; reason: string }

export interface LocalSentenceTransformerOptions {
  /** Hugging Face model id. Keep it identical to the one existing vectors were built with. */
  model?: string
  /** Python interpreter override; otherwise `COWORKER_EMBED_PYTHON`, then the shared lookup. */
  python?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  onStatus?: (status: LocalEmbedderStatus) => void
  /** Overrides how the script and model reach the interpreter; test harnesses only. */
  interpreterArgs?: (script: string, model: string) => string[]
}

/**
 * Runs `sentence_transformers.SentenceTransformer` in a long-lived child
 * process and exchanges one JSON object per line. It is the same model Python
 * used for mem0, so its vectors stay comparable with existing memories.
 */
const SIDECAR_SCRIPT = `import json, sys
model_id = sys.argv[1]
try:
    from sentence_transformers import SentenceTransformer
except Exception as exc:
    print(json.dumps({"ready": False, "error": "import failed: " + str(exc)}), flush=True)
    sys.exit(3)
try:
    model = SentenceTransformer(model_id)
    dimension = int(model.get_sentence_embedding_dimension())
except Exception as exc:
    print(json.dumps({"ready": False, "error": "model load failed: " + str(exc)}), flush=True)
    sys.exit(4)
print(json.dumps({"ready": True, "dimension": dimension}), flush=True)
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
    except Exception as exc:
        print(json.dumps({"id": None, "error": "bad request: " + str(exc)}), flush=True)
        continue
    try:
        vectors = model.encode(request["texts"], normalize_embeddings=True).tolist()
        print(json.dumps({"id": request["id"], "vectors": vectors}), flush=True)
    except Exception as exc:
        print(json.dumps({"id": request["id"], "error": str(exc)}), flush=True)
`

const DEFAULT_MODEL = 'sentence-transformers/paraphrase-multilingual-mpnet-base-v2'
/** The model Python's mem0 stack used; its vectors are the historical baseline. */
export const DEFAULT_LOCAL_EMBED_MODEL = DEFAULT_MODEL
const MAX_TEXTS_PER_REQUEST = 32
const MAX_START_ATTEMPTS = 3
const RETRY_DELAY_MS = 60_000
const STDERR_LIMIT = 8_192

interface PendingRequest {
  resolve: (vectors: Array<number[] | null>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Local embedder backed by the optional Python sentence-transformers runtime
 * that ships with the container memory stack. When that runtime is missing or
 * fails to start, every embedding resolves to `null` and stores rank lexically.
 */
export class LocalSentenceTransformerEmbedder implements Embedder {
  readonly name = 'local'
  readonly model: string
  private readonly requestTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly onStatus: ((status: LocalEmbedderStatus) => void) | undefined

  private child: ChildProcess | null = null
  private ready = false
  private stdoutBuffer = ''
  private stderrTail = ''
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private starting: Promise<boolean> | null = null
  private startAttempts = 0
  private failedUntil = 0
  private unavailableReason = ''
  private _dimension: number | null = null
  private closed = false
  private stopping = false

  constructor(private readonly options: LocalSentenceTransformerOptions = {}) {
    this.model = options.model?.trim() || DEFAULT_LOCAL_EMBED_MODEL
    this.startupTimeoutMs = options.startupTimeoutMs ?? 180_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000
    this.onStatus = options.onStatus
  }

  get dimension(): number | null {
    return this._dimension
  }

  async embed(text: string, signal?: AbortSignal): Promise<number[] | null> {
    const [first] = await this.embedBatch([text], signal)
    return first ?? null
  }

  async embedBatch(texts: string[], signal?: AbortSignal): Promise<Array<number[] | null>> {
    if (texts.length === 0) return []
    const started = await this.ensureStarted()
    if (!started) return texts.map(() => null)
    const child = this.child
    if (!child?.stdin?.writable) return texts.map(() => null)

    const out: Array<number[] | null> = new Array(texts.length).fill(null)
    for (let offset = 0; offset < texts.length; offset += MAX_TEXTS_PER_REQUEST) {
      if (signal?.aborted) break
      const slice = texts.slice(offset, offset + MAX_TEXTS_PER_REQUEST)
      const vectors = await this.request(child, slice)
      vectors.forEach((vector, idx) => {
        out[offset + idx] =
          Array.isArray(vector) && vector.length > 0 ? normalizeVector(vector) : null
      })
    }
    return out
  }

  /** Stops the sidecar; a later call may start it again unless `close()` was called. */
  async close(): Promise<void> {
    this.closed = true
    await this.stop('closed')
  }

  private report(status: LocalEmbedderStatus): void {
    try {
      this.onStatus?.(status)
    } catch {
      // Status hooks are diagnostic only.
    }
  }

  /** `COWORKER_EMBED_PYTHON` overrides the interpreter for embeddings only. */
  private resolveInterpreter(): string {
    return resolvePython({
      explicit: this.options.python ?? (this.options.env ?? process.env)['COWORKER_EMBED_PYTHON'],
      env: this.options.env,
      cwd: this.options.cwd,
    })
  }

  private ensureStarted(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.ready && this.child) return Promise.resolve(true)
    if (Date.now() < this.failedUntil) return Promise.resolve(false)
    if (this.startAttempts >= MAX_START_ATTEMPTS) return Promise.resolve(false)
    if (this.starting) return this.starting
    this.starting = this.start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async start(): Promise<boolean> {
    this.startAttempts += 1
    const command = this.resolveInterpreter()
    const env = {
      ...(this.options.env ?? process.env),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    }
    this.report({ state: 'starting', command })

    return await new Promise<boolean>((resolve) => {
      let child: ChildProcess
      try {
        const args = this.options.interpreterArgs?.(SIDECAR_SCRIPT, this.model) ?? [
          '-c',
          SIDECAR_SCRIPT,
          this.model,
        ]
        child = spawn(command, args, {
          cwd: this.options.cwd ?? process.cwd(),
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (err) {
        this.markUnavailable(err instanceof Error ? err.message : String(err))
        resolve(false)
        return
      }
      this.child = child
      this.stdoutBuffer = ''
      this.stderrTail = ''
      let failureReported = false
      // The promise settles on the first verdict; later calls only record failures.
      const settle = (ok: boolean): void => {
        clearTimeout(timer)
        if (!ok) failureReported = true
        resolve(ok)
      }

      const timer = setTimeout(() => {
        void this.stop('startup timed out').then(() => {
          this.markUnavailable(`embedding runtime did not become ready in time: ${command}`)
          settle(false)
        })
      }, this.startupTimeoutMs)
      timer.unref?.()

      // Decoding each chunk on its own would turn a character split between two
      // chunks into replacement characters.
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        this.stdoutBuffer += chunk
        let newline = this.stdoutBuffer.indexOf(String.fromCharCode(10))
        while (newline >= 0) {
          const line = this.stdoutBuffer.slice(0, newline).trim()
          this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
          this.consumeLine(line, settle)
          newline = this.stdoutBuffer.indexOf(String.fromCharCode(10))
        }
      })
      child.stderr?.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_LIMIT)
      })
      child.stdin?.on('error', (err) => {
        this.failPending(err instanceof Error ? err : new Error(String(err)))
      })
      child.on('error', (err) => {
        if (!failureReported) this.markUnavailable(err.message)
        settle(false)
      })
      child.on('exit', (code) => {
        const wasReady = this.ready
        this.ready = false
        if (this.child === child) this.child = null
        this.failPending(new Error(`Embedding runtime exited (code=${code ?? 'signal'})`))
        if (!wasReady) {
          // An intentional stop is not a startup failure.
          if (!failureReported && !this.stopping) {
            const detail = this.stderrTail.trim().split(String.fromCharCode(10)).at(-1) ?? ''
            this.markUnavailable(
              `embedding runtime could not start (code=${code ?? 'signal'})${
                detail ? `: ${detail}` : ''
              }`,
            )
          }
          settle(false)
        } else {
          // Allow one restart after an unexpected exit.
          this.failedUntil = 0
        }
      })
    })
  }

  private consumeLine(line: string, settle: (ok: boolean) => void): void {
    if (!line) return
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (payload['ready'] !== undefined) {
      if (payload['ready'] === true && typeof payload['dimension'] === 'number') {
        this._dimension = payload['dimension']
        this.ready = true
        this.startAttempts = 0
        this.report({ state: 'ready', dimension: this._dimension })
        settle(true)
      } else {
        this.markUnavailable(String(payload['error'] ?? 'embedding runtime is not available'))
        void this.stop('not ready')
        settle(false)
      }
      return
    }
    const id = typeof payload['id'] === 'number' ? payload['id'] : -1
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (payload['error']) {
      pending.reject(new Error(String(payload['error'])))
      return
    }
    const vectors = Array.isArray(payload['vectors']) ? (payload['vectors'] as Array<number[]>) : []
    pending.resolve(vectors)
  }

  private request(child: ChildProcess, texts: string[]): Promise<Array<number[] | null>> {
    return new Promise<Array<number[] | null>>((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Embedding request timed out'))
      }, this.requestTimeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin!.write(`${JSON.stringify({ id, texts })}${String.fromCharCode(10)}`)
      } catch (err) {
        const pending = this.pending.get(id)
        if (pending) {
          this.pending.delete(id)
          clearTimeout(pending.timer)
        }
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private failPending(err: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(err)
    }
  }

  private markUnavailable(reason: string): void {
    this.unavailableReason = reason
    this.failedUntil = Date.now() + RETRY_DELAY_MS
    this.report({ state: 'unavailable', reason })
  }

  private async stop(reason: string): Promise<void> {
    const child = this.child
    this.child = null
    this.ready = false
    this.failPending(new Error(`Embedding runtime stopped (${reason})`))
    if (!child || child.exitCode !== null) return
    this.stopping = true
    return await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, 2_000)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill()
    }).finally(() => {
      this.stopping = false
    })
  }

  /** Last reason the runtime was reported unavailable; empty while healthy or idle. */
  get lastUnavailableReason(): string {
    return this.unavailableReason
  }
}
