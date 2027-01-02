import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushLogging, loadConfig, resetLogging } from '@coworker/core'
import { OPENAI_COMPAT_PLUGIN_ID } from '@coworker/plugin-channel-openai-compat'
import {
  IM_PLUGIN_ID,
  IM_RUNTIME_SERVICE,
  runImCliCommand,
  type ImRuntime,
} from '@coworker/plugin-im'
import { NET_RELAY_PLUGIN_ID } from '@coworker/plugin-net-relay'
import { NET_TUNNEL_PLUGIN_ID } from '@coworker/plugin-net-tunnel'
import { TOOL_CODE_EXEC_PLUGIN_ID } from '@coworker/plugin-tool-code-exec'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { resolvePluginDataDir } from '../src/plugins/index.js'
import { createPluginSectionBridges } from '../src/plugins/channelConfigBridges.js'

const ADMIN_TOKEN = 'scalar-config-admin-token'
const ADMIN_HEADERS = {
  authorization: `Bearer ${ADMIN_TOKEN}`,
  'content-type': 'application/json',
} as const

const ENV_KEYS = [
  'COWORKER_ENABLE_MOCK_PROVIDER',
  'AGENT__CODE_HARD_TIMEOUT',
  'API__COMPAT_TIMEOUT_SECONDS',
  'API__COMPAT_TOOL_RESULT_FOLD_CHARS',
] as const

const savedEnv = new Map<string, string | undefined>()
const tempDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void>> = []

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
  process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
  for (const key of [
    'AGENT__CODE_HARD_TIMEOUT',
    'API__COMPAT_TIMEOUT_SECONDS',
    'API__COMPAT_TOOL_RESULT_FOLD_CHARS',
  ] as const) {
    delete process.env[key]
  }
})

afterEach(async () => {
  while (cleanupCallbacks.length > 0) await cleanupCallbacks.pop()!()
  await flushLogging()
  resetLogging()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  for (const key of ENV_KEYS) {
    const previous = savedEnv.get(key)
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
  savedEnv.clear()
})

async function bootWithOverrides(
  overrides: Record<string, unknown> | null,
  env: Record<string, string> = {},
) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-scalar-config-'))
  tempDirs.push(tmp)
  const dataDir = path.join(tmp, 'data')
  mkdirSync(dataDir, { recursive: true })
  if (overrides) {
    writeFileSync(path.join(dataDir, 'admin_config.json'), JSON.stringify(overrides), 'utf8')
  }
  const config = loadConfig({
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    COWORKER_ENABLE_MOCK_PROVIDER: '1',
    MEMORY__BACKEND: 'file',
    ADMIN__TOKEN: ADMIN_TOKEN,
    ...env,
  })
  const booted = await createRuntimeFromConfig(config)
  cleanupCallbacks.push(async () => {
    await booted.close()
  })
  return { tmp, dataDir, config, booted }
}

