import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushLogging, loadConfig, resetLogging } from '@coworker/core'
import { OPENAI_COMPAT_PLUGIN_ID } from '@coworker/plugin-channel-openai-compat'
import { IM_PLUGIN_ID } from '@coworker/plugin-im'
import { SERVICE_HOST_PLUGIN_ID } from '@coworker/plugin-service-host'
import { TOOL_BROWSER_PLUGIN_ID } from '@coworker/plugin-tool-browser'
import { TOOL_CODE_EXEC_PLUGIN_ID } from '@coworker/plugin-tool-code-exec'
import { TOOL_WEB_SEARCH_PLUGIN_ID } from '@coworker/plugin-tool-web-search'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { mergeRuntimeDiagnosticContributions } from '../src/runtimeDiagnostics.js'

const ADMIN_TOKEN = 'plugin-diagnostics-admin-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
const savedEnv = new Map<string, string | undefined>()

beforeEach(() => {
  for (const key of ['COWORKER_ENABLE_MOCK_PROVIDER', 'WEB_SEARCH__TAVILY_API_KEY']) {
    savedEnv.set(key, process.env[key])
  }
  process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
  process.env['WEB_SEARCH__TAVILY_API_KEY'] = 'sk-diag-secret-9f8e7d6c'
})

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  await flushLogging()
  resetLogging()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

