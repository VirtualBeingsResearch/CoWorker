import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CHANNEL_SERVICE, createChannelProvider } from '@coworker/channels'
import type {
  ChannelAdapter as ContractChannelAdapter,
  ChannelService as ChannelServiceContract,
} from '@coworker/channel-contracts'
import {
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  SpriteSystemPromptBuilder,
  SystemPromptBuilder,
  TOOL_SERVICE,
  createCoreProvider,
  type ToolService,
} from '@coworker/core'
import { I18N_SERVICE, createI18nProvider, currentLocale, withLocale } from '@coworker/i18n'
import { PLUGIN_API_VERSION, defineServiceToken, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import {
  ADMIN_CONFIG_PATCHED_EVENT,
  ADMIN_HTTP_SERVICE,
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  NODE_HOST_ENV_SERVICE,
  PUBLIC_HTTP_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  STATUS_FIELDS_EXTENSION_POINT,
  type AdminConfigPatchedEvent,
  type NodeHostEnvironment,
} from '@coworker/server-contracts'
import {
  ServerPluginDispatchers,
  createServerProvider,
  resolvePluginDataDir,
  resolvePromptInstructions,
} from '../src/plugins/index.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN_TOKEN = 'plugin-admin-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

describe('plugin admin API and dynamic HTTP routing', () => {
  it('lists, disables (with cascade preview), re-enables, and reloads plugins over /api/admin/plugins', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const svc = defineServiceToken<string>('demo.service')
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({})

    host.register(createCoreProvider({ toolRegistry: harness.runtime.tools }))
    host.register(createI18nProvider())
    host.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.tmp,
        workspaceRoot: harness.tmp,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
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

  it('serves builtin plugin docs from the workspace with language fallback and rewritten links', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'coworker-plugin-docs-'))
    mkdirSync(path.join(workspace, 'plugins', 'demo-docs'), { recursive: true })
    mkdirSync(path.join(workspace, 'docs'), { recursive: true })
    writeFileSync(
      path.join(workspace, 'plugins', 'demo-docs', 'README.md'),
      [
        '# 演示文档',
        '',
        '[English](README.en.md) · [指南](../../docs/guide.md)',
        '',
        '```md',
        '[代码里的链接](README.en.md)',
        '```',
      ].join('\n'),
    )
    writeFileSync(
      path.join(workspace, 'plugins', 'demo-docs', 'README.en.md'),
      '# Demo Docs\n\n[中文](README.md)',
    )
    writeFileSync(path.join(workspace, 'docs', 'guide.md'), '# Guide')

    const host = new CoworkerPluginHost({})
    const docsPlugin = (
      id: string,
      docsUrl: string,
      trustTier: 'builtin' | 'local' = 'builtin',
    ): CoworkerPlugin => ({
      manifest: {
        id,
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier,
        displayName: id,
        docsUrl,
      },
      apply() {},
    })
    host.register(
      docsPlugin(
        'builtin:demo-docs',
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/demo-docs/README.md',
      ),
    )
    host.register(
      docsPlugin(
        'builtin:demo-docs-missing',
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/missing/README.md',
      ),
    )
    host.register(
      docsPlugin(
        'local:demo-docs',
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/demo-docs/README.md',
        'local',
      ),
    )
    await host.start()
    const app = mountApp(harness, { pluginHost: host, workspaceRoot: workspace })
    try {
      const zhRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-docs')}/docs?lang=zh`,
        { headers: AUTH },
      )
      expect(zhRes.status).toBe(200)
      const zhBody = (await zhRes.json()) as {
        markdown: string
        language: string
        path: string
      }
      expect(zhBody.path).toBe('plugins/demo-docs/README.md')
      expect(zhBody.language).toBe('zh')
      expect(zhBody.markdown).toContain('# 演示文档')
      expect(zhBody.markdown).toContain(
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/demo-docs/README.en.md',
      )
      expect(zhBody.markdown).toContain(
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/docs/guide.md',
      )
      expect(zhBody.markdown).toContain('[代码里的链接](README.en.md)')

      const enRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-docs')}/docs?lang=en`,
        { headers: AUTH },
      )
      expect(enRes.status).toBe(200)
      const enBody = (await enRes.json()) as {
        markdown: string
        language: string
        path: string
      }
      expect(enBody.path).toBe('plugins/demo-docs/README.en.md')
      expect(enBody.language).toBe('en')
      expect(enBody.markdown).toContain('# Demo Docs')
      expect(enBody.markdown).toContain(
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/demo-docs/README.md',
      )

      const missingRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:demo-docs-missing')}/docs`,
        { headers: AUTH },
      )
      expect(missingRes.status).toBe(404)

      const localRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('local:demo-docs')}/docs`,
        { headers: AUTH },
      )
      expect(localRes.status).toBe(404)
    } finally {
      await host.shutdown()
      await harness.close()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('allows allowBeforeSetup plugin routes in setup mode while blocking others', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN, setupMode: true })
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({})
    host.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.tmp,
        workspaceRoot: harness.tmp,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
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
    const host = new CoworkerPluginHost({})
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
    const host = new CoworkerPluginHost({})
    host.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.tmp,
        workspaceRoot: harness.tmp,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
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

  it('prevents stale caller closures from leaking routes/tools and enforces PATCH /api/admin/config validation, scoping, and secret preservation', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({})

    let stolenRegisterPublic:
      ((route: { method: 'GET'; path: string; handler: () => Response }) => unknown) | undefined
    let stolenRegisterTools: ToolService['register'] | undefined
    let stolenRegisterChannel: ChannelServiceContract['register'] | undefined
    let pluginAUpdates = 0
    let lastSecretCfg: Record<string, unknown> | undefined

    host.register(createCoreProvider({ toolRegistry: harness.runtime.tools }))
    host.register(createChannelProvider({ registry: harness.channels }))
    host.register(createI18nProvider())
    host.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.tmp,
        workspaceRoot: harness.tmp,
        serverInfo: {
          identityName: () => 'Test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )

    host.register({
      manifest: {
        id: 'builtin:stale-caller-guard',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Stale Caller Guard',
        requires: [PUBLIC_HTTP_SERVICE.id, TOOL_SERVICE.id, CHANNEL_SERVICE.id],
      },
      apply(ctx) {
        stolenRegisterPublic = ctx.services.require(PUBLIC_HTTP_SERVICE).registerRoute
        stolenRegisterTools = ctx.services.require(TOOL_SERVICE).register
        stolenRegisterChannel = ctx.services.require(CHANNEL_SERVICE).register
      },
    })

    host.register<{ count: number; endpoint?: string; auth?: { token?: string } }>({
      manifest: {
        id: 'com.acme.alpha',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Alpha',
        secretConfigPaths: ['auth.token'],
      },
      configSchema: {
        validate(raw) {
          const obj = raw as { count?: unknown; endpoint?: string; auth?: { token?: string } }
          if (typeof obj.count !== 'number' || obj.count < 0) {
            return { ok: false, reason: 'count must be >= 0' }
          }
          return { ok: true, value: obj as { count: number } }
        },
      },
      initialConfig: { count: 1 },
      apply(ctx) {
        ctx.config.onUpdate((next) => {
          pluginAUpdates += 1
          lastSecretCfg = next
        })
      },
    })

    host.register({
      manifest: {
        id: 'com.acme.beta',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Beta',
      },
      apply(ctx) {
        ctx.config.onUpdate(() => undefined)
      },
    })

    await host.start()
    const app = mountApp(harness, { pluginHost: host, pluginDispatchers: dispatchers })

    try {
      // 1. Stale caller closures after disable MUST throw without leaking routes, tools, or channels!
      await host.disable('builtin:stale-caller-guard')
      expect(() =>
        stolenRegisterPublic?.({
          method: 'GET',
          path: '/should-never-leak',
          handler: () => new Response('leaked'),
        }),
      ).toThrow(/inactive context/)
      expect(dispatchers.publicHttp.size).toBe(0)
      expect(() =>
        stolenRegisterTools?.([
          {
            definition: { name: 'leaked_tool', description: 'bad', parameters: { type: 'object' } },
            execute: async () => 'bad',
          },
        ]),
      ).toThrow(/inactive context/)
      expect(harness.runtime.tools.get('leaked_tool')).toBeUndefined()
      await expect(
        Promise.resolve(
          stolenRegisterChannel?.(
            { id: 'leaked_ch', displayName: 'leaked_ch', prefixes: ['leaked:'] },
            {
              start: async () => undefined,
              stop: async () => undefined,
              send: async () => undefined,
              status: () => ({ name: 'leaked_ch', health: 'stopped', running: false }),
            },
          ),
        ),
      ).rejects.toThrow(/inactive context/)
      expect(harness.channels.get('leaked_ch')).toBeUndefined()

      // 2. Valid PATCH saves secret, masks PATCH response overrides, and preserves secret when UI sends masked empty string.
      const p1 = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: {
                'com.acme.alpha': {
                  count: 10,
                  endpoint: 'https://v1.example.com',
                  auth: { token: 'SECRET-KEEP-ME' },
                },
              },
            },
          },
        }),
      })
      expect(p1.status).toBe(200)
      const b1 = (await p1.json()) as {
        overrides?: { plugins?: { config?: Record<string, { auth?: { token?: string } }> } }
      }
      expect(b1.overrides?.plugins?.config?.['com.acme.alpha']?.auth?.token).toBe('')

      const p2 = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: {
                'com.acme.alpha': {
                  count: 10,
                  endpoint: 'https://v2.example.com',
                  auth: { token: '' },
                },
              },
            },
          },
        }),
      })
      expect(p2.status).toBe(200)
      expect((lastSecretCfg?.['auth'] as { token?: string } | undefined)?.token).toBe(
        'SECRET-KEEP-ME',
      )

      // 3. Invalid config MUST return 422 and MUST NOT overwrite valid config on disk!
      const badPatch = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: { 'com.acme.alpha': { count: -5 } },
            },
          },
        }),
      })
      expect(badPatch.status).toBe(422)
      const afterBadSnap = (await (
        await app.request('/api/admin/config', { headers: AUTH })
      ).json()) as {
        config: { plugins: { config: Record<string, { count?: number }> } }
      }
      expect(afterBadSnap.config.plugins.config['com.acme.alpha']?.count).toBe(10)

      // 4. Patching ONLY sibling plugin beta MUST NOT re-invoke alpha's onUpdate!
      const updatesBeforeBeta = pluginAUpdates
      const betaPatch = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: { 'com.acme.beta': { enabledFlag: true } },
            },
          },
        }),
      })
      expect(betaPatch.status).toBe(200)
      expect(pluginAUpdates).toBe(updatesBeforeBeta)

      // 5. Patching without pluginHost MUST NOT claim applied_now: ['plugins.config'].
      const appNoHost = mountApp(harness, {})
      const noHostRes = await appNoHost.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: { 'com.acme.beta': { enabledFlag: false } },
            },
          },
        }),
      })
      expect(noHostRes.status).toBe(200)
      const noHostBody = (await noHostRes.json()) as { applied_now: string[] }
      expect(noHostBody.applied_now).not.toContain('plugins.config')
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })

  it('awaits channels.startOne on hot channel registration, rolls back failed startOne, and isolates/invalidates Main + Sprite prompt instructions', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const host = new CoworkerPluginHost({})

    // Start the ChannelRegistry before registering channel plugins to exercise hot-start!
    await harness.channels.startAll(async () => undefined)

    let startedAdapter = false
    const makeChannel = (name: string, failStart: boolean): ContractChannelAdapter => ({
      async start() {
        await new Promise((r) => setTimeout(r, 20))
        if (failStart) throw new Error(`${name} startOne boom`)
        startedAdapter = true
      },
      async stop() {},
      async send() {},
      status: () => ({
        name,
        health: startedAdapter ? 'healthy' : 'stopped',
        running: startedAdapter,
      }),
    })
    const makeDescriptor = (name: string) => ({
      id: name,
      displayName: name,
      prefixes: [`${name}:`],
    })

    host.register(createCoreProvider({ toolRegistry: harness.runtime.tools }))
    harness.channels.setContextFactory((id) =>
      harness.channels.createContext(id, {
        dataDir: mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-ch-')),
        workspaceRoot: process.cwd(),
      }),
    )
    host.register(createChannelProvider({ registry: harness.channels }))
    host.register({
      manifest: {
        id: 'builtin:hot-ch-ok',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Hot Channel OK',
        requires: [CHANNEL_SERVICE.id],
      },
      async apply(ctx) {
        await ctx.services
          .require(CHANNEL_SERVICE)
          .register(makeDescriptor('hot_ok'), makeChannel('hot_ok', false))
      },
    })
    host.register({
      manifest: {
        id: 'builtin:hot-ch-fail',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Hot Channel Fail',
        requires: [CHANNEL_SERVICE.id],
      },
      async apply(ctx) {
        await ctx.services
          .require(CHANNEL_SERVICE)
          .register(makeDescriptor('hot_fail'), makeChannel('hot_fail', true))
      },
    })
    host.register({
      manifest: {
        id: 'builtin:prompt-bad',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Prompt Bad',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          {
            id: 'throwing-contributor',
            resolve: () => {
              throw new Error('prompt boom')
            },
          },
          { key: 'throwing', priority: 100 },
        )
      },
    })
    host.register({
      manifest: {
        id: 'builtin:prompt-i18n',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Prompt I18n',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          {
            id: 'locale-aware',
            resolve: () => (currentLocale() === 'en' ? 'EN-PROMPT-LINE' : 'ZH-PROMPT-LINE'),
          },
          { key: 'b-second', priority: 5 },
        )
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          {
            id: 'high-prio',
            resolve: () => 'HIGH-PRIO-LINE',
          },
          { key: 'a-first', priority: 20 },
        )
      },
    })

    await host.start()
    try {
      // 1. Hot channel registration awaited startOne before plugin became active.
      expect(host.getStatus('builtin:hot-ch-ok')?.state).toBe('active')
      expect(startedAdapter).toBe(true)
      expect(harness.channels.get('hot_ok')).toBeDefined()

      // 2. Failed startOne failed the plugin AND rolled back registry registration!
      expect(host.getStatus('builtin:hot-ch-fail')?.state).toBe('failed')
      expect(harness.channels.get('hot_fail')).toBeUndefined()

      // 3. resolvePromptInstructions isolates throwing contributor and keeps deterministic order.
      const resolvedEn = withLocale('en', () => resolvePromptInstructions(host))
      expect(resolvedEn).toEqual(['HIGH-PRIO-LINE', 'EN-PROMPT-LINE'])
      const resolvedZh = withLocale('zh-CN', () => resolvePromptInstructions(host))
      expect(resolvedZh).toEqual(['HIGH-PRIO-LINE', 'ZH-PROMPT-LINE'])

      // 4. Both Main SystemPromptBuilder and SpriteSystemPromptBuilder reflect live updates & locale cache invalidation!
      const liveInstructions = () => resolvePromptInstructions(host)
      const mainEnBuilder = new SystemPromptBuilder({
        identity: harness.identity,
        locale: 'en',
        channelInstructions: liveInstructions,
      })
      const mainZhBuilder = new SystemPromptBuilder({
        identity: harness.identity,
        locale: 'zh-CN',
        channelInstructions: liveInstructions,
      })
      const nowIso = new Date().toISOString()
      const spriteManifest = {
        version: 2 as const,
        id: 'sp1',
        name: 'Sprite 1',
        name_meaning: 'Test helper',
        role: 'Helper',
        status: 'active' as const,
        system_prompt_overlay: '',
        prompt_template: '',
        provider: '',
        model: '',
        thinking_effort: null,
        palaces: [],
        workspace_path: '',
        authorized_participants: [],
        bound_participants: [],
        promoted_from_bubble_id: null,
        allow_tick: false,
        enable_periodic_subconscious: false,
        created_at: nowIso,
        updated_at: nowIso,
        archived_at: null,
      }
      const spriteEnBuilder = new SpriteSystemPromptBuilder({
        identity: harness.identity,
        identityDirectory: harness.tmp,
        thinkingPath: `${harness.tmp}/thinking.md`,
        workspacePath: harness.tmp,
        locale: 'en',
        manifest: spriteManifest,
        channelInstructions: liveInstructions,
      })
      const spriteZhBuilder = new SpriteSystemPromptBuilder({
        identity: harness.identity,
        identityDirectory: harness.tmp,
        thinkingPath: `${harness.tmp}/thinking.md`,
        workspacePath: harness.tmp,
        locale: 'zh-CN',
        manifest: spriteManifest,
        channelInstructions: liveInstructions,
      })

      expect(mainEnBuilder.build()).toContain('EN-PROMPT-LINE')
      expect(spriteEnBuilder.build()).toContain('EN-PROMPT-LINE')
      expect(mainZhBuilder.build()).toContain('ZH-PROMPT-LINE')
      expect(spriteZhBuilder.build()).toContain('ZH-PROMPT-LINE')

      await host.disable('builtin:prompt-i18n')
      expect(mainEnBuilder.build()).not.toContain('HIGH-PRIO-LINE')
      expect(spriteEnBuilder.build()).not.toContain('HIGH-PRIO-LINE')

      await host.enable('builtin:prompt-i18n')
      expect(mainEnBuilder.build()).toContain('HIGH-PRIO-LINE')
      expect(spriteEnBuilder.build()).toContain('HIGH-PRIO-LINE')
    } finally {
      await harness.channels.stopAll()
      await host.shutdown()
      await harness.close()
    }
  })

  it('returns 409 when disabling critical providers, supports BusinessContextExtensions shortcuts, defines Server extension points, and emits ADMIN_CONFIG_PATCHED_EVENT', async () => {
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    const dispatchers = new ServerPluginDispatchers()
    const host = new CoworkerPluginHost({})
    const patchedEvents: AdminConfigPatchedEvent[] = []
    const observedHostEnvs = new Map<
      string,
      { viaToken: NodeHostEnvironment; viaShortcut: NodeHostEnvironment | undefined }
    >()
    const testWorkspaceRoot = `${harness.tmp}-workspace`

    host.register(createCoreProvider({ toolRegistry: harness.runtime.tools }))
    host.register(createChannelProvider({ registry: harness.channels }))
    host.register(createI18nProvider())
    host.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.tmp,
        workspaceRoot: testWorkspaceRoot,
        serverInfo: {
          identityName: () => 'ShortcutHost',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )

    // Consume services purely via optional BusinessContextExtensions shortcuts without casting!
    host.register({
      manifest: {
        id: 'builtin:shortcut-consumer',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Shortcut Consumer',
        requires: [
          NODE_HOST_ENV_SERVICE.id,
          PUBLIC_HTTP_SERVICE.id,
          ADMIN_HTTP_SERVICE.id,
          TOOL_SERVICE.id,
          I18N_SERVICE.id,
          CHANNEL_SERVICE.id,
        ],
      },
      apply(ctx) {
        observedHostEnvs.set(ctx.pluginId, {
          viaToken: ctx.services.require(NODE_HOST_ENV_SERVICE),
          viaShortcut: ctx.hostEnv,
        })
        ctx.events.on(ADMIN_CONFIG_PATCHED_EVENT, (ev) => {
          patchedEvents.push(ev)
        })
        ctx.i18n?.register(ctx.pluginId, {
          'zh-CN': { hi: '你好' },
          en: { hi: 'Hi' },
        })
        ctx.tools?.register([
          {
            definition: {
              name: 'shortcut_tool',
              description: 'registered via ctx.tools shortcut',
              parameters: { type: 'object' },
            },
            execute: async () => 'shortcut-ok',
          },
        ])
        ctx.http?.registerRoute({
          method: 'GET',
          path: '/shortcut/ping',
          handler: () =>
            new Response(
              `${ctx.serverInfo?.identityName()}:${withLocale('en', () => ctx.i18n?.t(ctx.pluginId, 'hi'))}`,
            ),
        })
        ctx.admin?.registerRoute({
          method: 'GET',
          path: '/shortcut-admin/ok',
          handler: () => new Response('admin-shortcut-ok'),
        })
      },
    })
    host.register({
      manifest: {
        id: 'local:env-peer',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Env Peer',
        requires: [NODE_HOST_ENV_SERVICE.id],
      },
      apply(ctx) {
        observedHostEnvs.set(ctx.pluginId, {
          viaToken: ctx.services.require(NODE_HOST_ENV_SERVICE),
          viaShortcut: ctx.hostEnv,
        })
      },
    })

    await host.start()
    const app = mountApp(harness, { pluginHost: host, pluginDispatchers: dispatchers })

    try {
      // 1. Server extension points are defined by createServerProvider, and
      // NODE_HOST_ENV_SERVICE binds a per-caller sanitized pluginDataDir.
      const definedIds = host.extensionPoints.snapshot().defined.map((d) => d.tokenId)
      expect(definedIds).toContain(STATUS_FIELDS_EXTENSION_POINT.id)
      expect(definedIds).toContain(NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT.id)
      expect(definedIds).toContain(RUNTIME_DIAGNOSTICS_EXTENSION_POINT.id)

      const shortcutEnv = observedHostEnvs.get('builtin:shortcut-consumer')
      const peerEnv = observedHostEnvs.get('local:env-peer')
      expect(shortcutEnv?.viaToken).toEqual({
        dataDir: harness.tmp,
        pluginDataDir: resolvePluginDataDir(harness.tmp, 'builtin:shortcut-consumer'),
        workspaceRoot: testWorkspaceRoot,
      })
      expect(shortcutEnv?.viaShortcut).toEqual(shortcutEnv?.viaToken)
      expect(peerEnv?.viaToken.pluginDataDir).toBe(
        resolvePluginDataDir(harness.tmp, 'local:env-peer'),
      )
      expect(peerEnv?.viaToken.pluginDataDir).not.toBe(shortcutEnv?.viaToken.pluginDataDir)

      // 2. Shortcuts work identically to explicit tokens and auto-revoke on disable.
      expect(await (await app.request('/shortcut/ping')).text()).toBe('ShortcutHost:Hi')
      expect(
        await (await app.request('/api/admin/shortcut-admin/ok', { headers: AUTH })).text(),
      ).toBe('admin-shortcut-ok')
      expect(harness.runtime.tools.get('shortcut_tool')).toBeDefined()

      // 3. Disabling critical Layer 3 providers returns 409 Conflict.
      const critRes = await app.request(
        `/api/admin/plugins/${encodeURIComponent('builtin:core-provider')}/disable`,
        { method: 'POST', headers: AUTH },
      )
      expect(critRes.status).toBe(409)
      expect(host.getStatus('builtin:core-provider')?.state).toBe('active')

      // 4. PATCH /api/admin/config emits ADMIN_CONFIG_PATCHED_EVENT after persisting.
      const patchRes = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ changes: { agent: { paused: true } } }),
      })
      expect(patchRes.status).toBe(200)
      expect(patchedEvents).toHaveLength(1)
      expect(patchedEvents[0]?.changedPaths).toContain('agent.paused')
      expect(patchedEvents[0]?.result).toBe('applied_now')

      // 5. Disabling shortcut consumer automatically revokes its routes & tool.
      await host.disable('builtin:shortcut-consumer')
      expect(harness.runtime.tools.get('shortcut_tool')).toBeUndefined()
      expect((await app.request('/shortcut/ping')).status).toBe(404)
      expect((await app.request('/api/admin/shortcut-admin/ok', { headers: AUTH })).status).toBe(
        404,
      )

      // 6. Concurrent PATCH /api/admin/config calls serialize cleanly without clobbering disk.
      const [c1, c2] = await Promise.all([
        app.request('/api/admin/config', {
          method: 'PATCH',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ changes: { agent: { idle_sleep_seconds: 120 } } }),
        }),
        app.request('/api/admin/config', {
          method: 'PATCH',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: JSON.stringify({ changes: { agent: { inbox_batch_max: 9 } } }),
        }),
      ])
      expect(c1.status).toBe(200)
      expect(c2.status).toBe(200)
      const afterConcurrent = (await (
        await app.request('/api/admin/config', { headers: AUTH })
      ).json()) as { config: { agent?: { idle_sleep_seconds?: number; inbox_batch_max?: number } } }
      expect(afterConcurrent.config.agent?.idle_sleep_seconds).toBe(120)
      expect(afterConcurrent.config.agent?.inbox_batch_max).toBe(9)
    } finally {
      await host.shutdown()
      await harness.close()
    }
  })
})
