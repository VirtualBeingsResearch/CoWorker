import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { flushLogging, loadConfig, resetLogging } from '@coworker/core'
import {
  buildInheritedConfig,
  defaultDesktopRegistryDir,
  resolveDesktopRegistryDir,
} from '../src/adminConfigSnapshot.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const DESKTOP_SNAPSHOT = {
  desktop_id: 'desk-1',
  actor_id: 'claude',
  display_name: 'Desk',
  projects: [],
}

describe('Desktop registry directory', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    await flushLogging()
    while (cleanups.length > 0) await cleanups.pop()?.()
    await flushLogging()
    resetLogging()
  })

  it('defaults to the Python layout and honours a configured directory', () => {
    const fallback = path.join('C:/data', 'coworker_desktop', 'registry')
    expect(defaultDesktopRegistryDir('C:/data')).toBe(fallback)
    expect(resolveDesktopRegistryDir({ dataDir: 'C:/data' })).toBe(fallback)
    expect(resolveDesktopRegistryDir({ dataDir: 'C:/data', configured: '   ' })).toBe(fallback)
    expect(resolveDesktopRegistryDir({ dataDir: 'C:/data', configured: 42 })).toBe(fallback)
    // A relative value is taken from the workspace root, as Python takes it from the working directory.
    expect(
      resolveDesktopRegistryDir({
        dataDir: 'C:/data',
        configured: ' custom/reg ',
        workspaceRoot: 'C:/ws',
      }),
    ).toBe(path.resolve('C:/ws', 'custom/reg'))
    expect(
      resolveDesktopRegistryDir({
        dataDir: 'C:/data',
        configured: path.join('C:/elsewhere', 'reg'),
      }),
    ).toBe(path.resolve('C:/elsewhere', 'reg'))
  })

  it('shows the configured value in the admin configuration', () => {
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: 'C:/data' })
    const configured = buildInheritedConfig(config, '', {
      AGENT__DESKTOP_REGISTRY_DIR: 'custom/reg',
    })
    expect((configured['agent'] as Record<string, unknown>)['desktop_registry_dir']).toBe(
      'custom/reg',
    )
    const inherited = buildInheritedConfig(config, '', {})
    expect((inherited['agent'] as Record<string, unknown>)['desktop_registry_dir']).toBe(
      defaultDesktopRegistryDir(config.dataDir),
    )
  })

  it('lets the runtime work in the configured directory', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-desktop-registry-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    const custom = path.join(tmp, 'custom-registry')
    const prevRegistry = process.env['AGENT__DESKTOP_REGISTRY_DIR']
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['AGENT__DESKTOP_REGISTRY_DIR'] = custom
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        AGENT__DESKTOP_REGISTRY_DIR: custom,
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      const booted = await createRuntimeFromConfig(cfg, { onRestartRequested: () => {} })
      try {
        const participantId = 'coworker-desktop:d:claude:x1'
        expect(booted.desktopRegistry.ingestSnapshot(DESKTOP_SNAPSHOT, participantId)).toBe(true)
        expect(existsSync(path.join(custom, 'desk-1', 'claude', 'latest.json'))).toBe(true)
        const detailPath = booted.desktopRegistry.writeDetail('req-1', 'folded prompt text')
        expect(path.resolve(detailPath).startsWith(path.resolve(custom) + path.sep)).toBe(true)
        expect(existsSync(detailPath)).toBe(true)
        // The previously hard-coded `data/desktop` directory is no longer used.
        expect(existsSync(path.join(cfg.dataDir, 'desktop'))).toBe(false)
      } finally {
        await booted.close()
      }
    } finally {
      if (prevRegistry === undefined) delete process.env['AGENT__DESKTOP_REGISTRY_DIR']
      else process.env['AGENT__DESKTOP_REGISTRY_DIR'] = prevRegistry
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })

  it("folds a Desktop prompt into the registry directory of an app that wasn't given one", async () => {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const longDescription = '详情-'.repeat(120)
    const res = await app.request('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer comm-tok' },
      body: JSON.stringify({
        sender_id: 'coworker-desktop:d:claude:x1',
        protocol_version: 1,
        message_id: 'ui-1',
        conversation_id: 'sess-1',
        type: 'desktop.user_input.requested',
        payload: {
          actor_id: 'claude',
          request_id: 'req-ui-1',
          input: {
            questions: [
              {
                question: 'Pick target',
                options: [
                  { label: 'Option A', description: longDescription },
                  { label: 'Option B', description: longDescription },
                ],
              },
            ],
          },
        },
      }),
    })
    expect(res.status).toBe(200)
    const enqueued = harness.runtime.inboxWatcher.getPending()
    expect(enqueued).toHaveLength(1)
    const detailPath = /见文件：(.*?)，可用 read_file/.exec(enqueued[0]!.content)?.[1]
    expect(detailPath, enqueued[0]!.content.slice(0, 400)).toBeTruthy()
    const registryDir = defaultDesktopRegistryDir(harness.config.dataDir)
    expect(path.resolve(detailPath!).startsWith(path.resolve(registryDir) + path.sep)).toBe(true)
    expect(existsSync(detailPath!)).toBe(true)
    expect(existsSync(path.join(harness.config.dataDir, 'desktop'))).toBe(false)
  })
})
