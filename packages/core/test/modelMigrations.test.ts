import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import * as overrides from '../src/runtime/overrides.js'
import {
  AgentRuntime,
  Brain,
  configureLogging,
  LEGACY_MODEL_ALIASES,
  loadConfig,
  migrateLegacyModelIds,
  migrateModelId,
  MockLLMProvider,
  resetLogging,
  ShortTermMemory,
  type RuntimeConfig,
} from '../src/index.js'

// Both writers write for real unless a test makes one of them throw.
vi.mock('../src/runtime/overrides.js', async (importOriginal) => {
  const actual = await importOriginal<typeof overrides>()
  return {
    ...actual,
    writeFileAtomic: vi.fn(actual.writeFileAtomic),
    writeAdminOverrides: vi.fn(actual.writeAdminOverrides),
  }
})

const writeAtomicMock = vi.mocked(overrides.writeFileAtomic)
const writeAdminMock = vi.mocked(overrides.writeAdminOverrides)
/** The real writers, put back after every test so nothing leaks between them. */
const realWriteAtomic = writeAtomicMock.getMockImplementation()!
const realWriteAdmin = writeAdminMock.getMockImplementation()!

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  resetLogging()
  writeAtomicMock.mockReset()
  writeAtomicMock.mockImplementation(realWriteAtomic)
  writeAdminMock.mockReset()
  writeAdminMock.mockImplementation(realWriteAdmin)
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

/**
 * Captures what the runtime logger writes to the console at `info` and above.
 * The returned function yields the lines without their time stamp and scope,
 * for example `WARNING Could not read runtime model configuration <path>: …`.
 */
