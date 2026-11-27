import { existsSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { buildEffectiveConfig } from '../src/adminConfigSnapshot.js'
import { createHarness, mountApp, waitFor } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('admin pause and resume persistence', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(noProviders = false) {
    const harness = await createHarness({ adminToken: 'adm-tok', noProviders })
    cleanups.push(async () => {
      await harness.runtime.stopLoop().catch(() => {})
      await harness.close()
    })
    const app = mountApp(harness)
    const post = (pathname: string) => app.request(pathname, { method: 'POST', headers: ADMIN })
    const savedPaused = (): unknown => {
      const file = harness.config.admin.configFile
      if (!existsSync(file)) return undefined
      const overrides = JSON.parse(readFileSync(file, 'utf8')) as {
        agent?: { paused?: unknown }
      }
      return overrides.agent?.paused
    }
    return { harness, app, post, savedPaused }
  }

  it('persists agent.paused so the choice survives a restart', async () => {
    const { harness, post, savedPaused } = await boot()

    const paused = await post('/api/admin/pause')
    expect(paused.status).toBe(200)
    expect(await paused.json()).toEqual({ paused: true })
    expect(harness.runtime.state.paused).toBe(true)
    expect(savedPaused()).toBe(true)
    // The next process start resolves `agent.paused` from the saved override.
    expect(
      (buildEffectiveConfig(harness.config, '').effective['agent'] as { paused?: unknown }).paused,
    ).toBe(true)

    const resumed = await post('/api/admin/resume')
    expect(resumed.status).toBe(200)
    expect(await resumed.json()).toEqual({ resumed: false })
    expect(harness.runtime.state.paused).toBe(false)
    expect(savedPaused()).not.toBe(true)
    expect(
      (buildEffectiveConfig(harness.config, '').effective['agent'] as { paused?: unknown }).paused,
    ).toBe(false)
  })

  it('is idempotent and only writes the override on an actual state change', async () => {
    const { post, savedPaused } = await boot()
    expect((await post('/api/admin/pause')).status).toBe(200)
    expect((await post('/api/admin/pause')).status).toBe(200)
    expect(savedPaused()).toBe(true)
    expect((await post('/api/admin/resume')).status).toBe(200)
    expect(await (await post('/api/admin/resume')).json()).toEqual({ resumed: false })
    expect(savedPaused()).not.toBe(true)
  })

  it('reports resumed=true when the call wakes a loop parked in a pause rest', async () => {
    const { harness, post } = await boot()
    harness.runtime.state.idle_sleep_seconds = 60
    harness.runtime.startLoop()
    expect(await waitFor(() => harness.runtime.state.is_sleeping, 5_000)).toBe(true)

    // Not paused yet: resuming only wakes the idle rest, without touching config.
    const idle = await post('/api/admin/resume')
    expect(await idle.json()).toEqual({ resumed: true })
    expect(await waitFor(() => harness.runtime.state.is_sleeping, 5_000)).toBe(true)

    expect((await post('/api/admin/pause')).status).toBe(200)
    expect(
      await waitFor(() => harness.runtime.state.paused && harness.runtime.state.is_sleeping, 5_000),
    ).toBe(true)
    const fromPause = await post('/api/admin/resume')
    expect(await fromPause.json()).toEqual({ resumed: true })
    expect(harness.runtime.state.paused).toBe(false)
  })

  it('propagates a configuration rejection instead of pausing the loop', async () => {
    const { harness, app, post } = await boot(true)
    // A restart-worthy change leaves a restart pending on an instance without a model.
    const changed = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN,
      body: JSON.stringify({ changes: { api: { host: '0.0.0.0' } } }),
    })
    expect(changed.status).toBe(200)

    const refused = await post('/api/admin/pause')
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { detail: string }).detail).toBe(
      tr('api.admin.already_initialized'),
    )
    expect(harness.runtime.state.paused).toBe(false)
  })
})
