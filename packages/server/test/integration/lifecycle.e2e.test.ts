import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig, MockLLMProvider, ShortTermMemory } from '@coworker/core'
import { createApp } from '../../src/app.js'
import { createRuntimeFromConfig, runConfigCheck } from '../../src/cli.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('E2E: Full HTTP lifecycle, SPA serving, backups/backfill, and JSON persistence restart', () => {
  it('boots full server over HTTP, serves built SPA & root compatibility routes, and reloads JSON state across restart', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-e2e-life-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      path.join(dataDir, 'admin_config.json'),
      JSON.stringify({
        memory: { backend: 'file' },
        admin: { token: 'admin-e2e-secret' },
        agent: {
          passive_mode: false,
          skills_dir: path.join(tmp, 'skills'),
          palaces_dir: path.join(tmp, 'palaces'),
          subconscious_dir: path.join(tmp, 'subconscious'),
        },
      }),
      'utf8',
    )

    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    cleanups.push(async () => {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
      rmSync(tmp, { recursive: true, force: true })
    })

    const cfg = loadConfig({
      COWORKER_PROFILE: 'desktop',
      COWORKER_DATA_DIR: dataDir,
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
    })
    expect(runConfigCheck(cfg).providers).toContain('mock')

    const booted = await createRuntimeFromConfig(cfg)
    booted.runtime.brain.upsertProvider(
      new MockLLMProvider('mock', 'mock-model', () => 'summary ok'),
    )
    const app = createApp({
      config: cfg,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      desktopRegistry: booted.desktopRegistry,
      desktopDispatcher: booted.desktopDispatcher,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      openaiChannel: booted.openaiChannel,
      telegramManager: booted.telegramManager,
      wecomManager: booted.wecomManager,
      weixinManager: booted.weixinManager,
      alarms: booted.alarms,
      bubbles: booted.bubbles,
      subconscious: booted.subconscious,
      relayClient: booted.relayClient,
      tunnelManager: booted.tunnelManager,
      desktopReleaseStore: booted.desktopReleaseStore,
      desktopUpdateSync: booted.desktopUpdateSync,
      auditStore: booted.auditStore,
      trafficStore: booted.trafficStore,
      interactionLogStore: booted.interactionLogStore,
      eventCollector: booted.eventCollector,
      workspaceRoot: booted.workspaceRoot,
      adminToken: booted.adminToken,
      resolvedDirs: booted.resolvedDirs,
    })

    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    let closed = false
    const closeRun1 = async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await booted.close()
    }
    cleanups.push(closeRun1)

    // 1. Health, status, profile, and built SPA routes from packages/server/public
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200)
    expect((await fetch(`${baseUrl}/status`)).status).toBe(200)
    expect((await fetch(`${baseUrl}/profile`)).status).toBe(200)
    const rootHtml = await fetch(`${baseUrl}/`)
    expect(rootHtml.status).toBe(200)
    expect(await rootHtml.text()).toContain('<div id="root">')
    expect((await fetch(`${baseUrl}/admin`)).status).toBe(200)

    // 2. Write backup & restore through root route, verify JSON persistence on disk
    const backupDir = path.join(dataDir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const bName = 'emergency_backup_20261127_111111.json'
    writeFileSync(
      path.join(backupDir, bName),
      JSON.stringify({ primary: [{ role: 'user', content: 'persisted across boot' }] }),
      'utf8',
    )
    const restoreRes = await fetch(`${baseUrl}/backups/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: bName, mode: 'full' }),
    })
    expect(restoreRes.status).toBe(200)
    expect((await fetch(`${baseUrl}/backfill_tree`)).status).toBe(200)

    const snapFile = path.join(dataDir, 'memory', 'short_term_snapshot.json')
    expect(readFileSync(snapFile, 'utf8')).toContain('persisted across boot')

    // 3. Shutdown and verify JSON state reloads cleanly on next boot
    await closeRun1()
    const reloaded = new ShortTermMemory(snapFile)
    expect(reloaded.all().some((m) => m.content === 'persisted across boot')).toBe(true)
    reloaded.close()
  })
})
