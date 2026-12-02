import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const provRes = await app.request('/api/admin/desktop-updates/providers', {
      headers: adminHeaders,
    })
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
    const trigJson = (await trigRes.json()) as {
      accepted: boolean
      run_id: string
      coalesced: boolean
    }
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
    expect(latestSync['outcome'], `last_error=${String(latestSync['last_error'])}`).toBe(
      'succeeded',
    )
    expect(mockHitCount).toBe(1)
    expect(latestSync['imported_versions']).toEqual(['0.4.0'])

    // Imported draft shows up in /api/desktop-updates/releases, unpublished until manual publish
    const relList = (await (
      await app.request('/api/desktop-updates/releases', { headers: adminHeaders })
    ).json()) as {
      latest_version: string | null
      releases: Array<{ version: string; published: boolean }>
    }
    expect(relList.latest_version).toBeNull()
    expect(relList.releases).toHaveLength(1)
    expect(relList.releases[0]?.version).toBe('0.4.0')
    expect(relList.releases[0]?.published).toBe(false)

    // Draft asset blocked for anonymous, allowed for admin
    expect((await app.request(`/api/desktop-updates/assets/0.4.0/${exeName}`)).status).toBe(404)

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

  it('supports POST/GET/DELETE /api/communicate/register, live desktop statistics, and update push on publish', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-desktop-reg-'))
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

    writeFileSync(
      path.join(tmp, 'admin_config.json'),
      JSON.stringify(
        {
          admin: { token: 'adm-reg-123' },
          api: { communication_token: 'cwct_v1_comm_secret_reg' },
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
    const commHeaders = {
      authorization: 'Bearer cwct_v1_comm_secret_reg',
      'content-type': 'application/json',
    }
    const adminHeaders = { authorization: 'Bearer adm-reg-123', 'content-type': 'application/json' }

    // 1. Validation & auth on POST /api/communicate/register
    const unauth = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-1:alice:cw',
        metadata: { protocol_versions: [1] },
      }),
    })
    expect(unauth.status).toBe(401)

    const badKind = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'web-client',
        client_id: 'c1',
        metadata: { protocol_versions: [1] },
      }),
    })
    expect(badKind.status).toBe(422)

    const badProto = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-1:alice:cw',
        metadata: { protocol_versions: [99] },
      }),
    })
    expect(badProto.status).toBe(422)

    // 2. Register desktop clients (two entries sharing desktop_id 'desk-a', plus 'desk-b' without version)
    const regA1 = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-a:local:cw',
        display_name: 'Desk A Local',
        metadata: {
          protocol_versions: [1],
          desktop_id: 'desk-a',
          desktop_version: '0.2.0',
          capabilities: ['desktop_update_push'],
        },
      }),
    })
    expect(regA1.status).toBe(200)
    const bodyA1 = (await regA1.json()) as {
      registration_id: string
      participant_id: string
      negotiated_protocol_version: number
      active: boolean
    }
    expect(bodyA1.negotiated_protocol_version).toBe(1)
    expect(bodyA1.participant_id).toMatch(/^coworker-desktop:d:local:/)
    expect(bodyA1.active).toBe(false)

    // Persistence check
    const regFile = path.join(tmp, 'communicate_registrations.json')
    expect(existsSync(regFile)).toBe(true)
    expect(readFileSync(regFile, 'utf8')).toContain(bodyA1.participant_id)

    const regA2 = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-a:work:cw',
        display_name: 'Desk A Work',
        metadata: {
          protocol_versions: [1],
          desktop_id: 'desk-a',
          desktop_version: '0.2.0',
          capabilities: ['desktop_update_push'],
        },
      }),
    })
    const bodyA2 = (await regA2.json()) as { registration_id: string; participant_id: string }

    const regB = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'coworker-desktop',
        client_id: 'desk-b:local:cw',
        display_name: 'Desk B',
        metadata: { protocol_versions: [1], desktop_id: 'desk-b' },
      }),
    })
    const bodyB = (await regB.json()) as { registration_id: string; participant_id: string }

    // DSH/Workbench actors register through the same protocol with their own
    // kind and keep the Desktop-style participant ID shape.
    const regDsh = await app.request('/api/communicate/register', {
      method: 'POST',
      headers: commHeaders,
      body: JSON.stringify({
        kind: 'coworker-dsh',
        client_id: 'desk-dsh:dsh:standard',
        display_name: 'DSH Standard',
        metadata: { protocol_versions: [1], desktop_id: 'desk-dsh' },
      }),
    })
    expect(regDsh.status).toBe(200)
    const bodyDsh = (await regDsh.json()) as {
      registration_id: string
      participant_id: string
    }
    expect(bodyDsh.participant_id).toMatch(/^coworker-dsh:d:dsh:/)

    // Connect bodyA1 and bodyB via SSE to simulate live desktops
    const pushedA1: Array<Record<string, unknown>> = []
    const pushedB: Array<Record<string, unknown>> = []
    // Both subscriptions must be accepted: these participants have no live stream yet.
    const unsubA1 = rt.streamHub.registerSse(bodyA1.participant_id, (p) => {
      pushedA1.push(p as unknown as Record<string, unknown>)
    })!
    const unsubB = rt.streamHub.registerSse(bodyB.participant_id, (p) => {
      pushedB.push(p as unknown as Record<string, unknown>)
    })!
    cleanups.push(async () => {
      unsubA1()
      unsubB()
    })

    // GET /api/communicate/register shows active=true for live streams
    const listRes = (await (
      await app.request('/api/communicate/register', { headers: commHeaders })
    ).json()) as { registrations: Array<{ registration_id: string; active: boolean }> }
    const activeMap = new Map(listRes.registrations.map((r) => [r.registration_id, r.active]))
    expect(activeMap.get(bodyA1.registration_id)).toBe(true)
    expect(activeMap.get(bodyA2.registration_id)).toBe(false)
    expect(activeMap.get(bodyB.registration_id)).toBe(true)

    // Deleting an active registration returns 409
    const delActive = await app.request(`/api/communicate/register/${bodyA1.registration_id}`, {
      method: 'DELETE',
      headers: commHeaders,
    })
    expect(delActive.status).toBe(409)

    // Deleting an inactive registration succeeds, missing returns 404
    const delInactive = await app.request(`/api/communicate/register/${bodyA2.registration_id}`, {
      method: 'DELETE',
      headers: commHeaders,
    })
    expect(delInactive.status).toBe(200)
    const delMissing = await app.request('/api/communicate/register/does-not-exist', {
      method: 'DELETE',
      headers: commHeaders,
    })
    expect(delMissing.status).toBe(404)

    // 3. Create & publish 0.3.0 release -> verify real statistics and publish push
    await app.request('/api/desktop-updates/releases', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ version: '0.3.0', notes: 'Release 0.3.0' }),
    })
    const form = new FormData()
    form.set('platform', 'windows-x86_64')
    form.set('kind', 'updater')
    form.set('signature', 'sig-0.3.0')
    form.set(
      'file',
      new File([Buffer.from('updater-bin', 'utf8')], `${PRODUCT_NAME}_0.3.0_x64-setup.exe`),
    )
    const upRes = await app.request('/api/desktop-updates/releases/0.3.0/assets', {
      method: 'POST',
      headers: { authorization: 'Bearer adm-reg-123' },
      body: form,
    })
    expect(upRes.status).toBe(200)

    const pubRes = await app.request('/api/desktop-updates/releases/0.3.0/publish', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ platforms: ['windows-x86_64'] }),
    })
    expect(pubRes.status).toBe(200)
    const pubJson = (await pubRes.json()) as { push: { eligible: number; enqueued: number } }
    expect(pubJson.push).toEqual({ eligible: 1, enqueued: 1 })
    expect(pushedA1).toHaveLength(1)
    expect(pushedA1[0]?.['extra']).toMatchObject({
      operation: 'check_desktop_update',
      published_version: '0.3.0',
    })
    // desk-b did not advertise desktop_update_push capability, so no push sent
    expect(pushedB).toHaveLength(0)

    // Statistics reflect desk-a (v0.2.0, active, outdated) + desk-b (null, active)
    const statsRes = await app.request('/api/desktop-updates/statistics', {
      headers: adminHeaders,
    })
    expect(statsRes.status).toBe(200)
    expect(await statsRes.json()).toEqual({
      latest_version: '0.3.0',
      total_desktops: 2,
      active_desktops: 2,
      outdated_desktops: 1,
      unknown_version_desktops: 1,
      versions: [
        { version: '0.2.0', desktops: 1, active_desktops: 1, outdated: true },
        { version: null, desktops: 1, active_desktops: 1, outdated: null },
      ],
    })
  })
})
