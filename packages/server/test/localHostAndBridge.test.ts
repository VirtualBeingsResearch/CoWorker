import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLLMProvider, loadConfig } from '@coworker/core'
import { buildAdminConfigSnapshot } from '../src/adminConfigSnapshot.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'
import {
  buildLocalCoworkerLaunchPlan,
  createRuntimeFromConfig,
  launchLocalCoworker,
  resolveUpstreamLlmBridge,
  type LocalCoworkerHandle,
  type LocalCoworkerEvent,
} from '../src/index.js'

const ENV_KEYS = ['LLM__', 'COWORKER_UPSTREAM_LLM_', 'COWORKER_ENABLE_MOCK_PROVIDER'] as const

const saved = new Map<string, string | undefined>()
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  saved.clear()
})

/** Replaces the model-related variables so nothing from the shell leaks in. */
function withEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (!ENV_KEYS.some((prefix) => key.startsWith(prefix))) continue
    if (!saved.has(key)) saved.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
}

function makeDataDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-local-host-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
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

function waitForEvent(
  handle: LocalCoworkerHandle,
  type: string,
  timeoutMs = 10_000,
): Promise<LocalCoworkerEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error(`Timed out waiting for ${type}`))
    }, timeoutMs)
    const unsubscribe = handle.onEvent((event) => {
      if (event.type !== type) return
      clearTimeout(timer)
      unsubscribe()
      resolve(event)
    })
  })
}

describe('upstream LLM bridge resolution', () => {
  it('is disabled when either the URL or the token is missing', () => {
    expect(resolveUpstreamLlmBridge({})).toEqual({ status: 'disabled' })
    expect(
      resolveUpstreamLlmBridge({ COWORKER_UPSTREAM_LLM_URL: 'http://127.0.0.1:9100/v1' }),
    ).toEqual({ status: 'disabled' })
    expect(resolveUpstreamLlmBridge({ COWORKER_UPSTREAM_LLM_TOKEN: 'secret' })).toEqual({
      status: 'disabled',
    })
  })

  it('accepts loopback hosts and rejects remote hosts unless explicitly allowed', () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      const resolved = resolveUpstreamLlmBridge({
        COWORKER_UPSTREAM_LLM_URL: `http://${host}:9100/v1`,
        COWORKER_UPSTREAM_LLM_TOKEN: 'secret',
      })
      expect(resolved.status).toBe('configured')
      if (resolved.status !== 'configured') continue
      expect(resolved.bridge.url).toBe(`http://${host}:9100/v1`)
      expect(resolved.bridge.providerName).toBe('dsh-bridge')
      expect(resolved.bridge.model).toBe('dsh-default')
    }

    expect(
      resolveUpstreamLlmBridge({
        COWORKER_UPSTREAM_LLM_URL: 'http://203.0.113.10:9100/v1',
        COWORKER_UPSTREAM_LLM_TOKEN: 'secret',
      }),
    ).toEqual({
      status: 'rejected',
      reason: 'non_loopback',
      url: 'http://203.0.113.10:9100/v1',
    })

    const allowed = resolveUpstreamLlmBridge({
      COWORKER_UPSTREAM_LLM_URL: 'http://203.0.113.10:9100/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'secret',
      COWORKER_UPSTREAM_LLM_ALLOW_REMOTE: '1',
      COWORKER_UPSTREAM_LLM_PROVIDER: 'dsh-host',
      COWORKER_UPSTREAM_LLM_MODEL: 'host-model',
    })
    expect(allowed.status).toBe('configured')
    if (allowed.status === 'configured') {
      expect(allowed.bridge.providerName).toBe('dsh-host')
      expect(allowed.bridge.model).toBe('host-model')
    }
  })

  it('rejects invalid URLs and non-http protocols', () => {
    for (const url of ['not a url', 'file:///etc/passwd', 'ftp://127.0.0.1/v1']) {
      expect(
        resolveUpstreamLlmBridge({
          COWORKER_UPSTREAM_LLM_URL: url,
          COWORKER_UPSTREAM_LLM_TOKEN: 'secret',
        }),
      ).toMatchObject({ status: 'rejected', reason: 'invalid_url' })
    }
  })
})

