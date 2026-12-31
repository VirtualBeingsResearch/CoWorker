import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { flushLogging, loadConfig, resetLogging } from '@coworker/core'
import { createRuntimeFromConfig, runConfigCheck } from '../src/index.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

/**
 * Start-up wiring in `cli.ts` that only shows when the runtime is booted the
 * way the command does: the fallback chain is validated against registered
 * providers, and model IDs a provider retired are replaced wherever the
 * start-up reads them from.
 */

const MODEL_ENV_KEYS = ['COWORKER_ENABLE_MOCK_PROVIDER', 'COWORKER_IGNORE_DOTENV']

const saved = new Map<string, string | undefined>()
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await flushLogging()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  await flushLogging()
  resetLogging()
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  saved.clear()
})

/** Replaces every model-related variable, so nothing from the shell leaks in. */
function withEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('LLM__') && !MODEL_ENV_KEYS.includes(key)) continue
    if (!saved.has(key)) saved.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
}

function makeDataDir(prepare?: (dir: string) => void): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-startup-model-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  prepare?.(dir)
  return dir
}

function configFor(dataDir: string): ReturnType<typeof loadConfig> {
  return loadConfig({
    ...process.env,
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    ADMIN__CONFIG_FILE: path.join(dataDir, 'admin_config.json'),
  })
}

describe('the fallback chain at start-up', () => {
  it('is configured once the providers are registered', async () => {
    withEnv({ LLM__OPENAI_API_KEY: 'sk-test-openai', LLM__FALLBACKS: '["openai/gpt-test"]' })

    const rt = await createRuntimeFromConfig(configFor(makeDataDir()))
    cleanups.push(() => rt.close())

    expect(rt.runtime.brain.modelConfigSnapshot().fallbacks).toEqual(['openai/gpt-test'])
  })

  it('is reported by --check when an entry names a provider that has no key', () => {
    withEnv({ LLM__OPENAI_API_KEY: 'sk-test-openai', LLM__FALLBACKS: '["deepseek/deepseek-chat"]' })

    expect(() => runConfigCheck(configFor(makeDataDir()))).toThrow(/deepseek/)
  })
})

describe('model IDs a provider has retired', () => {
  it('are replaced wherever the start-up reads them from, and --check writes nothing', async () => {
    const dataDir = makeDataDir((dir) => {
      writeFileSync(
        path.join(dir, 'admin_config.json'),
        JSON.stringify({
          llm: { default_provider: 'opencode-go', default_model: 'deepseek-flash' },
        }),
        'utf8',
      )
    })
    const adminPath = path.join(dataDir, 'admin_config.json')
    const before = readFileSync(adminPath, 'utf8')
    withEnv({ LLM__OPENCODE_GO_API_KEY: 'sk-test-opencode-go', COWORKER_IGNORE_DOTENV: '1' })

    // The preflight only reads.
    expect(runConfigCheck(configFor(dataDir)).providers).toContain('opencode-go')
    expect(readFileSync(adminPath, 'utf8')).toBe(before)

    const rt = await createRuntimeFromConfig(configFor(dataDir))
    cleanups.push(() => rt.close())

    expect(rt.runtime.brain.currentProvider).toBe('opencode-go')
    expect(rt.runtime.brain.currentModel).toBe('deepseek-v4.1-flash')
    const stored = JSON.parse(readFileSync(adminPath, 'utf8')) as {
      llm: Record<string, unknown>
    }
    expect(stored.llm['default_model']).toBe('deepseek-v4.1-flash')
  })

  it('are shown replaced in the admin configuration before the restart that applies them', async () => {
    const dataDir = makeDataDir((dir) => {
      writeFileSync(
        path.join(dir, 'admin_config.json'),
        JSON.stringify({
          llm: { default_provider: 'opencode-go', default_model: 'deepseek-flash' },
        }),
        'utf8',
      )
    })
    const adminPath = path.join(dataDir, 'admin_config.json')
    const before = readFileSync(adminPath, 'utf8')
    withEnv({ COWORKER_IGNORE_DOTENV: '1' })

    // An instance still running on its previous configuration: the file holds
    // what was just saved, and nothing has rewritten it yet.
    const harness = await createHarness({
      env: { ADMIN__CONFIG_FILE: adminPath },
      adminToken: 'adm-model',
    })
    cleanups.push(() => harness.close())
    const res = await mountApp(harness).request('/api/admin/config', {
      headers: { authorization: 'Bearer adm-model' },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      config: { llm: { default_provider: string; default_model: string } }
    }
    expect(body.config.llm).toMatchObject({
      default_provider: 'opencode-go',
      default_model: 'deepseek-v4.1-flash',
    })

    // Reading the configuration writes nothing; the file changes when the
    // new configuration starts.
    expect(readFileSync(adminPath, 'utf8')).toBe(before)
  })

  it('are not the only way a managed provider gets a default model', async () => {
    const dataDir = makeDataDir((dir) => {
      writeFileSync(
        path.join(dir, 'admin_config.json'),
        JSON.stringify({
          llm: {
            managed_providers: [
              { name: 'zhipu-main', type: 'zhipu', api_key: 'sk-zhipu' },
              {
                name: 'gateway',
                type: 'openai_compatible',
                api_key: 'sk-gateway',
                base_url: 'https://gateway.invalid/v1',
              },
            ],
          },
        }),
        'utf8',
      )
    })
    withEnv({ COWORKER_IGNORE_DOTENV: '1' })

    const rt = await createRuntimeFromConfig(configFor(dataDir))
    cleanups.push(() => rt.close())

    // Neither names a model and no default model is configured: each starts on
    // what the catalog gives its type. A compatible endpoint, which the catalog
    // gives none, gets the OpenAI default instead of being dropped.
    expect(rt.runtime.brain.getProvider('zhipu-main')?.defaultModel).toBe('glm-5.3')
    expect(rt.runtime.brain.getProvider('gateway')?.defaultModel).toBe('gpt-5.4')
  })
})
