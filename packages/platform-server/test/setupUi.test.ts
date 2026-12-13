/**
 * Verifies standalone `@coworker/platform-server` browser UI initialization:
 * - zero-env startup enters Setup Mode and prints/yields a one-time setup token
 * - invalid token or invalid password is rejected
 * - completing `/setup` writes `platform_config.json`, creates the first `host_role='admin'`
 *   account with a local password, and hot-boots the live host on the same port
 * - subsequent restarts read `platform_config.json` and boot directly into live mode
 * - explicit environment variables always win over persisted config (no Config Drift)
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, platformConfigPath } from '../src/config.js'
import { startPlatformServerWithSetup, type ManagedPlatformServer } from '../src/setup.js'

describe('platform-server browser UI setup (/setup)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!
      await fn().catch(() => undefined)
    }
  })

  it('starts in setup mode with zero env, initializes via /setup, hot-boots live, and honors env overrides on restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'coworker-platform-setup-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    let capturedToken = ''
    let capturedSetupUrl = ''
    const managed: ManagedPlatformServer = await startPlatformServerWithSetup(
      {
        PLATFORM_LISTEN: '127.0.0.1:0',
        PLATFORM_DATA_DIR: dir,
      },
      {
        onSetupToken: (token, url) => {
          capturedToken = token
          capturedSetupUrl = url
        },
      },
    )
    cleanups.push(() => managed.close())

    expect(managed.mode).toBe('setup')
    expect(capturedToken.length).toBeGreaterThanOrEqual(24)
    expect(capturedSetupUrl).toBe(`${managed.url}/setup`)

    // Health reports setup_required; root redirects to /setup; API returns 503.
    const healthBefore = await fetch(`${managed.url}/platform/health`)
    expect(healthBefore.status).toBe(200)
    expect(await healthBefore.json()).toEqual({ status: 'setup_required' })

    const rootRes = await fetch(`${managed.url}/`, { redirect: 'manual' })
    expect(rootRes.status).toBe(302)
    expect(rootRes.headers.get('location')).toBe('/setup')

    const apiBefore = await fetch(`${managed.url}/platform/v1/me`)
    expect(apiBefore.status).toBe(503)

    const setupPage = await fetch(capturedSetupUrl)
    expect(setupPage.status).toBe(200)
    expect(await setupPage.text()).toContain('name="setup_token"')

    // Reject wrong setup token
    const badTokenRes = await fetch(capturedSetupUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin: managed.url,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        setup_token: 'wrong-token',
        public_url: managed.url,
        admin_handle: 'founder',
        admin_display_name: 'Founder',
        admin_password: 'founder-strong-password',
        admin_password_confirm: 'founder-strong-password',
      }).toString(),
    })
    expect(badTokenRes.status).toBe(400)
    expect(managed.mode).toBe('setup')

    // Submit valid setup form
    const okRes = await fetch(capturedSetupUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin: managed.url,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        setup_token: capturedToken,
        public_url: managed.url,
        host_domain: 'team-setup.test',
        admin_handle: 'founder',
        admin_display_name: 'Founder Admin',
        admin_password: 'founder-strong-password',
        admin_password_confirm: 'founder-strong-password',
        signup: 'closed',
      }).toString(),
    })
    expect(okRes.status).toBe(303)
    expect(okRes.headers.get('location')).toMatch(/^\/oauth\/handoff\//)
    expect(managed.mode).toBe('live')

    // Live platform responds immediately on the same port
    const healthAfter = await fetch(`${managed.url}/platform/health`)
    expect(healthAfter.status).toBe(200)
    expect(await healthAfter.json()).toEqual({ status: 'ok', storage: { dialect: 'sqlite' } })

    const live = managed.liveServer()!
    expect(live).not.toBeNull()
    const verified = await live.platform.accounts.verifyLocalPassword(
      'founder',
      'team-setup.test',
      'founder-strong-password',
    )
    expect(verified?.host_role).toBe('admin')

    // Persisted config file exists with sealing_secret and initialized_at
    const saved = JSON.parse(await readFile(platformConfigPath(dir), 'utf8')) as Record<
      string,
      unknown
    >
    expect(typeof saved['sealing_secret']).toBe('string')
    expect(typeof saved['initialized_at']).toBe('string')
    expect(saved['signup']).toBe('closed')

    await managed.close()

    // Restart with zero env vars -> boots directly in live mode from platform_config.json!
    const restarted = await startPlatformServerWithSetup({
      PLATFORM_LISTEN: '127.0.0.1:0',
      PLATFORM_DATA_DIR: dir,
      // Explicit env override must win over saved signup='closed' (no Config Drift!)
      PLATFORM_SIGNUP: 'open',
    })
    cleanups.push(() => restarted.close())
    expect(restarted.mode).toBe('live')
    expect(restarted.liveServer()!.config.signup).toBe('open')
    expect(restarted.liveServer()!.config.hostDomain).toBe('team-setup.test')
    const persistedAdmin = await restarted
      .liveServer()!
      .platform.accounts.verifyLocalPassword(
        'founder',
        'team-setup.test',
        'founder-strong-password',
      )
    expect(persistedAdmin?.host_role).toBe('admin')
  })

  it('fails closed on malformed explicit env vars instead of entering setup mode', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'coworker-platform-setup-bad-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    await expect(
      startPlatformServerWithSetup({
        PLATFORM_LISTEN: '127.0.0.1:0',
        PLATFORM_DATA_DIR: dir,
        PLATFORM_DATABASE_URL: 'not-a-postgres-url',
      }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})
