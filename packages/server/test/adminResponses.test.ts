import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BubbleManager } from '@coworker/core'
import type { RelayClient } from '@coworker/plugin-net-relay'
import { TunnelError, type TunnelManager } from '@coworker/plugin-net-tunnel'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { createServerProvider, ServerPluginDispatchers } from '../src/plugins/index.js'
import { NET_RELAY_PLUGIN_ID, createNetRelayPlugin } from '@coworker/plugin-net-relay'
import { NET_TUNNEL_PLUGIN_ID, createNetTunnelPlugin, trTunnel } from '@coworker/plugin-net-tunnel'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp, type Harness } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }
const BACKUP_NAME = 'emergency_backup_20261126_120000.json'

describe('admin response shapes and status codes', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  /** Boots the net plugins against injected fakes (the routes are plugin-owned now). */
  async function bootNet(
    harness: Harness,
    fakes: { relay?: RelayClient; tunnel?: TunnelManager },
  ): Promise<{ pluginHost: CoworkerPluginHost; pluginDispatchers: ServerPluginDispatchers }> {
    const pluginHost = new CoworkerPluginHost({})
    const dispatchers = new ServerPluginDispatchers({
      adminReservedOwners: [
        { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
        { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
      ],
    })
    pluginHost.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.config.dataDir,
        workspaceRoot: harness.config.dataDir,
        serverInfo: {
          identityName: () => 'test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )
    if (fakes.relay !== undefined) {
      pluginHost.register(
        createNetRelayPlugin({
          config: harness.config,
          tokens: harness.tokens,
          createRelayClient: () => fakes.relay!,
        }),
      )
    }
    if (fakes.tunnel !== undefined) {
      pluginHost.register(
        createNetTunnelPlugin({
          config: harness.config,
          port: 0,
          dataDir: harness.config.dataDir,
          isCommunicationTokenExplicit: () => harness.tokens.isExplicit,
          isSetupComplete: () => !harness.runtime.state.setup_mode,
          createTunnelManager: () => fakes.tunnel!,
        }),
      )
    }
    await pluginHost.start()
    return { pluginHost, pluginDispatchers: dispatchers }
  }

  async function boot(
    extra: Partial<Parameters<typeof mountApp>[1]> = {},
    harnessExtra: Parameters<typeof createHarness>[0] = {},
  ) {
    const harness = await createHarness({ adminToken: 'adm-tok', ...harnessExtra })
    cleanups.push(() => harness.close())
    const app = mountApp(harness, extra)
    const post = (pathname: string, body?: unknown) =>
      app.request(pathname, {
        method: 'POST',
        headers: ADMIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const detail = async (res: Response) =>
      String(((await res.json()) as { detail: unknown }).detail)
    return { harness, app, post, detail }
  }

  function seedBackup(harness: Harness): void {
    const dir = path.join(harness.config.dataDir, 'backups')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, BACKUP_NAME),
      JSON.stringify({
        primary: [
          { role: 'user', content: 'restored message', timestamp: '2026-11-26T12:00:00.000Z' },
        ],
      }),
      'utf8',
    )
  }

  describe('POST /api/admin/backups/restore', () => {
    it('rejects an unknown mode with 422 instead of running a full restore', async () => {
      const { harness, post, detail } = await boot()
      harness.identity.update({ name: 'Lumen' })
      seedBackup(harness)

      const badMode = await post('/api/admin/backups/restore', {
        filename: BACKUP_NAME,
        mode: 'partial',
      })
      expect(badMode.status).toBe(422)
      expect(await detail(badMode)).toBe(tr('api.admin.backup_restore_invalid'))

      const missingFilename = await post('/api/admin/backups/restore', { mode: 'full' })
      expect(missingFilename.status).toBe(422)

      // Validation comes first, then the confirmation, then the backup file itself.
      const noConfirmation = await post('/api/admin/backups/restore', {
        filename: 'emergency_backup_20990101_000000.json',
      })
      expect(noConfirmation.status).toBe(400)

      const missingFile = await post('/api/admin/backups/restore', {
        filename: 'emergency_backup_20990101_000000.json',
        confirm_name: 'Lumen',
      })
      expect(missingFile.status).toBe(404)
      expect(await detail(missingFile)).toBe(tr('api.backup.missing'))

      const traversal = await post('/api/admin/backups/restore', {
        filename: '../emergency_backup_x.json',
        confirm_name: 'Lumen',
      })
      expect(traversal.status).toBe(400)
      expect(await detail(traversal)).toBe(tr('api.backup.invalid_filename'))

      // Nothing above changed the conversation.
      expect(harness.runtime.shortTerm.all()).toEqual([])
    })

    it('answers a full restore with the Python response and requires the confirmation name', async () => {
      const { harness, post } = await boot()
      harness.identity.update({ name: 'Lumen' })
      seedBackup(harness)

      const refused = await post('/api/admin/backups/restore', {
        filename: BACKUP_NAME,
        mode: 'full',
        confirm_name: 'Nova',
      })
      expect(refused.status).toBe(400)
      expect(harness.runtime.shortTerm.all()).toEqual([])

      const restored = await post('/api/admin/backups/restore', {
        filename: BACKUP_NAME,
        mode: 'full',
        confirm_name: 'Lumen',
      })
      expect(restored.status).toBe(200)
      expect(await restored.json()).toEqual({
        status: 'restored',
        mode: 'full',
        message_count: 1,
        removed_dangling: 0,
      })
      expect(harness.runtime.shortTerm.all().map((m) => m.content)).toEqual(['restored message'])
      const notices = harness.runtime.inboxWatcher.getPending()
      expect(notices.map((n) => n.content)).toEqual([
        tr('notification.backup_full', { name: BACKUP_NAME, count: 1 }),
      ])
    })

    it('answers a summarize restore with the summary and needs no confirmation', async () => {
      const { harness, post } = await boot()
      seedBackup(harness)

      const res = await post('/api/admin/backups/restore', {
        filename: BACKUP_NAME,
        mode: 'summarize',
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        status: string
        mode: string
        message_count: number
        summary: string
      }
      expect(body).toEqual({
        status: 'restored',
        mode: 'summarize',
        message_count: 1,
        summary: 'ok',
      })
      // A summary is absorbed by the agent; the primary context is left alone.
      expect(harness.runtime.shortTerm.all()).toEqual([])
      const notice = harness.runtime.inboxWatcher.getPending()[0]!
      expect(notice.content).toBe(
        tr('notification.backup_summary', { name: BACKUP_NAME, count: 1, summary: 'ok' }),
      )
    })
  })

  describe('POST /api/admin/bubbles/:id/cancel', () => {
    async function withBubbles() {
      const bubbles = new BubbleManager()
      const booted = await boot({ bubbles })
      const running = bubbles.store.create({ goal: 'running job', forkedContext: [], maxCycles: 2 })
      if (typeof running === 'string') throw new Error(running)
      const finished = bubbles.store.create({
        goal: 'finished job',
        forkedContext: [],
        maxCycles: 2,
      })
      if (typeof finished === 'string') throw new Error(finished)
      bubbles.cancel(finished.id)
      return { ...booted, bubbles, running, finished }
    }

    it('answers 404 for an unknown bubble and 409 for one that already finished', async () => {
      const { post, detail, finished } = await withBubbles()

      const unknown = await post('/api/admin/bubbles/bbl_does_not_exist/cancel')
      expect(unknown.status).toBe(404)
      expect(await detail(unknown)).toBe(tr('api.admin.bubble_missing'))

      const alreadyDone = await post(`/api/admin/bubbles/${finished.id}/cancel`)
      expect(alreadyDone.status).toBe(409)
      expect(await detail(alreadyDone)).toBe(tr('api.admin.bubble_finished'))
    })

    it('cancels a running bubble and returns its record', async () => {
      const { post, running } = await withBubbles()
      const res = await post(`/api/admin/bubbles/${running.id}/cancel`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { id: string; status: string }
      expect(body.id).toBe(running.id)
      expect(body.status).toBe('cancelled')
      // A second call now reports the conflict instead of a silent success.
      expect((await post(`/api/admin/bubbles/${running.id}/cancel`)).status).toBe(409)
    })

    it('ranks waiting bubbles with running ones and cancels them like active bubbles', async () => {
      const { app, post, bubbles, running } = await withBubbles()
      const waiting = bubbles.store.create({
        goal: 'waiting for input',
        forkedContext: [],
        maxCycles: 2,
      })
      if (typeof waiting === 'string') throw new Error(waiting)
      waiting.status = 'waiting'

      const res = await app.request('/api/admin/bubbles', { headers: ADMIN })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        bubbles: Array<Record<string, unknown>>
      }
      const ids = body.bubbles.map((bubble) => String(bubble['id']))
      expect(ids.slice(0, 2)).toEqual(expect.arrayContaining([running.id, waiting.id]))
      expect(body.bubbles.find((bubble) => bubble['id'] === waiting.id)?.['status']).toBe('waiting')

      const cancelled = await post(`/api/admin/bubbles/${waiting.id}/cancel`)
      expect(cancelled.status).toBe(200)
      expect(((await cancelled.json()) as { status: string }).status).toBe('cancelled')
    })

    it('exposes per-bubble token usage and live activity on the bubbles API', async () => {
      const { app, running } = await withBubbles()
      running.token_usage = {
        input_tokens: 12,
        output_tokens: 6,
        cached_tokens: 4,
        reasoning_tokens: 2,
      }
      running.activity = 'thinking'
      running.last_activity = 'tool:read_file'

      const res = await app.request('/api/admin/bubbles', { headers: ADMIN })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        bubbles: Array<Record<string, unknown>>
      }
      const item = body.bubbles.find((bubble) => bubble['id'] === running.id)!
      expect(item['token_usage']).toEqual({
        input_tokens: 12,
        output_tokens: 6,
        cached_tokens: 4,
        reasoning_tokens: 2,
      })
      expect(item['activity']).toBe('thinking')
      expect(item['last_activity']).toBe('tool:read_file')
      expect(item['fresh_start']).toBe(false)
    })

    it('exposes context assembly and structured artifacts on the bubbles API', async () => {
      const { app, running } = await withBubbles()
      running.context_mode = 'participant'
      running.context_files = ['notes.md']
      running.output_schema = { type: 'object' }
      running.artifacts = [
        { path: 'reports/final.md', kind: 'report', description: 'final report' },
      ]

      const res = await app.request('/api/admin/bubbles', { headers: ADMIN })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        bubbles: Array<Record<string, unknown>>
      }
      const item = body.bubbles.find((bubble) => bubble['id'] === running.id)!
      expect(item['context_mode']).toBe('participant')
      expect(item['context_files']).toEqual(['notes.md'])
      expect(item['output_schema']).toEqual({ type: 'object' })
      expect(item['artifacts']).toEqual([
        { path: 'reports/final.md', kind: 'report', description: 'final report' },
      ])
    })
    it('exposes bubble tree and isolated workspace fields on the bubbles API', async () => {
      const { app, running } = await withBubbles()
      running.parent_id = 'bbl_parent'
      running.root_id = 'bbl_root'
      running.depth = 2
      running.workspace_mode = 'worktree'
      running.workspace_path = '/tmp/bubbles/bbl_work'
      running.workspace_branch = 'bubble/bbl_work'
      running.workspace_diff_stat = ' M notes.md'

      const res = await app.request('/api/admin/bubbles', { headers: ADMIN })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        bubbles: Array<Record<string, unknown>>
      }
      const item = body.bubbles.find((bubble) => bubble['id'] === running.id)!
      expect(item).toMatchObject({
        parent_id: 'bbl_parent',
        root_id: 'bbl_root',
        depth: 2,
        workspace_mode: 'worktree',
        workspace_path: '/tmp/bubbles/bbl_work',
        workspace_branch: 'bubble/bbl_work',
        workspace_diff_stat: ' M notes.md',
      })
    })
  })

  describe('relay and tunnel', () => {
    it('answers DELETE with 204 and no body', async () => {
      const calls: string[] = []
      const fakeRelay = {
        snapshot: () => ({ status: 'disabled', instance_id: 'cw_abcdefgh' }),
        disconnect: async () => {
          calls.push('relay.disconnect')
        },
      } as unknown as RelayClient
      const fakeTunnel = {
        url: '',
        stop: async () => {
          calls.push('tunnel.stop')
        },
        snapshot: () => ({ phase: 'stopped', url: '', mode: 'off' }),
        refreshBinary: async () => {},
      } as unknown as TunnelManager
      const harness0 = await createHarness({ adminToken: 'adm-tok' })
      cleanups.push(() => harness0.close())
      const net = await bootNet(harness0, { relay: fakeRelay, tunnel: fakeTunnel as TunnelManager })
      cleanups.push(() => net.pluginHost.shutdown())
      const app = mountApp(harness0, net)

      const relay = await app.request('/api/admin/relay', { method: 'DELETE', headers: ADMIN })
      expect(relay.status).toBe(204)
      expect(await relay.text()).toBe('')
      const tunnel = await app.request('/api/admin/tunnel', { method: 'DELETE', headers: ADMIN })
      expect(tunnel.status).toBe(204)
      expect(await tunnel.text()).toBe('')
      expect(calls).toEqual(['relay.disconnect', 'tunnel.stop'])
      // Disconnecting the tunnel persists the switched-off mode for the next start.
      const saved = JSON.parse(readFileSync(harness0.config.admin.configFile, 'utf8')) as {
        tunnel?: { mode?: string }
      }
      expect(saved.tunnel?.mode).toBe('off')
    })

    it('reports an unmet tunnel prerequisite as 409', async () => {
      const failing = {
        stop: async () => {},
        snapshot: () => ({ phase: 'stopped', url: '', mode: 'off' }),
        refreshBinary: async () => {},
      } as unknown as TunnelManager
      // During first-run setup the whole console API redirects to /admin, so the
      // tunnel cannot even be requested before setup is complete.
      const setupHarness = await createHarness({ adminToken: 'adm-tok', setupMode: true })
      cleanups.push(() => setupHarness.close())
      const setupNet = await bootNet(setupHarness, { tunnel: failing as TunnelManager })
      cleanups.push(() => setupNet.pluginHost.shutdown())
      const setupApp = mountApp(setupHarness, setupNet)
      const duringSetup = await setupApp.request('/api/admin/tunnel/connect', {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ mode: 'quick' }),
      })
      expect(duringSetup.status).toBe(303)

      // Setup is complete, but no explicit communication token protects the tunnel.
      const readyHarness = await createHarness({ adminToken: 'adm-tok' })
      cleanups.push(() => readyHarness.close())
      const readyNet = await bootNet(readyHarness, { tunnel: failing as TunnelManager })
      cleanups.push(() => readyNet.pluginHost.shutdown())
      const readyApp = mountApp(readyHarness, readyNet)
      const readyPost = (pathname: string, body?: unknown) =>
        readyApp.request(pathname, {
          method: 'POST',
          headers: ADMIN,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      const readyDetail = async (res: Response) =>
        ((await res.json()) as { detail?: string }).detail ?? ''
      const noToken = await readyPost('/api/admin/tunnel/connect', { mode: 'quick' })
      expect(noToken.status).toBe(409)
      expect(await readyDetail(noToken)).toBe(trTunnel('api.tunnel.communication_token_required'))
      const reconnect = await readyPost('/api/admin/tunnel/reconnect')
      expect(reconnect.status).toBe(409)
      expect(await readyDetail(reconnect)).toBe(trTunnel('api.tunnel.communication_token_required'))
    })

    it('reports a tunnel the manager refuses to open as 409 and other failures as 500', async () => {
      let failure: Error = new TunnelError('cloudflared refused the named tunnel')
      const fakeTunnel = {
        stop: async () => {},
        snapshot: () => ({ phase: 'stopped', url: '', mode: 'off' }),
        refreshBinary: async () => {},
        connect: async () => {
          throw failure
        },
        reconnect: async () => {
          throw failure
        },
        test: async () => {
          throw failure
        },
      } as unknown as TunnelManager
      const harnessT = await createHarness({ adminToken: 'adm-tok' })
      cleanups.push(() => harnessT.close())
      const netT = await bootNet(harnessT, { tunnel: fakeTunnel as TunnelManager })
      cleanups.push(() => netT.pluginHost.shutdown())
      const appT = mountApp(harnessT, netT)
      const post = (pathname: string, body?: unknown) =>
        appT.request(pathname, {
          method: 'POST',
          headers: ADMIN,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      const detail = async (res: Response) =>
        ((await res.json()) as { detail?: string }).detail ?? ''
      harnessT.tokens.setPrimary('cwct_v1_explicit_token', true)
      harnessT.config.api.communicationToken = 'cwct_v1_explicit_token'

      for (const [pathname, body] of [
        ['/api/admin/tunnel/connect', { mode: 'quick' }],
        ['/api/admin/tunnel/reconnect', undefined],
        ['/api/admin/tunnel/test', undefined],
      ] as const) {
        const refused = await post(pathname, body)
        expect(refused.status, pathname).toBe(409)
        expect(await detail(refused), pathname).toBe('cloudflared refused the named tunnel')
        failure = new Error('disk full')
        const crashed = await post(pathname, body)
        expect(crashed.status, pathname).toBe(500)
        failure = new TunnelError('cloudflared refused the named tunnel')
      }
    })

    it('reports a failed relay operation as 502', async () => {
      const fakeRelay = {
        stop: async () => {},
        snapshot: () => ({ status: 'disabled', instance_id: '' }),
        enroll: async () => {
          throw new Error('pairing rejected')
        },
        test: async () => {
          throw new Error('relay unreachable')
        },
        rotateToken: async () => {
          throw new Error('not paired')
        },
      } as unknown as RelayClient
      const harnessR = await createHarness({ adminToken: 'adm-tok' })
      cleanups.push(() => harnessR.close())
      const netR = await bootNet(harnessR, { relay: fakeRelay })
      cleanups.push(() => netR.pluginHost.shutdown())
      const appR = mountApp(harnessR, netR)
      const post = (pathname: string, body?: unknown) =>
        appR.request(pathname, {
          method: 'POST',
          headers: ADMIN,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      const connect = await post('/api/admin/relay/connect', {
        relay_url: 'https://relay.example.test',
        pairing_code: '12345678',
      })
      expect(connect.status).toBe(502)
      expect((await post('/api/admin/relay/test')).status).toBe(502)
      expect((await post('/api/admin/relay/rotate-token')).status).toBe(502)
    })
  })
})
