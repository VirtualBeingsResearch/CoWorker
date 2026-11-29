import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, loadConfig, resetLogging } from '@coworker/core'
import {
  createEmbedder,
  createMemoryStore,
  legacyChromaDbPath,
  pinLegacyMemoryBackend,
  resolveEmbedderKind,
  resolveMemoryBackend,
  runConfigCheck,
} from '../src/index.js'

function makeDataDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-backend-'))
}

/** A data directory as a Python instance on its default mem0 backend left it. */
function seedLegacyChroma(dataDir: string): string {
  const dbPath = legacyChromaDbPath(loadConfig({ COWORKER_DATA_DIR: dataDir }))
  mkdirSync(path.dirname(dbPath), { recursive: true })
  writeFileSync(dbPath, 'legacy chroma database')
  return dbPath
}

describe('memory backend resolution on upgrade', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults to the file backend when nothing configures a backend and no Chroma data exists', () => {
    const config = loadConfig({ COWORKER_DATA_DIR: makeDataDir() })
    dirs.push(config.dataDir)
    expect(resolveMemoryBackend(config, {}, {})).toEqual({ backend: 'file', source: 'default' })
  })

  it('keeps mem0 for an instance that ran on the Python default and wrote Chroma memories', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    expect(resolveMemoryBackend(config, {}, {})).toEqual({
      backend: 'mem0',
      source: 'legacy-upgrade',
    })
  })

  it('never overrides an explicit backend from the environment or the admin configuration', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const configFile = path.join(dataDir, 'admin_config.json')

    const fromEnv = loadConfig({ COWORKER_DATA_DIR: dataDir, MEMORY__BACKEND: 'file' })
    expect(resolveMemoryBackend(fromEnv, {}, { MEMORY__BACKEND: 'file' })).toEqual({
      backend: 'file',
      source: 'env',
    })
    const fromDefaultEnv = loadConfig({ COWORKER_DATA_DIR: dataDir })
    expect(resolveMemoryBackend(fromDefaultEnv, {}, { MEMORY_DEFAULT_BACKEND: 'file' })).toEqual({
      backend: 'file',
      source: 'env',
    })
    const fromAdmin = loadConfig({ COWORKER_DATA_DIR: dataDir })
    fromAdmin.admin.configFile = configFile
    expect(resolveMemoryBackend(fromAdmin, { memory: { backend: 'file' } }, {})).toEqual({
      backend: 'file',
      source: 'admin',
    })
  })

  it('writes mem0 as an explicit admin override once, preserving other overrides', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    seedLegacyChroma(dataDir)
    const configFile = path.join(dataDir, 'admin_config.json')
    writeFileSync(
      configFile,
      JSON.stringify({ api: { port: 9000 }, memory: { tree_enabled: false } }, null, 2),
      'utf8',
    )
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir, ADMIN__CONFIG_FILE: configFile })

    const notices: string[] = []
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m))).toEqual({
      backend: 'mem0',
      source: 'admin',
    })
    const stored = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({
      api: { port: 9000 },
      memory: { tree_enabled: false, backend: 'mem0' },
    })
    expect(notices).toHaveLength(1)

    // Once explicit, the choice no longer depends on the leftover database.
    rmSync(legacyChromaDbPath(config))
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m))).toEqual({
      backend: 'mem0',
      source: 'admin',
    })
    expect(notices).toHaveLength(1)
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual(stored)
  })

  it('leaves the admin configuration untouched for explicit or file-backed instances', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    const notices: string[] = []
    expect(pinLegacyMemoryBackend(config, {}, (m) => notices.push(m)).backend).toBe('file')
    expect(existsSync(config.admin.configFile)).toBe(false)

    seedLegacyChroma(dataDir)
    const explicit = loadConfig({ COWORKER_DATA_DIR: dataDir, MEMORY__BACKEND: 'file' })
    expect(
      pinLegacyMemoryBackend(explicit, { MEMORY__BACKEND: 'file' }, (m) => notices.push(m)).backend,
    ).toBe('file')
    expect(existsSync(explicit.admin.configFile)).toBe(false)
    expect(notices).toEqual([])
  })

  it('reports the resolved backend from --check without writing anything', () => {
    const dataDir = makeDataDir()
    dirs.push(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })
    config.admin.configFile = path.join(dataDir, 'admin_config.json')
    expect(runConfigCheck(config).storeName).toBe('file')

    seedLegacyChroma(dataDir)
    // The mem0 backend needs the Chroma CLI. With no interpreter reachable,
    // --check explains the absence instead of starting anything, and stays
    // read-only.
    const previousCwd = process.cwd()
    vi.stubEnv('PATH', '')
    // The lookup also accepts /opt/venv, where the container images and the Dev
    // Container keep Chroma. Its absence can only be staged where that copy is
    // not configured.
    const absenceStaged =
      process.platform !== 'win32' &&
      !process.env['COWORKER_CHROMA_BIN'] &&
      !existsSync('/opt/venv/bin/chroma')
    try {
      process.chdir(dataDir)
      if (absenceStaged) expect(() => runConfigCheck(config)).toThrow(/Chroma/i)
    } finally {
      process.chdir(previousCwd)
      vi.unstubAllEnvs()
    }
    expect(existsSync(config.admin.configFile)).toBe(false)
  })

  it('builds the configured embedder without starting a runtime', () => {
    const local = loadConfig({ MEMORY_DEFAULT_BACKEND: 'mem0' })
    expect(createEmbedder(local, {}).name).toBe('local')
    const remote = loadConfig({
      MEMORY__EMBEDDER: 'openai_compat',
      MEMORY__EMBED_BASE_URL: 'http://tei.invalid/v1',
      MEMORY__EMBED_MODEL: 'demo-embedding',
    })
    expect(createEmbedder(remote, {}).name).toBe('openai_compat')
    expect(createEmbedder(loadConfig({}), {}).name).toBe('noop')
    // A pinned legacy instance reports the mem0 backend through the effective
    // configuration, so it also gets the local embedder.
    expect(createEmbedder(loadConfig({}), { backend: 'mem0' }).name).toBe('local')
    expect(resolveEmbedderKind(loadConfig({}), 'mem0')).toBe('local')
    expect(resolveEmbedderKind(loadConfig({ MEMORY__EMBEDDER: 'noop' }), 'mem0')).toBe('noop')
  })

  it('hands the runtime logger to the file store, so a skipped memory file is reported', async () => {
    const config = loadConfig({ COWORKER_DATA_DIR: makeDataDir() })
    dirs.push(config.dataDir)
    // A file in the long-term directory that is not a memory record is skipped on load.
    const longTerm = path.join(config.memory.chromaDataPath, 'long_term')
    mkdirSync(longTerm, { recursive: true })
    writeFileSync(path.join(longTerm, 'broken.json'), '{not json', 'utf8')
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    try {
      const { store } = await createMemoryStore(config, {})
      await store.init()
      // The store reports under the runtime's `memory` scope, as a warning.
      expect(
        consoleLines.filter((line) => line.includes('Skipping unreadable memory file')),
      ).toEqual([
        expect.stringMatching(
          /^(\d{2}:){2}\d{2} \| WARNING +\| \[memory\] Skipping unreadable memory file: .*broken\.json$/,
        ),
      ])
    } finally {
      resetLogging()
    }
  })
})