describe('upstream LLM bridge registration at start-up', () => {
  it('registers and auto-activates dsh-bridge when no primary model was configured', async () => {
    withEnv({
      COWORKER_UPSTREAM_LLM_URL: 'http://127.0.0.1:9100/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'host-token',
    })
    const rt = await createRuntimeFromConfig(configFor(makeDataDir()))
    cleanups.push(() => rt.close())

    expect(rt.runtime.brain.listProviders()).toContain('dsh-bridge')
    expect(rt.runtime.brain.currentProvider).toBe('dsh-bridge')
    expect(rt.runtime.brain.currentModel).toBe('dsh-default')
    expect(rt.runtime.brain.getProvider('dsh-bridge')?.baseUrl).toBe('http://127.0.0.1:9100/v1')
  })

  it('never overrides a primary model the user configured explicitly', async () => {
    withEnv({
      COWORKER_UPSTREAM_LLM_URL: 'http://127.0.0.1:9100/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'host-token',
      LLM__DEFAULT_PROVIDER: 'openai',
      LLM__DEFAULT_MODEL: 'gpt-user',
      LLM__OPENAI_API_KEY: 'sk-test-openai',
    })
    const rt = await createRuntimeFromConfig(configFor(makeDataDir()))
    cleanups.push(() => rt.close())

    // The bridge is available but the explicit choice stays active.
    expect(rt.runtime.brain.listProviders()).toContain('dsh-bridge')
    expect(rt.runtime.brain.currentProvider).toBe('openai')
    expect(rt.runtime.brain.currentModel).toBe('gpt-user')
  })

  it('never overrides a primary model configured in admin_config.json', async () => {
    withEnv({
      COWORKER_UPSTREAM_LLM_URL: 'http://127.0.0.1:9100/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'host-token',
      LLM__OPENAI_API_KEY: 'sk-test-openai',
    })
    const dataDir = makeDataDir()
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify({ llm: { default_provider: 'openai', default_model: 'gpt-admin' } }),
      'utf8',
    )
    const rt = await createRuntimeFromConfig(configFor(dataDir))
    cleanups.push(() => rt.close())

    expect(rt.runtime.brain.listProviders()).toContain('dsh-bridge')
    expect(rt.runtime.brain.currentProvider).toBe('openai')
    expect(rt.runtime.brain.currentModel).toBe('gpt-admin')
  })

  it('does not register a non-loopback bridge without the explicit opt-in', async () => {
    withEnv({
      COWORKER_UPSTREAM_LLM_URL: 'http://203.0.113.10:9100/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'host-token',
    })
    const rt = await createRuntimeFromConfig(configFor(makeDataDir()))
    cleanups.push(() => rt.close())

    expect(rt.runtime.brain.listProviders()).not.toContain('dsh-bridge')
    expect(rt.runtime.brain.currentProvider).toBe('')
  })
})