function captureLogs(): () => string[] {
  const lines: string[] = []
  configureLogging({
    consoleLevel: 'info',
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return () =>
    lines.map((line) =>
      line.replace(/^\d\d:\d\d:\d\d \| (\w+)\s+\| \[core\.modelMigrations\] /, '$1 '),
    )
}
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-model-migration-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A parsed configuration (`loadConfig`) with the given LLM settings. */
function makeConfig(overrides: Partial<RuntimeConfig['llm']> = {}): RuntimeConfig {
  const base = loadConfig({})
  return { ...base, llm: { ...base.llm, ...overrides } }
}

const NEW = 'deepseek-v4.1-flash'

/** Every model the installation references, all of them legacy OpenCode Go IDs. */
function legacyLlm(): Record<string, unknown> {
  return {
    default_provider: 'opencode-go',
    default_model: 'deepseek-v4-flash',
    summary_provider: 'opencode-go',
    summary_model: 'deepseek-flash',
    vision_provider: 'opencode-go',
    vision_model: 'deepseek-v4-flash-vision-exp',
    fallbacks: ['opencode-go/deepseek-v4-flash', 'deepseek/deepseek-chat'],
    managed_providers: [
      { name: 'my-gateway', type: 'opencode-go', api_key: 'k', default_model: 'deepseek-flash' },
      { name: 'official', type: 'deepseek', api_key: 'k', default_model: 'deepseek-flash' },
    ],
    opencode_go_api_key: 'key',
  }
}

const CLEAN_ENV: NodeJS.ProcessEnv = {}

describe('migrateModelId', () => {
  it('replaces only the IDs OpenCode Go retired', () => {
    expect(LEGACY_MODEL_ALIASES['opencode-go']).toEqual({
      'deepseek-flash': NEW,
      'deepseek-v4-flash': NEW,
      'deepseek-v4-flash-vision-exp': NEW,
    })
    for (const legacy of Object.keys(LEGACY_MODEL_ALIASES['opencode-go']!)) {
      expect(migrateModelId('opencode-go', legacy)).toBe(NEW)
    }
    expect(migrateModelId('opencode-go', 'deepseek-v4.1-flash')).toBe(NEW)
    expect(migrateModelId('opencode-go', 'some-other-model')).toBe('some-other-model')
    // The official DeepSeek provider still serves `deepseek-flash`.
    expect(migrateModelId('deepseek', 'deepseek-flash')).toBe('deepseek-flash')
    expect(migrateModelId('', 'deepseek-flash')).toBe('deepseek-flash')
    expect(migrateModelId('opencode-go', '')).toBe('')
  })
})

describe('migrateLegacyModelIds', () => {
  it('rewrites every reference of the effective configuration and reports them', () => {
    const config = makeConfig({
      defaultProvider: 'opencode-go',
      defaultModel: 'deepseek-v4-flash',
      summaryModel: 'deepseek-flash',
      visionProvider: 'opencode-go',
      visionModel: 'deepseek-v4-flash-vision-exp',
      fallbacks: ['opencode-go/deepseek-v4-flash'],
    })
    const effective = { llm: legacyLlm(), agent: { idle_sleep_seconds: 30 } }
    const before = JSON.stringify(effective)
    const configBefore = JSON.stringify(config)

    const plan = migrateLegacyModelIds(config, effective, { env: CLEAN_ENV })

    expect(plan.changes).toEqual([
      { scope: 'provider', provider: 'my-gateway', old: 'deepseek-flash', new: NEW },
      { scope: 'default', provider: 'opencode-go', old: 'deepseek-v4-flash', new: NEW },
      { scope: 'summary', provider: 'opencode-go', old: 'deepseek-flash', new: NEW },
      {
        scope: 'vision',
        provider: 'opencode-go',
        old: 'deepseek-v4-flash-vision-exp',
        new: NEW,
      },
      { scope: 'fallback', provider: 'opencode-go', old: 'deepseek-v4-flash', new: NEW },
    ])
    const llm = plan.effective['llm'] as Record<string, unknown>
    expect(llm['default_model']).toBe(NEW)
    expect(llm['summary_model']).toBe(NEW)
    expect(llm['vision_model']).toBe(NEW)
    expect(llm['fallbacks']).toEqual([`opencode-go/${NEW}`, 'deepseek/deepseek-chat'])
    expect(llm['managed_providers']).toEqual([
      { name: 'my-gateway', type: 'opencode-go', api_key: 'k', default_model: NEW },
      // The official provider keeps the ID it still serves.
      { name: 'official', type: 'deepseek', api_key: 'k', default_model: 'deepseek-flash' },
    ])
    expect((plan.effective['agent'] as Record<string, unknown>)['idle_sleep_seconds']).toBe(30)
    // The parsed configuration follows, since the default model is read from it.
    expect(plan.config.llm.defaultModel).toBe(NEW)
    expect(plan.config.llm.summaryModel).toBe(NEW)
    expect(plan.config.llm.visionModel).toBe(NEW)
    expect(plan.config.llm.fallbacks).toEqual([`opencode-go/${NEW}`])
    // Pure: the inputs are left as they were.
    expect(JSON.stringify(effective)).toBe(before)
    expect(JSON.stringify(config)).toBe(configBefore)
  })

  it('leaves everything alone when no reference is legacy', () => {
    const config = makeConfig({ defaultProvider: 'deepseek', defaultModel: 'deepseek-flash' })
    const effective = { llm: { default_provider: 'deepseek', default_model: 'deepseek-flash' } }
    const overrides = { llm: { default_model: 'deepseek-flash' } }

    const plan = migrateLegacyModelIds(config, effective, { env: CLEAN_ENV, overrides })

    expect(plan.changes).toEqual([])
    expect(plan.effective).toBe(effective)
    expect(plan.config).toBe(config)
    expect(plan.overrides).toBe(overrides)
  })

  it('follows the type of a named provider, also when its key is missing', () => {
    const dir = makeTempDir('named')
    const providersFile = path.join(dir, 'providers.json')
    writeFileSync(
      providersFile,
      JSON.stringify([
        {
          name: 'gateway',
          type: 'opencode-go',
          api_key: 'k',
          base_url: 'http://x',
          default_model: 'deepseek-flash',
        },
      ]),
      'utf8',
    )
    const config = makeConfig({ providersFile })
    const effective = {
      llm: {
        default_provider: 'gateway',
        default_model: 'deepseek-flash',
        // No API key anywhere: the provider is still known to be OpenCode Go.
        fallbacks: ['opencode-go/deepseek-v4-flash', 'gateway/deepseek-flash', 'nonsense'],
      },
    }

    const plan = migrateLegacyModelIds(config, effective, { env: CLEAN_ENV })

    expect(plan.changes.map((change) => [change.scope, change.old])).toEqual([
      ['default', 'deepseek-flash'],
      ['fallback', 'deepseek-v4-flash'],
      ['fallback', 'deepseek-flash'],
    ])
    expect((plan.effective['llm'] as Record<string, unknown>)['fallbacks']).toEqual([
      `opencode-go/${NEW}`,
      `gateway/${NEW}`,
      'nonsense',
    ])
  })

  it('resolves the summary and vision models through their own provider', () => {
    const effective = {
      llm: {
        // The summary model belongs to the default provider when none is named.
        default_provider: 'opencode-go',
        default_model: NEW,
        summary_model: 'deepseek-flash',
        // A vision model without a vision provider is not touched.
        vision_model: 'deepseek-flash',
      },
    }

    const plan = migrateLegacyModelIds(makeConfig(), effective, { env: CLEAN_ENV })

    expect(plan.changes).toEqual([
      { scope: 'summary', provider: 'opencode-go', old: 'deepseek-flash', new: NEW },
    ])
  })

  it('rewrites the admin overrides they were merged from', () => {
    const config = makeConfig({ defaultProvider: 'opencode-go' })
    const overrides = {
      memory: { backend: 'mem0' },
      llm: { default_model: 'deepseek-flash', summary_model: 'deepseek-v4-flash' },
    }

    const plan = migrateLegacyModelIds(
      config,
      { llm: { ...legacyLlm(), ...overrides.llm } },
      { env: CLEAN_ENV, overrides },
    )

    expect(plan.overrides['memory']).toEqual({ backend: 'mem0' })
    expect(plan.overrides['llm']).toEqual({ default_model: NEW, summary_model: NEW })
    expect(overrides['llm']).toEqual({
      default_model: 'deepseek-flash',
      summary_model: 'deepseek-v4-flash',
    })
  })

  it('maps a single reference for the snapshot and the runtime model configuration', () => {
    const plan = migrateLegacyModelIds(makeConfig(), { llm: legacyLlm() }, { env: CLEAN_ENV })

    expect(plan.migrateModelReference('opencode-go', 'deepseek-flash')).toBe(NEW)
    expect(plan.migrateModelReference('deepseek', 'deepseek-flash')).toBe('deepseek-flash')
    expect(plan.migrateModelReference('opencode-go', 'gpt-x')).toBe('gpt-x')

    const runtime = {
      thinking_effort: 'high',
      provider: 'opencode-go',
      model: 'deepseek-flash',
      summary: { provider: 'opencode-go', model: 'deepseek-v4-flash', thinking: false },
      vision: { model: 'deepseek-flash' },
      fallbacks: ['opencode-go/deepseek-v4-flash', 'deepseek/deepseek-chat'],
    }

    expect(plan.migrateRuntimeModelConfig(runtime)).toBe(true)

    expect(runtime).toEqual({
      thinking_effort: 'high',
      provider: 'opencode-go',
      model: NEW,
      summary: { provider: 'opencode-go', model: NEW, thinking: false },
      vision: { model: NEW },
      fallbacks: [`opencode-go/${NEW}`, 'deepseek/deepseek-chat'],
    })
    expect(plan.migrateRuntimeModelConfig(runtime)).toBe(false)
  })
})

describe('persisting the migration', () => {
  function makeFiles() {
    const dir = makeTempDir('persist')
    const adminPath = path.join(dir, 'admin_config.json')
    const runtimePath = path.join(dir, 'model_runtime_config.json')
    writeFileSync(
      adminPath,
      JSON.stringify({
        llm: { default_model: 'deepseek-flash', fallbacks: ['opencode-go/deepseek-v4-flash'] },
        agent: { idle_sleep_seconds: 45 },
      }),
      'utf8',
    )
    writeFileSync(
      runtimePath,
      JSON.stringify({
        summary: { model: 'deepseek-v4-flash' },
        fallbacks: ['opencode-go/deepseek-flash'],
      }),
      'utf8',
    )
    return { dir, adminPath, runtimePath }
  }

  it('rewrites the admin overrides and the runtime model configuration', () => {
    const { adminPath, runtimePath } = makeFiles()
    const config = makeConfig({ runtimeConfigFile: runtimePath })
    config.admin.configFile = adminPath
    const inherited = { llm: { default_provider: 'opencode-go', default_model: '' } }
    const plan = migrateLegacyModelIds(
      config,
      { llm: { ...legacyLlm(), runtime_config_file: runtimePath } },
      { env: CLEAN_ENV },
    )

    expect(plan.persist({ inherited })).toEqual({
      adminConfig: true,
      runtimeModelConfig: true,
    })

    // Only what the admin set is kept, with the model IDs replaced.
    expect(JSON.parse(readFileSync(adminPath, 'utf8'))).toEqual({
      llm: { default_model: NEW, fallbacks: [`opencode-go/${NEW}`] },
      agent: { idle_sleep_seconds: 45 },
    })
    expect(JSON.parse(readFileSync(runtimePath, 'utf8'))).toEqual({
      summary: { model: NEW },
      fallbacks: [`opencode-go/${NEW}`],
    })
  })

  it('does not touch the files when there is nothing to rewrite', () => {
    const dir = makeTempDir('untouched')
    const adminPath = path.join(dir, 'admin_config.json')
    const runtimePath = path.join(dir, 'model_runtime_config.json')
    writeFileSync(
      adminPath,
      JSON.stringify({
        llm: { default_model: 'deepseek-flash', fallbacks: ['opencode-go/some-model'] },
      }),
      'utf8',
    )
    writeFileSync(runtimePath, JSON.stringify({ summary: { model: 'some-model' } }), 'utf8')
    const before = [readFileSync(adminPath, 'utf8'), readFileSync(runtimePath, 'utf8')]
    const config = makeConfig({ runtimeConfigFile: runtimePath })
    config.admin.configFile = adminPath
    const plan = migrateLegacyModelIds(config, { llm: {} }, { env: CLEAN_ENV })

    // `deepseek-flash` resolves through the inherited official DeepSeek provider.
    expect(
      plan.persist({
        inherited: { llm: { default_provider: 'deepseek', summary_provider: 'deepseek' } },
      }),
    ).toEqual({ adminConfig: false, runtimeModelConfig: false })
    expect([readFileSync(adminPath, 'utf8'), readFileSync(runtimePath, 'utf8')]).toEqual(before)
  })

  it('rewrites the files even when the loaded configuration names no legacy ID', () => {
    const { adminPath, runtimePath } = makeFiles()
    const config = makeConfig({ runtimeConfigFile: runtimePath })
    config.admin.configFile = adminPath
    const plan = migrateLegacyModelIds(config, { llm: {} }, { env: CLEAN_ENV })

    expect(plan.changes).toEqual([])
    expect(plan.persist({ inherited: {} })).toEqual({
      adminConfig: true,
      runtimeModelConfig: true,
    })
    expect(JSON.parse(readFileSync(runtimePath, 'utf8'))).toEqual({
      summary: { model: 'deepseek-v4-flash' },
      fallbacks: [`opencode-go/${NEW}`],
    })
  })

  it('ignores missing and malformed files', () => {
    const logLines = captureLogs()
    const dir = makeTempDir('missing')
    const runtimePath = path.join(dir, 'model_runtime_config.json')
    writeFileSync(runtimePath, 'not json', 'utf8')
    const config = makeConfig({ runtimeConfigFile: runtimePath })
    config.admin.configFile = path.join(dir, 'absent.json')
    const plan = migrateLegacyModelIds(config, { llm: legacyLlm() }, { env: CLEAN_ENV })

    expect(plan.persist({ inherited: {} })).toEqual({
      adminConfig: false,
      runtimeModelConfig: false,
    })
    // The missing file is not worth a line; the malformed one says why it was
    // skipped. The parse error's wording follows the Node version, so it is cut.
    expect(
      logLines().map((line) => line.replace(/(model_runtime_config\.json): .*$/, '$1')),
    ).toEqual([`WARNING Could not read runtime model configuration ${runtimePath}`])
  })

  it('warns when a migrated file cannot be written back and still writes the other', () => {
    const logLines = captureLogs()

    // The admin overrides cannot be saved: the runtime model configuration still is.
    const failingAdmin = makeFiles()
    const adminConfig = makeConfig({ runtimeConfigFile: failingAdmin.runtimePath })
    adminConfig.admin.configFile = failingAdmin.adminPath
    const adminPlan = migrateLegacyModelIds(
      adminConfig,
      { llm: { ...legacyLlm(), runtime_config_file: failingAdmin.runtimePath } },
      { env: CLEAN_ENV },
    )
    writeAdminMock.mockImplementationOnce(() => {
      throw new Error('disk full')
    })

    expect(adminPlan.persist({ inherited: {} })).toEqual({
      adminConfig: false,
      runtimeModelConfig: true,
    })

    // The runtime model configuration cannot be saved: the admin overrides still are.
    const failingRuntime = makeFiles()
    const runtimeConfig = makeConfig({ runtimeConfigFile: failingRuntime.runtimePath })
    runtimeConfig.admin.configFile = failingRuntime.adminPath
    const runtimePlan = migrateLegacyModelIds(
      runtimeConfig,
      { llm: { ...legacyLlm(), runtime_config_file: failingRuntime.runtimePath } },
      { env: CLEAN_ENV },
    )
    writeAtomicMock.mockImplementationOnce(() => {
      throw new Error('disk full')
    })

    expect(runtimePlan.persist({ inherited: {} })).toEqual({
      adminConfig: true,
      runtimeModelConfig: false,
    })
    expect(readFileSync(failingRuntime.adminPath, 'utf8')).toContain(NEW)
    expect(logLines()).toEqual([
      `WARNING Could not persist migrated model configuration to ${failingAdmin.adminPath}: disk full`,
      `WARNING Could not persist migrated runtime model configuration ${failingRuntime.runtimePath}: disk full`,
    ])
  })
})

describe('the model restored from the snapshot', () => {
  async function restore(migrated: boolean): Promise<AgentRuntime> {
    const dir = makeTempDir('snapshot')
    const file = path.join(dir, 'short_term_snapshot.json')
    const seed = new ShortTermMemory(file)
    seed.append({ role: 'user', content: 'hello', source: 'rest' })
    seed.saveModelState({
      activeProvider: 'opencode-go',
      activeModel: 'deepseek-flash',
      preferredProvider: 'deepseek',
      preferredModel: 'deepseek-flash',
    })
    seed.close()

    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const brain = new Brain('', '', { retryBackoffMs: 0, autoActivateProvider: false })
    brain.registerProvider(new MockLLMProvider('opencode-go', NEW, () => 'ok'))
    brain.registerProvider(new MockLLMProvider('deepseek', 'deepseek-chat', () => 'ok'))
    const plan = migrateLegacyModelIds(makeConfig(), { llm: legacyLlm() }, { env: CLEAN_ENV })
    const runtime = new AgentRuntime({
      brain,
      memory,
      shortTermDbPath: file,
      ...(migrated ? { migrateModelReference: plan.migrateModelReference } : {}),
    })
    cleanups.push(() => runtime.close())
    return runtime
  }

  it('is moved to the replacement ID of its provider', async () => {
    const runtime = await restore(true)

    expect(runtime.restoredSnapshotModel).toBe(true)
    expect(runtime.brain.currentModel).toBe(NEW)
    // The official provider keeps the ID it still serves.
    expect(runtime.brain.getRecoveryTarget()).toEqual({
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
  })

  it('is restored as saved when no migration is given', async () => {
    const runtime = await restore(false)

    expect(runtime.restoredSnapshotModel).toBe(true)
    expect(runtime.brain.currentModel).toBe('deepseek-flash')
  })
})

describe('the runtime model configuration file', () => {
  it('is applied with the legacy model ID replaced', () => {
    const dir = makeTempDir('runtime')
    const file = path.join(dir, 'model_runtime_config.json')
    writeFileSync(
      file,
      JSON.stringify({ provider: 'opencode-go', model: 'deepseek-flash' }),
      'utf8',
    )
    const plan = migrateLegacyModelIds(makeConfig(), { llm: legacyLlm() }, { env: CLEAN_ENV })
    const brain = new Brain('', '', { retryBackoffMs: 0, autoActivateProvider: false })
    brain.registerProvider(new MockLLMProvider('opencode-go', NEW, () => 'ok'))

    // The file is only read: what it holds on disk is left to `persist`.
    expect(brain.loadRuntimeModelConfigFile(file, plan)).toBe(true)

    expect(brain.currentModel).toBe(NEW)
    expect(JSON.parse(readFileSync(file, 'utf8'))['model']).toBe('deepseek-flash')
  })
})
