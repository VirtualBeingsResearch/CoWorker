import { existsSync } from 'node:fs'
import path from 'node:path'

import {
  loadAdminOverrides,
  writeAdminOverrides,
  type JsonObject,
  type RuntimeConfig,
} from '@coworker/core'
import type { EmbedderKind, MemoryBackend } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  ChromaHttpMemoryStore,
  FileMemoryStore,
  LocalSentenceTransformerEmbedder,
  ManagedChromaProcess,
  NoopEmbedder,
  OpenAICompatEmbedder,
  SqliteMemoryStore,
  type ChromaStoreWarning,
  type Embedder,
  type LocalEmbedderStatus,
  type MemoryStore,
} from '@coworker/memory'

export type MemoryBackendSource = 'env' | 'admin' | 'legacy-upgrade' | 'default'

export interface MemoryBackendResolution {
  backend: MemoryBackend
  source: MemoryBackendSource
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Path of the Chroma database a Python instance left behind when it ran on
 * its default `mem0` backend.
 */
export function legacyChromaDbPath(config: RuntimeConfig): string {
  return path.join(config.memory.chromaDataPath, 'chroma.sqlite3')
}

/**
 * Resolves the long-term memory backend without touching disk.
 *
 * Python defaulted to `mem0` whenever `MEMORY__BACKEND` and
 * `MEMORY_DEFAULT_BACKEND` were unset. An instance that therefore accumulated
 * Chroma memories, and that configures nothing explicitly, keeps using `mem0`
 * after the upgrade instead of silently dropping to `file`.
 */
export function resolveMemoryBackend(
  config: RuntimeConfig,
  overrides: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): MemoryBackendResolution {
  if (env['MEMORY__BACKEND']?.trim() || env['MEMORY_DEFAULT_BACKEND']?.trim()) {
    return { backend: config.memory.backend, source: 'env' }
  }
  const memory = overrides['memory']
  if (isRecord(memory)) {
    const admin = memory['backend']
    if (typeof admin === 'string' && admin.trim()) {
      return { backend: admin.trim().toLowerCase() === 'file' ? 'file' : 'mem0', source: 'admin' }
    }
  }
  // A configured Chroma URL already implies mem0 in the configuration loader.
  if (config.memory.chromaUrl) return { backend: config.memory.backend, source: 'env' }
  if (existsSync(legacyChromaDbPath(config))) return { backend: 'mem0', source: 'legacy-upgrade' }
  return { backend: config.memory.backend, source: 'default' }
}

/**
 * Upgrade step for instances that ran on Python's default `mem0` backend: the
 * backend is written into the admin configuration as an explicit override, so
 * the choice is visible in the admin console and survives removal of the
 * leftover database. Instances with any explicit backend setting are untouched.
 */
export function pinLegacyMemoryBackend(
  config: RuntimeConfig,
  env: NodeJS.ProcessEnv = process.env,
  notify: (message: string) => void = () => {},
): MemoryBackendResolution {
  const overrides = loadAdminOverrides(config.admin.configFile)
  const resolution = resolveMemoryBackend(config, overrides, env)
  if (resolution.source !== 'legacy-upgrade') return resolution
  const memory = isRecord(overrides['memory']) ? overrides['memory'] : {}
  writeAdminOverrides(config.admin.configFile, {
    ...overrides,
    memory: { ...memory, backend: 'mem0' },
  })
  notify(tr('system.memory_backend_pinned', { file: config.admin.configFile }))
  return { backend: 'mem0', source: 'admin' }
}

export interface MemoryRuntimeHooks {
  onWarning?: (warning: ChromaStoreWarning) => void
  onEmbedderStatus?: (status: LocalEmbedderStatus) => void
}

export interface MemoryStoreSetup {
  store: MemoryStore
  /** Present when this process owns the local Chroma server it started. */
  managedChroma: ManagedChromaProcess | null
}

export async function createMemoryStore(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
  hooks: MemoryRuntimeHooks = {},
): Promise<MemoryStoreSetup> {
  const memoryBackend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  const memoryDbPath = String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath
  const effectiveSqlitePath =
    memoryDbPath !== config.memory.chromaDataPath
      ? path.join(memoryDbPath, 'coworker.sqlite')
      : config.memory.sqlitePath

  if (memoryBackend === 'file') {
    return { store: new FileMemoryStore(path.join(memoryDbPath, 'long_term')), managedChroma: null }
  }
  if (config.memory.store === 'sqlite') {
    return { store: new SqliteMemoryStore(effectiveSqlitePath), managedChroma: null }
  }

  let chromaUrl = config.memory.chromaUrl
  let managedChroma: ManagedChromaProcess | null = null
  if (!chromaUrl) {
    managedChroma = new ManagedChromaProcess({ dataPath: memoryDbPath })
    try {
      chromaUrl = await managedChroma.start()
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(tr('system.memory_chroma_unavailable', { error: detail }), { cause: err })
    }
  }
  const store = new ChromaHttpMemoryStore({ baseUrl: chromaUrl, onWarning: hooks.onWarning })
  return { store, managedChroma }
}

/**
 * The embedder follows the effective backend unless MEMORY__EMBEDDER says
 * otherwise: an embedding API when one is configured, the local runtime for the
 * Chroma backend, and nothing for file-backed memory.
 */
export function resolveEmbedderKind(config: RuntimeConfig, backend: MemoryBackend): EmbedderKind {
  if (config.memory.embedderExplicit) return config.memory.embedder
  if (config.memory.embedBaseUrl) return 'openai_compat'
  return backend === 'mem0' ? 'local' : 'noop'
}

/**
 * Builds the configured embedder. `local` reuses the sentence-transformers
 * runtime of the optional Python memory stack, which produces the same vectors
 * as Python's mem0 embedder; whenever that runtime is missing the embedder
 * yields no vectors and stores rank lexically.
 */
export function createEmbedder(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
  hooks: MemoryRuntimeHooks = {},
): Embedder {
  const backend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  const kind = resolveEmbedderKind(config, backend === 'file' ? 'file' : 'mem0')
  const localModel =
    String(effMemory['mem0_embedder_model'] || '').trim() || config.memory.localEmbedModel
  if (kind === 'openai_compat' && config.memory.embedBaseUrl) {
    return new OpenAICompatEmbedder({
      baseUrl: config.memory.embedBaseUrl,
      apiKey: config.memory.embedApiKey,
      model: config.memory.embedModel,
    })
  }
  if (kind === 'local') {
    return new LocalSentenceTransformerEmbedder({
      model: localModel,
      python: config.memory.embedPython || undefined,
      onStatus: hooks.onEmbedderStatus,
    })
  }
  return new NoopEmbedder()
}

/**
 * Read-only availability check used by `--check`: reports why the configured
 * backend could not start, without starting it.
 */
export function describeMemorySetupIssue(
  config: RuntimeConfig,
  effMemory: Record<string, unknown>,
): string | null {
  const memoryBackend = String(effMemory['backend'] || config.memory.backend)
    .trim()
    .toLowerCase()
  if (memoryBackend === 'file' || config.memory.store === 'sqlite' || config.memory.chromaUrl) {
    return null
  }
  // Delegates to the same lookup the managed process performs on start.
  const managed = new ManagedChromaProcess({
    dataPath: String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath,
  })
  return managed.describeAvailability()
}