describe('plugin runtime diagnostics contributions', () => {
  it('exposes safe plugin summaries while enabled and revokes them on disable', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-plugin-diagnostics-'))
    tempDirs.push(tmp)
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    const config = loadConfig({
      COWORKER_DATA_DIR: dataDir,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'file',
      ADMIN__TOKEN: ADMIN_TOKEN,
    })
    const booted = await createRuntimeFromConfig(config)
    cleanups.push(async () => {
      await booted.close()
    })
    if (!booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)?.enabled) {
      await booted.pluginHost.enable(SERVICE_HOST_PLUGIN_ID)
    }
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

    const readDiagnostics = async () => {
      const res = await app.request('/api/admin/diagnostics/tasks', { headers: AUTH })
      expect(res.status).toBe(200)
      return (await res.json()) as {
        total: number
        pending: number
        tasks: Array<{ name: string; details?: Record<string, unknown>; done: boolean }>
      }
    }

    const ids = [
      TOOL_BROWSER_PLUGIN_ID,
      TOOL_CODE_EXEC_PLUGIN_ID,
      TOOL_WEB_SEARCH_PLUGIN_ID,
      IM_PLUGIN_ID,
      SERVICE_HOST_PLUGIN_ID,
    ]
    const configRes = await app.request('/api/admin/config', { headers: AUTH })
    expect(configRes.status).toBe(200)
    const configBody = (await configRes.json()) as {
      config: { web_search?: { tavily_api_key?: string } }
      secret_status: Record<string, { configured: boolean; last4: string }>
    }
    expect(JSON.stringify(configBody)).not.toContain('sk-diag-secret-9f8e7d6c')
    expect(configBody.config.web_search?.tavily_api_key).toBe('')
    expect(configBody.secret_status['web_search.tavily_api_key']).toEqual({
      configured: true,
      last4: '7d6c',
    })

    const first = await readDiagnostics()
    expect(JSON.stringify(first)).not.toContain('sk-diag-secret-9f8e7d6c')
    const byName = new Map(first.tasks.map((task) => [task.name, task]))
    for (const id of ids) {
      expect(byName.get(id)?.done, `${id} should be reported as completed`).toBe(true)
    }
    expect(first.tasks.filter((task) => ids.includes(task.name) && !task.done)).toEqual([])
    expect(first.pending).toBe(first.tasks.filter((task) => !task.done).length)
    expect(byName.get(TOOL_BROWSER_PLUGIN_ID)?.details).toMatchObject({
      active_sessions: 0,
      open_pages: 0,
      last_launch_error: null,
    })
    expect(byName.get(TOOL_CODE_EXEC_PLUGIN_ID)?.details).toMatchObject({
      running_jobs_total: 0,
    })
    expect(
      (
        byName.get(TOOL_CODE_EXEC_PLUGIN_ID)?.details?.['scopes'] as Array<{
          scope: string
          running_jobs: number
        }>
      ).every((entry) => entry.running_jobs === 0),
    ).toBe(true)
    expect(byName.get(TOOL_WEB_SEARCH_PLUGIN_ID)?.details).toMatchObject({
      strategy: 'auto',
      provider: 'ddgs',
      ready_providers: expect.arrayContaining(['tavily']),
    })
    expect(byName.get(IM_PLUGIN_ID)?.details).toMatchObject({
      node_id: expect.any(String),
      connected_peers: 0,
      hosted_rooms: 0,
      outbox: 0,
    })
    expect(byName.get(SERVICE_HOST_PLUGIN_ID)?.details).toMatchObject({
      total_services: 0,
      by_mode: { static: 0, managed: 0, external: 0 },
      running_managed_processes: 0,
    })
    // OpenAI-compat is not one of the diagnostic contributors; ensure no mis-key.
    expect(byName.has(OPENAI_COMPAT_PLUGIN_ID)).toBe(false)

    for (const id of ids) {
      await booted.pluginHost.disable(id)
      const after = await readDiagnostics()
      expect(
        after.tasks.some((task) => task.name === id),
        `${id} should be revoked`,
      ).toBe(false)
    }
  })

  it('resolves diagnostic entries concurrently and bounds stalled contributors with a timeout snapshot', async () => {
    let releaseSlow: (() => void) | undefined
    const slowPromise = new Promise<Record<string, unknown>>((resolve) => {
      releaseSlow = () => resolve({ done: true })
    })
    const startedAt = Date.now()
    const merged = await mergeRuntimeDiagnosticContributions(
      { total: 0, pending: 0, tasks: [] },
      [
        {
          contribution: {
            id: 'test:slow',
            category: 'slow',
            resolve: () => slowPromise,
          },
        },
        {
          contribution: {
            id: 'test:fast',
            category: 'fast',
            resolve: async () => ({ done: true, ok: true }),
          },
        },
        {
          contribution: {
            id: 'test:broken',
            category: 'broken',
            resolve: async () => {
              throw new Error('boom')
            },
          },
        },
      ],
      { timeoutMs: 40 },
    )
    releaseSlow?.()
    expect(Date.now() - startedAt).toBeLessThan(500)
    expect(merged.total).toBe(2)
    expect(merged.pending).toBe(0)
    expect(merged.tasks.find((task) => task.name === 'test:fast')).toMatchObject({
      done: true,
      details: { done: true, ok: true },
    })
    expect(merged.tasks.find((task) => task.name === 'test:slow')).toMatchObject({
      done: true,
      waiting_at: 'slow:timeout',
      details: { timed_out: true, timeout_ms: 40 },
    })
    expect(merged.tasks.find((task) => task.name === 'test:broken')).toBeUndefined()
  })

  it('requires auth on GET /api/debug/tasks when a communication token is explicit or relayed', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-debug-auth-'))
    tempDirs.push(tmp)
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    const commToken = 'debug-comm-token-999'
    const config = loadConfig({
      COWORKER_DATA_DIR: dataDir,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'file',
      ADMIN__TOKEN: ADMIN_TOKEN,
      API__COMMUNICATION_TOKEN: commToken,
    })
    const booted = await createRuntimeFromConfig(config)
    cleanups.push(async () => {
      await booted.close()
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

    expect((await app.request('/api/debug/tasks')).status).toBe(401)
    expect(
      (
        await app.request('/api/debug/tasks', {
          headers: { authorization: 'Bearer wrong-token' },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await app.request('/api/debug/tasks', {
          headers: { authorization: `Bearer ${commToken}` },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/api/debug/tasks', {
          headers: AUTH,
        })
      ).status,
    ).toBe(200)
  })
})
