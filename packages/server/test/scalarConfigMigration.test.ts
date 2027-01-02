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
import { TOOL_WEB_SEARCH_PLUGIN_ID } from '@coworker/plugin-tool-web-search'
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

  it('projects legacy/env values into GET /api/admin/config plugins.config view while redacting bridged secrets', async () => {
    const { config, booted } = await bootWithOverrides(
      {
        admin: { token: ADMIN_TOKEN },
        agent: { code_hard_timeout: 120 },
        api: { compat_timeout_seconds: 66, compat_tool_result_fold_chars: 1600 },
        llm: { default_provider: 'zhipu', zhipu_api_key: 'zhipu-shared-key-4321' },
        tunnel: { mode: 'off', token: 'cf-secret-token-9876', public_url: 'https://t.example' },
      },
      {},
    )
    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      pluginSectionBridges: booted.pluginSectionBridges,
      legacyManagedConfigGroups: booted.legacyManagedConfigGroups,
      adminToken: ADMIN_TOKEN,
    })

    const res = await app.request('/api/admin/config', { headers: ADMIN_HEADERS })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      config: { plugins?: { config?: Record<string, Record<string, unknown>> } }
      overrides: { plugins?: { config?: Record<string, unknown> } }
      secret_status: Record<string, { configured: boolean; last4: string }>
    }
    expect(JSON.stringify(body)).not.toContain('cf-secret-token-9876')
    expect(JSON.stringify(body)).not.toContain('zhipu-shared-key-4321')
    expect(body.config.plugins?.config?.[TOOL_CODE_EXEC_PLUGIN_ID]).toEqual({
      codeHardTimeout: 120,
    })
    expect(body.config.plugins?.config?.[OPENAI_COMPAT_PLUGIN_ID]).toMatchObject({
      timeoutSeconds: 66,
      toolResultFoldChars: 1600,
    })
    expect(body.config.plugins?.config?.[NET_TUNNEL_PLUGIN_ID]?.['token']).toBe('')
    expect(body.config.plugins?.config?.[TOOL_WEB_SEARCH_PLUGIN_ID]?.['llmZhipuApiKey']).toBe('')
    expect(body.secret_status['tunnel.token']).toEqual({ configured: true, last4: '9876' })
    expect(body.secret_status[`plugins.config.${NET_TUNNEL_PLUGIN_ID}.token`]).toEqual({
      configured: true,
      last4: '9876',
    })
    expect(body.secret_status['llm.zhipu_api_key']).toEqual({ configured: true, last4: '4321' })
    expect(body.secret_status[`plugins.config.${TOOL_WEB_SEARCH_PLUGIN_ID}.llmZhipuApiKey`]).toEqual(
      { configured: true, last4: '4321' },
    )
    // Projection is read-only and never pollutes sparse overrides.
    expect(body.overrides.plugins?.config?.[TOOL_CODE_EXEC_PLUGIN_ID]).toBeUndefined()
  })

  it('restarts relay/tunnel plugins on plugins.config PATCH and keeps disconnect synced across restarts', async () => {
    const { config, booted } = await bootWithOverrides({
      admin: { token: ADMIN_TOKEN },
      plugins: {
        config: {
          [NET_RELAY_PLUGIN_ID]: {
            enabled: false,
            url: 'https://relay-old.example',
            instance_id: 'inst-1',
            auth_epoch: 2,
          },
          [NET_TUNNEL_PLUGIN_ID]: {
            mode: 'off',
            public_url: 'https://tunnel-old.example',
            token: 'cf-old-token-1111',
            protocol: 'quic',
          },
        },
      },
    })
    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      channels: booted.channels,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      pluginSectionBridges: booted.pluginSectionBridges,
      legacyManagedConfigGroups: booted.legacyManagedConfigGroups,
      adminToken: ADMIN_TOKEN,
    })

    // Updating plugins.config for relay/tunnel restarts the plugin fiber rather
    // than silently mutating config without restarting the manager.
    const patchRes = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        changes: {
          plugins: {
            config: {
              [NET_RELAY_PLUGIN_ID]: { url: 'https://relay-new.example', enabled: false },
              [NET_TUNNEL_PLUGIN_ID]: { public_url: 'not-a-valid-url', mode: 'off' },
            },
          },
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    const patchBody = (await patchRes.json()) as {
      plugin_results?: Record<string, { mode?: string; status?: string }>
    }
    expect(patchBody.plugin_results?.[NET_RELAY_PLUGIN_ID]).toMatchObject({
      mode: 'restart',
      status: 'applied_now',
    })
    expect(patchBody.plugin_results?.[NET_TUNNEL_PLUGIN_ID]).toMatchObject({
      mode: 'restart',
      status: 'applied_now',
    })
    // Invalid tunnel.public_url must not crash getReservedPrimaryHosts().
    expect(booted.pluginDispatchers.getReservedPrimaryHosts()).toContain('localhost')

    // Disconnecting via admin routes must keep plugins.config in sync so a
    // restart does not resurrect stale tunnel/relay settings.
    const delRelay = await app.request('/api/admin/relay', {
      method: 'DELETE',
      headers: ADMIN_HEADERS,
    })
    expect(delRelay.status).toBe(204)
    const delTunnel = await app.request('/api/admin/tunnel', {
      method: 'DELETE',
      headers: ADMIN_HEADERS,
    })
    expect(delTunnel.status).toBe(204)

    // Live reload after admin-route disconnect must not resurrect stale
    // pre-disconnect plugin config back into live RuntimeConfig.
    await booted.pluginHost.reload(NET_RELAY_PLUGIN_ID)
    await booted.pluginHost.reload(NET_TUNNEL_PLUGIN_ID)
    expect(config.relay.url).toBe('')
    expect(config.relay.instanceId).toBe('')
    expect(config.tunnel.mode).toBe('off')
    expect(config.tunnel.publicUrl).toBe('')

    await booted.close()
    const restarted = await createRuntimeFromConfig(config)
    cleanupCallbacks.push(async () => {
      await restarted.close()
    })
    expect(restarted.pluginHost.getStatus(NET_RELAY_PLUGIN_ID)?.appliedConfig).toMatchObject({
      enabled: false,
      url: '',
      instance_id: '',
    })
    expect(restarted.pluginHost.getStatus(NET_TUNNEL_PLUGIN_ID)?.appliedConfig).toMatchObject({
      mode: 'off',
      public_url: '',
      protocol: 'quic',
    })
  })
})
