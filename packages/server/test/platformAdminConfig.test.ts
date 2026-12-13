/**
 * Verifies Coworker `/admin` collaboration platform configuration:
 * - secret redaction for `platform.database_url` and `platform.bootstrap_token`
 * - auto-generation of `platform.bootstrap_token` when enabling without external OAuth
 * - fail-closed 422 pre-validation (invalid URL/storage, `stateCarriedAway` lock)
 * - `/api/admin/platform/status` and `/api/admin/platform/bootstrap-handoff`
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import {
  AdminConfigError,
  buildAdminConfigSnapshot,
  prepareAdminConfigPatch,
} from '../src/adminConfigSnapshot.js'
import { createAdminRouter } from '../src/adminRoutes.js'

function fakeRuntime() {
  return {
    brain: { listProviders: () => [{ name: 'test' }], getProvider: () => undefined },
    state: {
      setup_mode: false,
      restart_requested: false,
      current_provider: 'test',
      current_model: 'm',
    },
    memory: { storeName: 'file', embedderName: 'none' },
    shortTerm: { listTreeNodes: () => [], backfillProgress: {} },
  } as unknown as Parameters<typeof prepareAdminConfigPatch>[1]
}

describe('admin platform configuration and routes', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  async function makeConfig() {
    const dir = await mkdtemp(path.join(tmpdir(), 'coworker-admin-platform-'))
    dirs.push(dir)
    const config = loadConfig({
      ADMIN__CONFIG_FILE: path.join(dir, 'admin_config.json'),
      ADMIN__TOKEN: 'test-admin-token-1234567890',
    })
    config.dataDir = dir
    return config
  }

  it('auto-generates bootstrap_token when enabling platform without OAuth and redacts secrets', async () => {
    const config = await makeConfig()
    const prepared = await prepareAdminConfigPatch(
      config,
      fakeRuntime(),
      { changes: { platform: { enabled: true, public_url: 'https://team.example.com' } } },
      { pendingRestart: false },
    )
    const plat = prepared.desiredEffective['platform'] as Record<string, unknown>
    expect(plat['enabled']).toBe(true)
    expect(typeof plat['bootstrap_token']).toBe('string')
    expect((plat['bootstrap_token'] as string).length).toBeGreaterThanOrEqual(32)
    expect(prepared.changedPaths.has('platform.enabled')).toBe(true)

    // Snapshot redacts bootstrap_token and database_url
    config.platform.bootstrapToken = 'secret-bootstrap-token-that-is-over-32-chars'
    config.platform.databaseUrl = 'postgres://user:pass@localhost:5432/db'
    const snap = buildAdminConfigSnapshot(config, fakeRuntime(), 'test-admin-token-1234567890', {
      pendingRestart: false,
    })
    const snapPlat = (snap['config'] as Record<string, Record<string, unknown>>)['platform']!
    expect(snapPlat['bootstrap_token']).toBe('')
    expect(snapPlat['database_url']).toBe('')
    const secrets = snap['secret_status'] as Record<string, { configured: boolean; last4: string }>
    expect(secrets['platform.bootstrap_token']?.configured).toBe(true)
    expect(secrets['platform.database_url']?.configured).toBe(true)
  })

  it('rejects invalid platform settings and protects stateCarriedAway migrations with 422', async () => {
    const config = await makeConfig()

    await expect(
      prepareAdminConfigPatch(
        config,
        fakeRuntime(),
        { changes: { platform: { enabled: true, public_url: 'not-a-url' } } },
        { pendingRestart: false },
      ),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      prepareAdminConfigPatch(
        config,
        fakeRuntime(),
        { changes: { platform: { enabled: true, storage: 'postgres' } } },
        { pendingRestart: false },
      ),
    ).rejects.toBeInstanceOf(AdminConfigError)

    // Simulate state migrated to PostgreSQL (`im/im.sqlite.before-postgres` present)
    await mkdir(path.join(config.dataDir, 'im'), { recursive: true })
    await writeFile(path.join(config.dataDir, 'im', 'im.sqlite.before-postgres'), 'migrated')

    await expect(
      prepareAdminConfigPatch(
        config,
        fakeRuntime(),
        { changes: { platform: { enabled: false } } },
        { pendingRestart: false },
      ),
    ).rejects.toMatchObject({ status: 422 })

    await expect(
      prepareAdminConfigPatch(
        config,
        fakeRuntime(),
        {
          changes: { platform: { enabled: true, storage: 'sqlite' } },
        },
        { pendingRestart: false },
      ),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('serves /platform/status and /platform/bootstrap-handoff with proper guards', async () => {
    const config = await makeConfig()
    let bootstrapped = false
    const app = createAdminRouter({
      config,
      runtime: fakeRuntime(),
      tokens: {} as never,
      adminToken: 'test-admin-token-1234567890',
      streamHub: { connectedParticipants: () => [] } as never,
      platformPortal: { enabled: true, web_ui_available: true, url: '/platform-ui/' },
      platformAdmin: {
        getSummary: async () => ({
          account_count: bootstrapped ? 2 : 1,
          human_account_count: bootstrapped ? 1 : 0,
          bootstrapped,
          space_count: 1,
          storage: 'sqlite',
          origin: 'http://127.0.0.1:8000',
          host_domain: '127.0.0.1',
          web_ui_available: true,
        }),
        issueBootstrapHandoff: () => 'nonce-xyz-123',
      },
    })

    const headers = { authorization: 'Bearer test-admin-token-1234567890' }
    const statusRes = await app.request('/platform/status', { headers })
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as Record<string, unknown>
    expect(statusJson['running']).toBe(true)
    expect(statusJson['bootstrapped']).toBe(false)
    expect(statusJson['account_count']).toBe(1)

    const handoffRes = await app.request('/platform/bootstrap-handoff', {
      method: 'POST',
      headers,
    })
    expect(handoffRes.status).toBe(200)
    expect(await handoffRes.json()).toEqual({ url: '/oauth/handoff/nonce-xyz-123' })

    // Once bootstrapped, bootstrap-handoff is refused with 409
    bootstrapped = true
    const refused = await app.request('/platform/bootstrap-handoff', {
      method: 'POST',
      headers,
    })
    expect(refused.status).toBe(409)
  })
})