describe('DSH bridge admin metadata', () => {
  it('describes the live dsh-bridge instance instead of empty config defaults', async () => {
    withEnv({})
    const config = configFor(makeDataDir())
    const rt = await createRuntimeFromConfig(config)
    cleanups.push(() => rt.close())
    rt.runtime.brain.registerProvider(
      createLLMProvider({
        name: 'dsh-bridge',
        type: 'openai-completions',
        apiKey: 'bridge-token',
        baseUrl: 'http://127.0.0.1:9100/v1',
        defaultModel: 'dsh-default',
      }),
    )

    const snapshot = buildAdminConfigSnapshot(config, rt.runtime, 'adm-token')
    const providers = snapshot['effective_providers'] as Array<Record<string, unknown>>
    const bridge = providers.find((provider) => provider['name'] === 'dsh-bridge')
    expect(bridge).toBeDefined()
    expect(bridge).toMatchObject({
      name: 'dsh-bridge',
      type: 'openai-completions',
      base_url: 'http://127.0.0.1:9100/v1',
      default_model: 'dsh-default',
      managed: false,
    })
    const statuses = snapshot['secret_status'] as Record<
      string,
      { configured: boolean; last4: string }
    >
    expect(statuses[`effective_providers.${providers.indexOf(bridge!)}.api_key`]).toEqual({
      configured: true,
      last4: 'oken',
    })
  })

  it('auto-fetches the loopback dsh-bridge model catalog for the admin Models page', async () => {
    let catalogRequests = 0
    const bridgeServer = createServer((req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        catalogRequests += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'dsh-default', object: 'model', owned_by: 'dsh' },
              { id: 'opencode-go/glm-5.3', object: 'model', owned_by: 'opencode-go' },
              { id: 'deepseek/deepseek-v4', object: 'model', owned_by: 'deepseek' },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          bridgeServer.close(() => resolve())
        }),
    )
    const port = (bridgeServer.address() as AddressInfo).port

    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    harness.brain.registerProvider(
      createLLMProvider({
        name: 'dsh-bridge',
        type: 'openai-completions',
        apiKey: 'bridge-token',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: 'dsh-default',
      }),
    )
    const app = mountApp(harness)
    const headers = { authorization: 'Bearer adm-tok' }

    const first = await app.request('/api/admin/model/catalog', { headers })
    expect(first.status).toBe(200)
    const body = (await first.json()) as {
      providers: Array<{
        name: string
        type: string
        static_models: string[]
        remote_models: string[]
        models: string[]
        error: string | null
      }>
    }
    const bridge = body.providers.find((provider) => provider.name === 'dsh-bridge')
    expect(bridge).toBeDefined()
    expect(bridge?.type).toBe('openai-completions')
    expect(bridge?.remote_models).toEqual(
      expect.arrayContaining(['dsh-default', 'opencode-go/glm-5.3', 'deepseek/deepseek-v4']),
    )
    expect(bridge?.models).toEqual(
      expect.arrayContaining(['dsh-default', 'opencode-go/glm-5.3', 'deepseek/deepseek-v4']),
    )
    expect(bridge?.error).toBeNull()
    expect(catalogRequests).toBe(1)

    // The result is cached, so reopening the Models page does not probe again.
    const second = await app.request('/api/admin/model/catalog', { headers })
    expect(second.status).toBe(200)
    expect(catalogRequests).toBe(1)
  })
})