describe('scalar config migration into plugins.config', () => {
  it('seeds a fresh instance from environment variables', async () => {
    const { booted } = await bootWithOverrides(null, {
      AGENT__CODE_HARD_TIMEOUT: '240',
      API__COMPAT_TIMEOUT_SECONDS: '77',
      API__COMPAT_TOOL_RESULT_FOLD_CHARS: '1234',
    })
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 240,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 77,
      toolResultFoldChars: 1234,
    })
  })

  it('reads upgraded legacy admin_config.json scalars when plugins.config is absent', async () => {
    const { booted } = await bootWithOverrides({
      admin: { token: ADMIN_TOKEN },
      agent: { code_hard_timeout: 120 },
      api: { compat_timeout_seconds: 66, compat_tool_result_fold_chars: 1600 },
    })
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 120,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 66,
      toolResultFoldChars: 1600,
    })
  })

  it('prefers explicit plugins.config over legacy keys', async () => {
    const { booted } = await bootWithOverrides({
      admin: { token: ADMIN_TOKEN },
      agent: { code_hard_timeout: 120 },
      api: { compat_timeout_seconds: 66, compat_tool_result_fold_chars: 1600 },
      plugins: {
        config: {
          [TOOL_CODE_EXEC_PLUGIN_ID]: { codeHardTimeout: 45 },
          [OPENAI_COMPAT_PLUGIN_ID]: { timeoutSeconds: 55, toolResultFoldChars: 900 },
        },
      },
    })
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 45,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 55,
      toolResultFoldChars: 900,
    })
  })

  it('forwards legacy PATCH writes to plugin configuration and accepts new plugins.config writes', async () => {
    const { config, booted } = await bootWithOverrides(null)
    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      adminToken: ADMIN_TOKEN,
      pluginSectionBridges: createPluginSectionBridges(config),
    })

    const legacyPatch = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        changes: {
          agent: { code_hard_timeout: 42 },
          api: { compat_timeout_seconds: 33, compat_tool_result_fold_chars: 1111 },
        },
      }),
    })
    expect(legacyPatch.status).toBe(200)
    const legacyBody = (await legacyPatch.json()) as {
      pending_restart: boolean
      requires_restart: string[]
      applied_now: string[]
    }
    expect(legacyBody.pending_restart).toBe(true)
    expect(legacyBody.requires_restart).toContain('agent.code_hard_timeout')
    expect(legacyBody.applied_now).toContain('api.compat_timeout_seconds')
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 42,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 33,
      toolResultFoldChars: 1111,
    })

    const newPatch = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        changes: {
          plugins: {
            config: {
              [TOOL_CODE_EXEC_PLUGIN_ID]: { codeHardTimeout: 60 },
              [OPENAI_COMPAT_PLUGIN_ID]: { timeoutSeconds: 25, toolResultFoldChars: 800 },
            },
          },
        },
      }),
    })
    expect(newPatch.status).toBe(200)
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 60,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 25,
      toolResultFoldChars: 800,
    })

    const cleared = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        clear_overrides: [
          `plugins.config.${TOOL_CODE_EXEC_PLUGIN_ID}.codeHardTimeout`,
          `plugins.config.${OPENAI_COMPAT_PLUGIN_ID}.timeoutSeconds`,
          `plugins.config.${OPENAI_COMPAT_PLUGIN_ID}.toolResultFoldChars`,
        ],
      }),
    })
    expect(cleared.status).toBe(200)
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 42,
    })
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 33,
      toolResultFoldChars: 1111,
    })
  })

  it('preserves explicit plugins.config overrides across legacy PATCHes and restarts', async () => {
    const { config, booted } = await bootWithOverrides(null)
    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      adminToken: ADMIN_TOKEN,
      pluginSectionBridges: createPluginSectionBridges(config),
    })

    const setPluginOverrides = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        changes: {
          plugins: {
            config: {
              [OPENAI_COMPAT_PLUGIN_ID]: { toolResultFoldChars: 2500 },
              [TOOL_CODE_EXEC_PLUGIN_ID]: { codeHardTimeout: 60 },
            },
          },
        },
      }),
    })
    expect(setPluginOverrides.status).toBe(200)

    const legacyPatch = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        changes: {
          api: { compat_timeout_seconds: 99 },
          agent: { code_hard_timeout: 42 },
        },
      }),
    })
    expect(legacyPatch.status).toBe(200)
    expect(booted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 99,
      toolResultFoldChars: 2500,
    })
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 60,
    })

    await booted.close()
    const restarted = await createRuntimeFromConfig(config)
    cleanupCallbacks.push(async () => {
      await restarted.close()
    })
    expect(restarted.pluginHost.getStatus(OPENAI_COMPAT_PLUGIN_ID)?.appliedConfig).toMatchObject({
      timeoutSeconds: 99,
      toolResultFoldChars: 2500,
    })
    expect(restarted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.appliedConfig).toEqual({
      codeHardTimeout: 60,
    })
  })

  it('applies relay and tunnel plugins.config overrides into live RuntimeConfig on startup', async () => {
    const { config, booted } = await bootWithOverrides({
      admin: { token: ADMIN_TOKEN },
      plugins: {
        config: {
          [NET_RELAY_PLUGIN_ID]: {
            enabled: false,
            url: 'https://relay-override.example/',
            auth_epoch: 3,
          },
          [NET_TUNNEL_PLUGIN_ID]: {
            mode: 'off',
            public_url: 'https://tunnel-override.example/',
            protocol: 'http2',
          },
        },
      },
    })
    expect(config.relay.url).toBe('https://relay-override.example')
    expect(config.relay.authEpoch).toBe(3)
    expect(config.tunnel.publicUrl).toBe('https://tunnel-override.example')
    expect(config.tunnel.protocol).toBe('http2')
    expect(booted.pluginHost.getStatus(NET_RELAY_PLUGIN_ID)?.appliedConfig).toMatchObject({
      url: 'https://relay-override.example/',
      auth_epoch: 3,
    })
    expect(booted.pluginHost.getStatus(NET_TUNNEL_PLUGIN_ID)?.appliedConfig).toMatchObject({
      public_url: 'https://tunnel-override.example/',
      protocol: 'http2',
    })
  })

  it('keeps fresh IM identity aligned between live runtime, CLI status, and subsequent restarts', async () => {
    const { dataDir, config, booted } = await bootWithOverrides(null)
    const liveBefore = (booted.pluginHost.getService(IM_RUNTIME_SERVICE) as ImRuntime).identity
      .node_id
    await booted.close()

    const out: string[] = []
    const code = await runImCliCommand(['status'], {
      dataDir,
      pluginDataDir: resolvePluginDataDir(dataDir, IM_PLUGIN_ID),
      endpoints: ['http://127.0.0.1:8000'],
      stdout: (text) => out.push(text),
    })
    expect(code).toBe(0)
    const parsed = JSON.parse(out.join('')) as { node?: { node_id?: string } }
    expect(parsed.node?.node_id).toBe(liveBefore)
    expect(existsSync(path.join(dataDir, 'im'))).toBe(false)

    const restarted = await createRuntimeFromConfig(config)
    cleanupCallbacks.push(async () => {
      await restarted.close()
    })
    const liveAfter = (restarted.pluginHost.getService(IM_RUNTIME_SERVICE) as ImRuntime).identity
      .node_id
    expect(liveAfter).toBe(liveBefore)
  })
})
