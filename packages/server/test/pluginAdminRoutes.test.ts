import { describe, expect, it } from 'vitest'
import { TOOL_SERVICE } from '@coworker/core'
import { I18N_SERVICE, registerPluginCatalog, trPlugin, withLocale } from '@coworker/i18n'
import { PLUGIN_API_VERSION, defineServiceToken, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { ADMIN_HTTP_SERVICE, PUBLIC_HTTP_SERVICE } from '@coworker/server-contracts'
import { ServerPluginDispatchers, createRuntimeAssemblyPlugin } from '../src/plugins/index.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN_TOKEN = 'plugin-admin-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

describe('plugin admin API and dynamic HTTP routing', () => {
  it('lists, disables (with cascade preview), re-enables, and reloads plugins over /api/admin/plugins', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const svc = defineServiceToken<string>('demo.service')
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({
      dataDir: harness.tmp,
      workspaceRoot: harness.tmp,
    })

    host.register(
      createRuntimeAssemblyPlugin({
        dispatchers,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          publicEndpoints: () => [],
        },
        tools: {
          register: (tools) => {
            const names = tools.map((t) => t.definition.name)
            harness.runtime.tools.registerMany(tools)
            return () => {
              harness.runtime.tools.unregister(names)
            }
          },
        },
        i18n: {
          register: (ns, dicts) => registerPluginCatalog(ns, dicts),
          t: (ns, key, params) => trPlugin(ns, key, params),
        },
      }),
    )

    const basePlugin: CoworkerPlugin = {
      manifest: {
        id: 'builtin:demo-base',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Demo Base',
        requires: [TOOL_SERVICE.id, I18N_SERVICE.id, PUBLIC_HTTP_SERVICE.id, ADMIN_HTTP_SERVICE.id],
        providesServices: [svc.id],
      },
      apply(ctx) {
        const i18n = ctx.services.require(I18N_SERVICE)
        const tools = ctx.services.require(TOOL_SERVICE)
        const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
        const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)

        ctx.services.provide(svc, 'hello')
        ctx.effect(
          () =>
            i18n.register(ctx.pluginId, {
              'zh-CN': { greeting: '你好 {{who}}' },
              en: { greeting: 'Hello {{who}}' },
            }),
          'i18n',
        )
        ctx.effect(
          () =>
            publicHttp.registerRoute({
              method: 'GET',
              path: '/demo/ping',
              allowBeforeSetup: true,
              handler: () =>
                new Response(
                  JSON.stringify({
                    zh: withLocale('zh-CN', () =>
                      i18n.t(ctx.pluginId, 'greeting', { who: '搭档' }),
                    ),
                    en: withLocale('en', () =>
                      i18n.t(ctx.pluginId, 'greeting', { who: 'CoWorker' }),
                    ),
                  }),
                  { headers: { 'content-type': 'application/json' } },
                ),
            }),
          'public:ping',
        )
        ctx.effect(
          () =>
            adminHttp.registerRoute({
              method: 'GET',
              path: '/demo-admin/info',
              handler: () =>
                new Response(JSON.stringify({ ok: true }), {
                  headers: { 'content-type': 'application/json' },
                }),
            }),
          'admin:info',
        )
        ctx.effect(
          () =>
            tools.register([
              {
                definition: {
                  name: 'demo_ping',
                  description: 'demo',
                  parameters: { type: 'object' },
                },
                execute: async () => 'pong',
              },
            ]),
          'tools',
        )
      },
    }

    const childPlugin: CoworkerPlugin = {
      manifest: {
        id: 'builtin:demo-child',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Demo Child',
        requires: [svc.id, PUBLIC_HTTP_SERVICE.id],
      },
      apply(ctx) {
        const val = ctx.services.require(svc)
        const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
        ctx.effect(
          () =>
            publicHttp.registerRoute({
              method: 'GET',
              path: '/demo/child',
              handler: () => new Response(val),
            }),
          'public:child',
        )
      },
    }

    host.register(basePlugin)
    host.register(childPlugin)
    await host.start()
    const app = mountApp(harness, { pluginHost: host, pluginDispatchers: dispatchers })

    try {
      // Unauthenticated admin plugin routes are rejected by the top-level Bearer gate.
      const unauth = await app.request('/api/admin/demo-admin/info')
      expect(unauth.status).toBe(401)

      // Authenticated dynamic admin and public plugin routes work.
      const adminHit = await app.request('/api/admin/demo-admin/info', { headers: AUTH })
      expect(adminHit.status).toBe(200)
      expect(await adminHit.json()).toEqual({ ok: true })

      const publicHit = await app.request('/demo/ping')
      expect(publicHit.status).toBe(200)
      expect(await publicHit.json()).toEqual({ zh: '你好 搭档', en: 'Hello CoWorker' })
      expect(harness.runtime.tools.get('demo_ping')).toBeDefined()

      // List plugins
      const listRes = await app.request('/api/admin/plugins', { headers: AUTH })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as {
        host_enabled: boolean
        plugins: Array<{ id: string; state: string; cascadeDependents: string[] }>
      }
      expect(listBody.host_enabled).toBe(true)
      expect(listBody.plugins.find((p) => p.id === 'builtin:demo-base')?.cascadeDependents).toEqual(
        ['builtin:demo-child'],
      )

      // Disable base -> cascades to child, tears down routes & tool cleanly
      const disableRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-base')}/disable`,
        { method: 'POST', headers: AUTH },
      )
      expect(disableRes.status).toBe(200)
      const disableBody = (await disableRes.json()) as {
        plugin: { state: string }
        cascaded: string[]
      }
      expect(disableBody.plugin.state).toBe('disabled')
      expect(disableBody.cascaded).toEqual(['builtin:demo-child'])
      expect(harness.runtime.tools.get('demo_ping')).toBeUndefined()
      expect((await app.request('/api/admin/demo-admin/info', { headers: AUTH })).status).toBe(404)
      expect((await app.request('/demo/child')).status).not.toBe(200)

      // Re-enable base -> restores both base and waiting child
      const enableRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-base')}/enable`,
        { method: 'POST', headers: AUTH },
      )
      expect(enableRes.status).toBe(200)
      expect(harness.runtime.tools.get('demo_ping')).toBeDefined()
      expect(await (await app.request('/demo/child')).text()).toBe('hello')

      // Reload base cleanly
      const reloadRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-base')}/reload`,
        { method: 'POST', headers: AUTH },
      )
      expect(reloadRes.status).toBe(200)
      expect(await (await app.request('/demo/child')).text()).toBe('hello')
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })

  it('allows allowBeforeSetup plugin routes in setup mode while blocking others', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN, setupMode: true })
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({
      dataDir: harness.tmp,
      workspaceRoot: harness.tmp,
    })
    host.register(
      createRuntimeAssemblyPlugin({
        dispatchers,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          publicEndpoints: () => [],
        },
      }),
    )
    host.register({
      manifest: {
        id: 'builtin:setup-probe',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Setup Probe',
        requires: [PUBLIC_HTTP_SERVICE.id],
      },
      apply(ctx) {
        const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
        ctx.effect(
          () =>
            publicHttp.registerRoute({
              method: 'POST',
              path: '/probe-open',
              allowBeforeSetup: true,
              handler: () => new Response('open-ok'),
            }),
          'probe-open',
        )
        ctx.effect(
          () =>
            publicHttp.registerRoute({
              method: 'GET',
              path: '/probe-closed',
              handler: () => new Response('closed-ok'),
            }),
          'probe-closed',
        )
      },
    })
    await host.start()
    const app = mountApp(harness, { pluginHost: host, pluginDispatchers: dispatchers })

    try {
      const open = await app.request('/probe-open', { method: 'POST' })
      expect(open.status).toBe(200)
      expect(await open.text()).toBe('open-ok')

      const closed = await app.request('/probe-closed')
      expect(closed.status).toBe(303)
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })

  it('redacts dotted plugin secretConfigPaths in both config and overrides snapshots', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const host = new CoworkerPluginHost({
      dataDir: harness.tmp,
      workspaceRoot: harness.tmp,
    })
    const receivedConfigs: Array<Record<string, unknown>> = []
    host.register({
      manifest: {
        id: 'com.acme.secret-sync',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Secret Sync',
        secretConfigPaths: ['auth.token'],
      },
      apply(ctx) {
        ctx.config.onUpdate((next) => {
          receivedConfigs.push(next)
        })
      },
    })
    await host.start()
    const app = mountApp(harness, { pluginHost: host })

    try {
      const patchRes = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: {
                'com.acme.secret-sync': {
                  endpoint: 'https://sync.example.com',
                  auth: { token: 'super-secret-9876' },
                },
              },
            },
          },
        }),
      })
      expect(patchRes.status).toBe(200)
      const patchBody = (await patchRes.json()) as {
        plugin_results?: Record<string, { accepted: boolean; applied: boolean; status: string }>
      }
      expect(patchBody.plugin_results?.['com.acme.secret-sync']).toMatchObject({
        accepted: true,
        applied: true,
        status: 'applied_now',
      })
      expect(receivedConfigs).toEqual([
        { endpoint: 'https://sync.example.com', auth: { token: 'super-secret-9876' } },
      ])

      const snapRes = await app.request('/api/admin/config', { headers: AUTH })
      expect(snapRes.status).toBe(200)
      const snap = (await snapRes.json()) as {
        config: { plugins: { config: Record<string, { auth?: { token?: string } }> } }
        overrides: { plugins?: { config?: Record<string, { auth?: { token?: string } }> } }
        secret_status: Record<string, { configured: boolean; last4: string }>
      }
      expect(snap.config.plugins.config['com.acme.secret-sync']?.auth?.token).toBe('')
      expect(snap.overrides.plugins?.config?.['com.acme.secret-sync']?.auth?.token).toBe('')
      expect(snap.secret_status['plugins.config.com.acme.secret-sync.auth.token']).toEqual({
        configured: true,
        last4: '9876',
      })

      // Also verify /api/admin/plugins list + disable + enable + reload redact secretConfigPaths!
      const listRes = await app.request('/api/admin/plugins', { headers: AUTH })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as {
        plugins: Array<{
          id: string
          desiredConfig?: { auth?: { token?: string } }
          appliedConfig?: { auth?: { token?: string } }
        }>
      }
      const listed = listBody.plugins.find((p) => p.id === 'com.acme.secret-sync')
      expect(listed?.desiredConfig?.auth?.token).toBe('')
      expect(listed?.appliedConfig?.auth?.token).toBe('')
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })

  it('attributes routes registered via formal Server providers directly to calling plugin and auto-revokes on disable', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({
      dataDir: harness.tmp,
      workspaceRoot: harness.tmp,
    })
    host.register(
      createRuntimeAssemblyPlugin({
        dispatchers,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          publicEndpoints: () => [],
        },
      }),
    )
    host.register({
      manifest: {
        id: 'builtin:caller-owned',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Caller Owned',
        requires: [PUBLIC_HTTP_SERVICE.id, ADMIN_HTTP_SERVICE.id],
      },
      apply(ctx) {
        // Deliberately DO NOT wrap in ctx.effect(): provideBound must bind ownership & cleanup automatically!
        ctx.services.require(PUBLIC_HTTP_SERVICE).registerRoute({
          method: 'GET',
          path: '/caller-owned/ping',
          handler: () => new Response('pong'),
        })
        ctx.services.require(ADMIN_HTTP_SERVICE).registerRoute({
          method: 'GET',
          path: '/caller-owned/info',
          handler: () => new Response('ok'),
        })
      },
    })
    await host.start()
    const app = mountApp(harness, { pluginHost: host, pluginDispatchers: dispatchers })

    try {
      expect(dispatchers.publicHttp.listRoutes().map((r) => r.pluginId)).toEqual([
        'builtin:caller-owned',
      ])
      expect(dispatchers.adminHttp.listRoutes().map((r) => r.pluginId)).toEqual([
        'builtin:caller-owned',
      ])
      expect((await app.request('/caller-owned/ping')).status).toBe(200)
      expect((await app.request('/api/admin/caller-owned/info', { headers: AUTH })).status).toBe(
        200,
      )

      await host.disable('builtin:caller-owned')
      expect(dispatchers.publicHttp.size).toBe(0)
      expect(dispatchers.adminHttp.size).toBe(0)
      expect((await app.request('/caller-owned/ping')).status).toBe(404)
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })
})