describe('launchLocalCoworker', () => {
  it('accepts the local-dsh deployment profile', () => {
    const config = loadConfig({
      COWORKER_PROFILE: 'local-dsh',
      COWORKER_DATA_DIR: makeDataDir(),
    })
    expect(config.profile).toBe('local-dsh')
  })

  it('assembles an isolated child environment', () => {
    const dataDir = makeDataDir()
    const workspaceRoot = makeDataDir()
    const plan = buildLocalCoworkerLaunchPlan({
      dataDir,
      workspaceRoot,
      adminToken: 'adm-test',
      upstreamLlm: {
        url: 'http://127.0.0.1:9200/v1',
        token: 'upstream-token',
        model: 'upstream-model',
        providerName: 'host-bridge',
      },
    })

    expect(plan.env['COWORKER_DATA_DIR']).toBe(path.resolve(dataDir))
    expect(plan.env['COWORKER_WORKSPACE_PATH']).toBe(workspaceRoot)
    expect(plan.env['COWORKER_PROFILE']).toBe('local-dsh')
    expect(plan.env['COWORKER_INTERNAL_WORKER']).toBe('1')
    expect(plan.env['API__HOST']).toBe('127.0.0.1')
    expect(plan.env['API__PORT']).toBe('0')
    expect(plan.env['API__COMMUNICATION_TOKEN']).toBe(plan.communicationToken)
    expect(plan.env['ADMIN__TOKEN']).toBe('adm-test')
    expect(plan.communicationToken.length).toBeGreaterThan(20)
    expect(plan.env['COWORKER_UPSTREAM_LLM_URL']).toBe('http://127.0.0.1:9200/v1')
    expect(plan.env['COWORKER_UPSTREAM_LLM_TOKEN']).toBe('upstream-token')
    expect(plan.env['COWORKER_UPSTREAM_LLM_MODEL']).toBe('upstream-model')
    expect(plan.env['COWORKER_UPSTREAM_LLM_PROVIDER']).toBe('host-bridge')
    expect(plan.args).toContain('--no-supervisor')
    expect(plan.cwd).toBe(workspaceRoot)
  })

  it('passes an explicit stable port through both the environment and argv', () => {
    const plan = buildLocalCoworkerLaunchPlan({ dataDir: makeDataDir(), port: 18_760 })
    expect(plan.env['API__PORT']).toBe('18760')
    expect(plan.args).toEqual(expect.arrayContaining(['--port', '18760']))
    const invalid = buildLocalCoworkerLaunchPlan({ dataDir: makeDataDir(), port: 70_000 })
    expect(invalid.env['API__PORT']).toBe('0')
    expect(invalid.args).toEqual(expect.arrayContaining(['--port', '0']))
  })

  it('keeps a caller-supplied token and drops stale upstream variables', () => {
    withEnv({
      COWORKER_UPSTREAM_LLM_URL: 'http://127.0.0.1:9999/v1',
      COWORKER_UPSTREAM_LLM_TOKEN: 'stale',
      COWORKER_UPSTREAM_LLM_ALLOW_REMOTE: '1',
    })

    const plan = buildLocalCoworkerLaunchPlan({
      dataDir: makeDataDir(),
      communicationToken: 'fixed-token',
    })
    expect(plan.communicationToken).toBe('fixed-token')
    expect(plan.env['COWORKER_UPSTREAM_LLM_URL']).toBeUndefined()
    expect(plan.env['COWORKER_UPSTREAM_LLM_TOKEN']).toBeUndefined()
    expect(plan.env['COWORKER_UPSTREAM_LLM_ALLOW_REMOTE']).toBeUndefined()
  })

  it('starts a child, receives readiness over IPC, and restarts it on request', async () => {
    const dataDir = makeDataDir()
    const stateFile = path.join(dataDir, 'fixture-count')
    writeFileSync(stateFile, '0')
    const fixture = path.join(dataDir, 'fixture.cjs')
    writeFileSync(
      fixture,
      [
        "const fs = require('node:fs')",
        'const file = process.env.FIXTURE_STATE_FILE',
        "const count = Number(fs.readFileSync(file, 'utf8') || '0') + 1",
        'fs.writeFileSync(file, String(count))',
        'const port = 45000 + count',
        'process.send({ type: "coworker:ready", url: `http://127.0.0.1:${port}`, port })',
        'if (count === 1) {',
        '  setTimeout(() => {',
        '    process.send({ type: "coworker:restart" })',
        '    setTimeout(() => process.exit(0), 50)',
        '  }, 300)',
        '}',
        "process.on('SIGTERM', () => process.exit(0))",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
      'utf8',
    )
    saved.set('FIXTURE_STATE_FILE', process.env['FIXTURE_STATE_FILE'])
    process.env['FIXTURE_STATE_FILE'] = stateFile

    const handle = await launchLocalCoworker({
      dataDir,
      entryPoint: fixture,
      autoRestart: true,
      startupTimeoutMs: 10_000,
    })
    cleanups.push(() => handle.stop())

    expect(handle.url).toBe('http://127.0.0.1:45001')
    expect(handle.port).toBe(45001)
    expect(handle.pid).toBeGreaterThan(0)

    // The first child asks for a restart and exits; the launcher starts a new one.
    const ready = await waitForEvent(handle, 'coworker:ready')
    expect(ready['port']).toBe(45002)
    expect(handle.port).toBe(45002)
    expect(handle.url).toBe('http://127.0.0.1:45002')

    await handle.stop()
    const exitCode = await handle.waitUntilExit()
    expect(typeof exitCode === 'number' || exitCode === null).toBe(true)
  })
})
