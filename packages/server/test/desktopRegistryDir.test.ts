import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import { buildInheritedConfig, defaultWorkbenchDetailDir } from '../src/adminConfigSnapshot.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

describe('Workbench detail directory', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('resolves to <dataDir>/workbench with details under <dataDir>/workbench/detail', () => {
    const base = defaultWorkbenchDetailDir('C:/data')
    expect(base).toBe(path.join('C:/data', 'workbench'))
    expect(
      path.join(base, 'detail', 'request-1.txt').startsWith(path.resolve(base) + path.sep),
    ).toBe(true)
  })

  it('no longer exposes a desktop_registry_dir configuration knob', () => {
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: 'C:/data' })
    const inherited = buildInheritedConfig(config, '', {
      AGENT__DESKTOP_REGISTRY_DIR: 'custom/reg',
    })
    const agent = inherited['agent'] as Record<string, unknown>
    expect(agent['desktop_registry_dir']).toBeUndefined()
    expect(agent['inbox_dir']).toBeTruthy()
    expect(agent['bubble_handoff_transparency_participant_matches']).toContain('coworker-dsh:*')
    expect(
      (agent['bubble_handoff_transparency_participant_matches'] as string[]).some((rule) =>
        String(rule).startsWith('coworker-desktop'),
      ),
    ).toBe(false)
  })

  it('boots the runtime with a workbench detail store under the data directory', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-workbench-detail-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      const booted = await createRuntimeFromConfig(cfg, { onRestartRequested: () => {} })
      try {
        const detailPath = booted.desktopDispatcher.detailStore.detailPath('req-1')
        const workbenchDir = defaultWorkbenchDetailDir(cfg.dataDir)
        expect(path.resolve(detailPath).startsWith(path.resolve(workbenchDir) + path.sep)).toBe(
          true,
        )
        expect(path.basename(path.dirname(detailPath))).toBe('detail')
        booted.desktopDispatcher.detailStore.writeDetail('req-1', 'folded prompt text')
        expect(existsSync(detailPath)).toBe(true)
        // The retired registry layout is never created.
        expect(existsSync(path.join(cfg.dataDir, 'coworker_desktop'))).toBe(false)
      } finally {
        await booted.close()
      }
    } finally {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })

  it('folds a Workbench prompt under <dataDir>/workbench/detail for an app without a dispatcher', async () => {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const longDescription = '详情-'.repeat(120)
    const res = await app.request('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer comm-tok' },
      body: JSON.stringify({
        sender_id: 'coworker-dsh:d:standard:x1',
        protocol_version: 1,
        message_id: 'ui-1',
        conversation_id: 'sess-1',
        type: 'desktop.user_input.requested',
        payload: {
          actor_id: 'dsh:standard',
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
    const workbenchDir = defaultWorkbenchDetailDir(harness.config.dataDir)
    expect(path.resolve(detailPath!).startsWith(path.resolve(workbenchDir) + path.sep)).toBe(true)
    expect(path.basename(path.dirname(detailPath!))).toBe('detail')
    expect(existsSync(detailPath!)).toBe(true)
    expect(existsSync(path.join(harness.config.dataDir, 'coworker_desktop'))).toBe(false)
  })
})
