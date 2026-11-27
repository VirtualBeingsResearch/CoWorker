import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import { createApp, createRuntimeFromConfig, PRODUCT_NAME } from '../src/index.js'

describe('Desktop updates, upstream sync, and hot-reload parity', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('loads GitHub sync upstream from admin_config.json, supports hot-reload via PATCH /api/admin/config, manual releases/assets/publish/feed, and end-to-end GitHub sync', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-desktop-updates-'))
    const prevMockEnv = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    cleanups.push(async () => {
      if (prevMockEnv === undefined) {
        delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      } else {
        process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMockEnv
      }
      rmSync(tmp, { recursive: true, force: true })
    })

    // Start local mock GitHub Releases server
    const version = '0.4.0'
    const exeName = `${PRODUCT_NAME}_${version}_x64-setup.exe`
    const sigName = `${PRODUCT_NAME}_${version}_x64-setup.exe.sig`
    const exeBytes = Buffer.from('MZ-dummy-installer-binary-content', 'utf8')
    const sigBytes = Buffer.from('minisign-signature-payload', 'utf8')
    const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')
    const checksumsText = `${sha256(exeBytes)}  ${exeName}\n${sha256(sigBytes)}  ${sigName}\n`
    const checksumBytes = Buffer.from(checksumsText, 'utf8')

    let mockHitCount = 0
    const mockGitHub = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0]!
      if (urlPath === '/repos/VirtualBeingsResearch/CoWorker/releases') {
        mockHitCount += 1
        res.writeHead(200, {
          'content-type': 'application/json',
          etag: '"gh-etag-v1"',
          'x-ratelimit-limit': '60',
          'x-ratelimit-remaining': '59',
        })
        res.end(
          JSON.stringify([
            {
              id: 1001,
              tag_name: `v${version}`,
              name: `v${version}`,
              body: 'Upstream changelog notes',
              draft: false,
              prerelease: false,
              published_at: '2026-11-27T08:00:00Z',
              html_url: 'https://github.com/VirtualBeingsResearch/CoWorker/releases/tag/v0.4.0',
              assets: [
                {
                  id: 201,
                  name: 'SHA256SUMS.txt',
                  size: checksumBytes.byteLength,
                  digest: `sha256:${sha256(checksumBytes)}`,
                },
                {
                  id: 202,
                  name: exeName,
                  size: exeBytes.byteLength,
                  digest: `sha256:${sha256(exeBytes)}`,
                },
                {
                  id: 203,
                  name: sigName,
                  size: sigBytes.byteLength,
                  digest: `sha256:${sha256(sigBytes)}`,
                },
              ],
            },
          ]),
        )
        return
      }
      if (urlPath === '/repos/VirtualBeingsResearch/CoWorker/releases/assets/201') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(checksumBytes)
        return
      }
      if (urlPath === '/repos/VirtualBeingsResearch/CoWorker/releases/assets/202') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(exeBytes)
        return
      }
      if (urlPath === '/repos/VirtualBeingsResearch/CoWorker/releases/assets/203') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(sigBytes)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => mockGitHub.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockGitHub.close(() => resolve())
        }),
    )
    const ghPort = (mockGitHub.address() as { port: number }).port
    const mockGhBase = `http://127.0.0.1:${ghPort}`

    // Seed admin_config.json with initial GitHub upstream matching real UI config
    const sourceId = 'adbf7086-422d-48a0-8007-2a192b751d97'
    writeFileSync(
      path.join(tmp, 'admin_config.json'),
      JSON.stringify(
        {
          admin: { token: 'adm-secret-123' },
          desktop_updates: {
            sync_sources: [
              {
                id: sourceId,
                name: 'GitHub 上游',
                type: 'github',
                api_base_url: 'https://api.github.com',
                repository: 'VirtualBeingsResearch/CoWorker',
                include_drafts: false,
                include_prereleases: false,
                auto_publish: false,
              },
            ],
            sync_active_source: sourceId,
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const cfg = loadConfig({
      COWORKER_DATA_DIR: tmp,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
    })
    const rt = await createRuntimeFromConfig(cfg)
    cleanups.push(async () => {
      await rt.close()
    })

    const app = createApp({
      config: cfg,
      inheritedConfig: rt.inheritedConfig,
      runtime: rt.runtime,
      tokens: rt.tokens,
      streamHub: rt.streamHub,
      adminToken: rt.adminToken,
      desktopReleaseStore: rt.desktopReleaseStore,
      desktopUpdateSync: rt.desktopUpdateSync,
    })
    const adminHeaders = { authorization: 'Bearer adm-secret-123' }

    // 1. /api/admin/desktop-updates/providers & /sync reflect configured upstream immediately
    const provRes = await app.request('/api/admin/desktop-updates/providers', { headers: adminHeaders })
    expect(provRes.status).toBe(200)
    const provJson = (await provRes.json()) as { providers: Array<{ type: string; label: string }> }
    expect(provJson.providers.map((p) => p.type)).toEqual(['github', 'coworker'])

    const syncRes = await app.request('/api/admin/desktop-updates/sync', { headers: adminHeaders })
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as {
      enabled: boolean
      ready: boolean
      readiness: string
      active_source: string | null
      active_source_name: string
      active_source_type: string
      source: { source_id: string; name: string; provider: string; target: string } | null
    }
    expect(syncJson.enabled).toBe(true)
    expect(syncJson.ready).toBe(true)
    expect(syncJson.readiness).toBe('ready')
    expect(syncJson.active_source).toBe(sourceId)
    expect(syncJson.active_source_name).toBe('GitHub 上游')
    expect(syncJson.active_source_type).toBe('github')
    expect(syncJson.source).toMatchObject({
      source_id: sourceId,
      name: 'GitHub 上游',
      provider: 'github',
      target: 'VirtualBeingsResearch/CoWorker',
    })

    // 2. Hot-reload source api_base_url + feed_token via PATCH /api/admin/config without restart
    const patchRes = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          desktop_updates: {
            feed_token: 'feed-secret-xyz',
            sync_sources: [
              {
                id: sourceId,
                name: '本地 Mock 上游',
                type: 'github',
                api_base_url: mockGhBase,
                repository: 'VirtualBeingsResearch/CoWorker',
                include_drafts: false,
                include_prereleases: false,
                auto_publish: false,
              },
            ],
            sync_active_source: sourceId,
          },
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    const patchJson = (await patchRes.json()) as { pending_restart: boolean; applied_now: string[] }
    expect(patchJson.pending_restart).toBe(false)
    expect(patchJson.applied_now).toContain('desktop_updates')

    // 3. Trigger POST /api/admin/desktop-updates/sync and wait for imported draft release
    const trigRes = await app.request('/api/admin/desktop-updates/sync', {
      method: 'POST',
      headers: adminHeaders,
    })
    expect(trigRes.status).toBe(202)
    const trigJson = (await trigRes.json()) as { accepted: boolean; run_id: string; coalesced: boolean }
    expect(trigJson.accepted).toBe(true)
    expect(trigJson.run_id).toBeTruthy()
    expect(trigJson.coalesced).toBe(false)

    let latestSync: Record<string, unknown> = {}
    for (let i = 0; i < 60; i += 1) {
      const poll = await app.request('/api/admin/desktop-updates/sync', { headers: adminHeaders })
      latestSync = (await poll.json()) as Record<string, unknown>
      if (latestSync['outcome'] !== 'running') break
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(latestSync['outcome'], `last_error=${String(latestSync['last_error'])}`).toBe('succeeded')
    expect(mockHitCount).toBe(1)
    expect(latestSync['imported_versions']).toEqual(['0.4.0'])

    // Imported draft shows up in /api/desktop-updates/releases, unpublished until manual publish
    const relList = (await (
      await app.request('/api/desktop-updates/releases', { headers: adminHeaders })
    ).json()) as { latest_version: string | null; releases: Array<{ version: string; published: boolean }> }
    expect(relList.latest_version).toBeNull()
    expect(relList.releases).toHaveLength(1)
    expect(relList.releases[0]?.version).toBe('0.4.0')
    expect(relList.releases[0]?.published).toBe(false)

    // Draft asset blocked for anonymous, allowed for admin
    expect(
      (await app.request(`/api/desktop-updates/assets/0.4.0/${exeName}`)).status,
    ).toBe(404)

    // Publish 0.4.0 -> latest.json updated, updater + asset + feed work
    const pubRes = await app.request('/api/desktop-updates/releases/0.4.0/publish', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platforms: ['windows-x86_64'] }),
    })
    expect(pubRes.status).toBe(200)

    const updRes = await app.request('/api/desktop-updates/windows/x86_64/0.3.0')
    expect(updRes.status).toBe(200)
    const updJson = (await updRes.json()) as { version: string; url: string; signature: string }
    expect(updJson.version).toBe('0.4.0')
    expect(updJson.url).toContain(`/api/desktop-updates/assets/0.4.0/${exeName}`)
    expect(updJson.signature).toBe('minisign-signature-payload')

    expect((await app.request('/api/desktop-updates/windows/x86_64/0.4.0')).status).toBe(204)

    const assetDl = await app.request(`/api/desktop-updates/assets/0.4.0/${exeName}`)
    expect(assetDl.status).toBe(200)
    expect(Buffer.from(await assetDl.arrayBuffer())).toEqual(exeBytes)

    // Feed v1 with ETag & feed token
    expect((await app.request('/api/desktop-updates/feed/v1/releases')).status).toBe(401)
    const feedRes = await app.request('/api/desktop-updates/feed/v1/releases', {
      headers: { authorization: 'Bearer feed-secret-xyz' },
    })
    expect(feedRes.status).toBe(200)
    const feedEtag = feedRes.headers.get('etag')!
    expect(feedEtag).toBeTruthy()
    const feedNotMod = await app.request('/api/desktop-updates/feed/v1/releases', {
      headers: { authorization: 'Bearer feed-secret-xyz', 'if-none-match': feedEtag },
    })
    expect(feedNotMod.status).toBe(304)

    // Manual draft creation + duplicate 409 check
    const manualRes = await app.request('/api/desktop-updates/releases', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.5.0', notes: 'Manual draft' }),
    })
    expect(manualRes.status).toBe(200)
    const dupRes = await app.request('/api/desktop-updates/releases', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ version: '0.5.0', notes: 'Dup' }),
    })
    expect(dupRes.status).toBe(409)
  })
})
