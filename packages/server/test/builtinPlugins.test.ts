import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  flushLogging,
  loadConfig,
  resetLogging,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { PUBLIC_HTTP_SERVICE } from '@coworker/server-contracts'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createPluginSectionBridges } from '../src/plugins/channelConfigBridges.js'
import { OPENAI_COMPAT_PLUGIN_ID } from '@coworker/plugin-channel-openai-compat'
import { TELEGRAM_PLUGIN_ID } from '@coworker/plugin-channel-telegram'
import { WECOM_PLUGIN_ID } from '@coworker/plugin-channel-wecom'
import { IM_PLUGIN_ID, IM_RUNTIME_SERVICE } from '@coworker/plugin-im'
import { NET_RELAY_PLUGIN_ID } from '@coworker/plugin-net-relay'
import { NET_TAILSCALE_PLUGIN_ID } from '@coworker/plugin-net-tailscale'
import { NET_TUNNEL_PLUGIN_ID } from '@coworker/plugin-net-tunnel'
import { SERVICE_HOST_PLUGIN_ID } from '@coworker/plugin-service-host'
import { WEIXIN_PLUGIN_ID } from '@coworker/plugin-channel-weixin'
import { STATUS_FIELDS_EXTENSION_POINT } from '@coworker/server-contracts'

const ADMIN_TOKEN = 'builtin-plugin-test-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await flushLogging()
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  await flushLogging()
  resetLogging()
})

describe('builtin:im and builtin:channel-weixin plugin lifecycle', () => {
  it('supports hot-disabling, cascading downstream dependents, persisting state, and re-enabling cleanly', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-builtin-plugins-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    cleanups.push(() => {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
      rmSync(tmp, { recursive: true, force: true })
    })

    const config = loadConfig({
      COWORKER_DATA_DIR: tmp,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'file',
      ADMIN__TOKEN: ADMIN_TOKEN,
      WEIXIN__ENABLED: 'false',
    })

    const booted = await createRuntimeFromConfig(config)
    expect(booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)?.enabled).toBe(false)
    expect(booted.pluginDispatchers.hostHttp.size).toBe(0)
    const downstreamProbe: CoworkerPlugin = {
      manifest: {
        id: 'builtin:platform-probe',
        version: '0.6.1',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Platform Probe',
        requires: [IM_RUNTIME_SERVICE.id, PUBLIC_HTTP_SERVICE.id],
      },
      apply(ctx) {
        const im = ctx.services.require(IM_RUNTIME_SERVICE)
        const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          {
            id: 'builtin:platform-probe',
            resolve: () => 'Platform Probe: use platform:* rooms for shared docs.',
          },
          { key: 'builtin:platform-probe', priority: 0 },
        )
        ctx.effect(
          () =>
            publicHttp.registerRoute({
              method: 'GET',
              path: '/platform-probe/node-id',
              handler: () => new Response(im.identity.node_id),
            }),
          'platform-probe:route',
        )
      },
    }
    booted.pluginHost.register(downstreamProbe)
    await booted.pluginHost.enable('builtin:platform-probe')

    const app = createApp({
      config,
      inheritedConfig: booted.inheritedConfig,
      runtime: booted.runtime,
      tokens: booted.tokens,
      streamHub: booted.streamHub,
      desktopRegistry: booted.desktopRegistry,
      desktopDispatcher: booted.desktopDispatcher,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      alarms: booted.alarms,
      bubbles: booted.bubbles,
      subconscious: booted.subconscious,
      sprites: booted.spriteManager,
      mailbox: booted.mailbox,
      attentionRouter: booted.attentionRouter,
      attentionControl: booted.attentionControl,
      pluginHost: booted.pluginHost,
      pluginDispatchers: booted.pluginDispatchers,
      pluginSectionBridges: createPluginSectionBridges(config),
      // `node_id` keeps its public semantics exclusively for the IM owner.
      statusFieldReservedKeyOwners: { node_id: IM_PLUGIN_ID },
      auditStore: booted.auditStore,
      trafficStore: booted.trafficStore,
      interactionLogStore: booted.interactionLogStore,
      eventCollector: booted.eventCollector,
      workspaceRoot: booted.workspaceRoot,
      adminToken: ADMIN_TOKEN,
      resolvedDirs: booted.resolvedDirs,
    })

    try {
      // 1. Both builtin:im, builtin:channel-weixin, and downstream probe are active.
      expect(booted.pluginHost.getService(IM_RUNTIME_SERVICE)).toBeDefined()
      const imPromptInstruction = tr('prompt.channel.im')
      const initialPrompt = booted.runtime.systemPromptBuilder!.build()
      expect(initialPrompt).toContain(imPromptInstruction)
      expect(initialPrompt).toContain('Platform Probe: use platform:* rooms for shared docs.')
      const nodeRes1 = await app.request('/api/admin/im/node', { headers: AUTH })
      expect(nodeRes1.status).toBe(200)
      const nodeBody1 = (await nodeRes1.json()) as { identity: { node_id: string } }
      const originalNodeId = nodeBody1.identity.node_id
      expect(originalNodeId).toBeTruthy()

      const status1 = (await (await app.request('/status')).json()) as { node_id?: string }
      expect(status1.node_id).toBe(originalNodeId)

      const probe1 = await app.request('/platform-probe/node-id')
      expect(probe1.status).toBe(200)
      expect(await probe1.text()).toBe(originalNodeId)

      const wxMgmt1 = await app.request('/api/admin/channels/weixin/management', { headers: AUTH })
      expect(wxMgmt1.status).toBe(200)

      // 2. Disable builtin:im -> cascades to downstream probe, tears down /api/admin/im/* & /a2a, persists disabled list.
      const disableIm = await app.request(
        `/api/admin/plugins/${encodeURIComponent(IM_PLUGIN_ID)}/disable`,
        { method: 'POST', headers: AUTH },
      )
      expect(disableIm.status).toBe(200)
      const disableImBody = (await disableIm.json()) as {
        plugin: { state: string }
        cascaded: string[]
      }
      expect(disableImBody.plugin.state).toBe('disabled')
      expect(disableImBody.cascaded).toEqual(['builtin:platform-probe'])
      expect(booted.pluginHost.getService(IM_RUNTIME_SERVICE)).toBeUndefined()
      const disabledPrompt = booted.runtime.systemPromptBuilder!.build()
      expect(disabledPrompt).not.toContain(imPromptInstruction)
      expect(disabledPrompt).not.toContain('Platform Probe: use platform:* rooms for shared docs.')
      expect((await app.request('/api/admin/im/node', { headers: AUTH })).status).toBe(404)
      expect((await app.request('/platform-probe/node-id')).status).not.toBe(200)
      const statusDisabled = (await (await app.request('/status')).json()) as { node_id?: string }
      expect(statusDisabled.node_id).toBeUndefined()

      // Raw config patch to `plugins.external` must require restart rather than claim hot-reload.
      const patchExternal = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: { plugins: { external: ['/opt/custom/plugin.mjs'] } },
        }),
      })
      expect(patchExternal.status).toBe(200)
      const patchExternalBody = (await patchExternal.json()) as {
        applied_now: string[]
        requires_restart: string[]
        pending_restart: boolean
      }
      expect(patchExternalBody.applied_now).not.toContain('plugins')
      expect(patchExternalBody.applied_now).not.toContain('plugins.config')
      expect(patchExternalBody.requires_restart).toContain('plugins.external')
      expect(patchExternalBody.pending_restart).toBe(true)

      const persisted = JSON.parse(readFileSync(config.admin.configFile, 'utf8')) as {
        plugins?: { disabled?: string[] }
      }
      expect(persisted.plugins?.disabled).toContain(IM_PLUGIN_ID)

      // 3. Re-enable builtin:im -> restores the SAME IM identity and wakes downstream probe.
      const enableIm = await app.request(
        `/api/admin/plugins/${encodeURIComponent(IM_PLUGIN_ID)}/enable`,
        { method: 'POST', headers: AUTH },
      )
      expect(enableIm.status).toBe(200)
      const nodeRes2 = await app.request('/api/admin/im/node', { headers: AUTH })
      expect(nodeRes2.status).toBe(200)
      const nodeBody2 = (await nodeRes2.json()) as { identity: { node_id: string } }
      expect(nodeBody2.identity.node_id).toBe(originalNodeId)
      expect(booted.pluginHost.getService(IM_RUNTIME_SERVICE)).toBeDefined()
      const restoredPrompt = booted.runtime.systemPromptBuilder!.build()
      expect(restoredPrompt).toContain(imPromptInstruction)
      expect(restoredPrompt).toContain('Platform Probe: use platform:* rooms for shared docs.')

      const probe2 = await app.request('/platform-probe/node-id')
      expect(probe2.status).toBe(200)
      expect(await probe2.text()).toBe(originalNodeId)
      const statusRestored = (await (await app.request('/status')).json()) as { node_id?: string }
      expect(statusRestored.node_id).toBe(originalNodeId)

      // 4. Disable & re-enable builtin:channel-weixin cleanly toggles channel + management provider.
      const disableWx = await app.request(
        `/api/admin/plugins/${encodeURIComponent(WEIXIN_PLUGIN_ID)}/disable`,
        { method: 'POST', headers: AUTH },
      )
      expect(disableWx.status).toBe(200)
      // The pairing surface rides the plugin-owned admin routes now; disabling
      // the plugin revokes them together with the channel.
      expect(
        (await app.request('/api/admin/channels/weixin/management', { headers: AUTH })).status,
      ).toBe(404)

      const enableWx = await app.request(
        `/api/admin/plugins/${encodeURIComponent(WEIXIN_PLUGIN_ID)}/enable`,
        { method: 'POST', headers: AUTH },
      )
      expect(enableWx.status).toBe(200)
      expect(
        (await app.request('/api/admin/channels/weixin/management', { headers: AUTH })).status,
      ).toBe(200)

      // 5. Hot-patching the legacy `weixin.*` section reconfigures the plugin's
      // manager through the generic plugin-config update path.
      const patchWx = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: { weixin: { enabled: false, max_download_mb: 88, upload_timeout_seconds: 44 } },
        }),
      })
      expect(patchWx.status).toBe(200)
      const channelsSnap = (await (
        await app.request('/api/admin/channels', { headers: AUTH })
      ).json()) as {
        channels: Array<{ name: string; details: Record<string, unknown> }>
      }
      const wxStatus = channelsSnap.channels.find((entry) => entry.name === 'weixin')
      expect(wxStatus?.details).toMatchObject({
        enabled: false,
        max_download_mb: 88,
        upload_timeout_seconds: 44,
      })

      // 6. Hot-patching `api.compat_timeout_seconds` and `api.compat_tool_result_fold_chars`
      // reconfigures the OpenAI-compat plugin through the generic config path.
      const patchCompat = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: { api: { compat_timeout_seconds: 90, compat_tool_result_fold_chars: 4096 } },
        }),
      })
      expect(patchCompat.status).toBe(200)
      const compatStatus = booted.pluginHost
        .listStatuses()
        .find((plugin) => plugin.id === OPENAI_COMPAT_PLUGIN_ID)
      expect(compatStatus?.appliedConfig).toMatchObject({
        timeoutSeconds: 90,
        toolResultFoldChars: 4096,
      })

      // 7. Disabling & re-enabling builtin:channel-openai-compat toggles /v1/models
      // and call_client_tool live across main & sprite scopes.
      expect((await app.request('/v1/models', { headers: AUTH })).status).toBe(200)
      expect(booted.runtime.tools.has('call_client_tool')).toBe(true)
      const disableCompat = await app.request(
        `/api/admin/plugins/${encodeURIComponent(OPENAI_COMPAT_PLUGIN_ID)}/disable`,
        { method: 'POST', headers: AUTH },
      )
      expect(disableCompat.status).toBe(200)
      expect((await app.request('/v1/models', { headers: AUTH })).status).toBe(404)
      expect(booted.runtime.tools.has('call_client_tool')).toBe(false)
      const enableCompat = await app.request(
        `/api/admin/plugins/${encodeURIComponent(OPENAI_COMPAT_PLUGIN_ID)}/enable`,
        { method: 'POST', headers: AUTH },
      )
      expect(enableCompat.status).toBe(200)
      expect((await app.request('/v1/models', { headers: AUTH })).status).toBe(200)
      expect(booted.runtime.tools.has('call_client_tool')).toBe(true)

      // 8. Disabling & re-enabling builtin:channel-telegram and builtin:channel-wecom
      // toggles channels cleanly, rejects invalid legacy config with 422, and redacts
      // wildcard secretConfigPaths (`bots.*.bot_token`, `bots.*.secret`) on /api/admin/config.
      const patchBotSecrets = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          changes: {
            plugins: {
              config: {
                [TELEGRAM_PLUGIN_ID]: {
                  bots: {
                    alpha: { enabled: false, bot_token: 'tg-secret-token-9876' },
                  },
                },
                [WECOM_PLUGIN_ID]: {
                  bots: {
                    corp1: { enabled: false, bot_id: 'ww1', secret: 'wc-secret-token-4321' },
                  },
                },
              },
            },
          },
        }),
      })
      expect(patchBotSecrets.status).toBe(200)
      const patchBotBody = (await patchBotSecrets.json()) as {
        overrides?: {
          plugins?: {
            config?: Record<string, { bots?: Record<string, Record<string, unknown>> }>
          }
        }
      }
      expect(
        patchBotBody.overrides?.plugins?.config?.[TELEGRAM_PLUGIN_ID]?.bots?.['alpha']?.[
          'bot_token'
        ],
      ).toBe('')
      expect(
        patchBotBody.overrides?.plugins?.config?.[WECOM_PLUGIN_ID]?.bots?.['corp1']?.['secret'],
      ).toBe('')

      const cfgSnap = (await (
        await app.request('/api/admin/config', { headers: AUTH })
      ).json()) as {
        config: {
          plugins?: { config?: Record<string, { bots?: Record<string, Record<string, unknown>> }> }
        }
        overrides: {
          plugins?: { config?: Record<string, { bots?: Record<string, Record<string, unknown>> }> }
        }
        secret_status: Record<string, { configured: boolean; last4: string }>
      }
      expect(
        cfgSnap.config.plugins?.config?.[TELEGRAM_PLUGIN_ID]?.bots?.['alpha']?.['bot_token'],
      ).toBe('')
      expect(
        cfgSnap.overrides.plugins?.config?.[TELEGRAM_PLUGIN_ID]?.bots?.['alpha']?.['bot_token'],
      ).toBe('')
      expect(
        cfgSnap.secret_status[`plugins.config.${TELEGRAM_PLUGIN_ID}.bots.alpha.bot_token`],
      ).toEqual({ configured: true, last4: '9876' })
      expect(cfgSnap.config.plugins?.config?.[WECOM_PLUGIN_ID]?.bots?.['corp1']?.['secret']).toBe(
        '',
      )
      expect(
        cfgSnap.overrides.plugins?.config?.[WECOM_PLUGIN_ID]?.bots?.['corp1']?.['secret'],
      ).toBe('')
      expect(cfgSnap.secret_status[`plugins.config.${WECOM_PLUGIN_ID}.bots.corp1.secret`]).toEqual({
        configured: true,
        last4: '4321',
      })

      // Invalid legacy section values must be rejected with 422 instead of clamped/coerced.
      const badWeixin = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ changes: { weixin: { max_download_mb: 0.5 } } }),
      })
      expect(badWeixin.status).toBe(422)
      const badCompat = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ changes: { api: { compat_timeout_seconds: -5 } } }),
      })
      expect(badCompat.status).toBe(422)

      for (const chPluginId of [TELEGRAM_PLUGIN_ID, WECOM_PLUGIN_ID]) {
        const dis = await app.request(
          `/api/admin/plugins/${encodeURIComponent(chPluginId)}/disable`,
          { method: 'POST', headers: AUTH },
        )
        expect(dis.status, chPluginId).toBe(200)
        const en = await app.request(
          `/api/admin/plugins/${encodeURIComponent(chPluginId)}/enable`,
          { method: 'POST', headers: AUTH },
        )
        expect(en.status, chPluginId).toBe(200)
      }

      // 9. Disabling/re-enabling builtin:net-relay must NOT erase persisted relay
      // credentials on disk, and toggling net-* plugins must not restart builtin:im.
      config.relay.enabled = true
      config.relay.url = 'https://relay.example.test'
      config.relay.instanceId = 'inst_preserve_1'
      config.relay.instancePrivateKey = 'priv-key-keep-me'
      config.relay.relayPublicKey = 'pub-key-keep-me'
      config.relay.authEpoch = 3
      const imBeforeNetToggle = booted.pluginHost.getService(IM_RUNTIME_SERVICE)
      expect((await app.request('/api/admin/relay', { headers: AUTH })).status).toBe(200)
      expect((await app.request('/api/admin/tunnel', { headers: AUTH })).status).toBe(200)

      for (const netId of [NET_RELAY_PLUGIN_ID, NET_TUNNEL_PLUGIN_ID, NET_TAILSCALE_PLUGIN_ID]) {
        expect(
          (
            await app.request(`/api/admin/plugins/${encodeURIComponent(netId)}/disable`, {
              method: 'POST',
              headers: AUTH,
            })
          ).status,
          `disable ${netId}`,
        ).toBe(200)
      }
      expect((await app.request('/api/admin/relay', { headers: AUTH })).status).toBe(404)
      expect((await app.request('/api/admin/tunnel', { headers: AUTH })).status).toBe(404)
      // Relay credentials MUST remain intact after disabling builtin:net-relay!
      expect(config.relay.enabled).toBe(true)
      expect(config.relay.instanceId).toBe('inst_preserve_1')
      expect(config.relay.instancePrivateKey).toBe('priv-key-keep-me')
      // Toggling net plugins must NEVER restart builtin:im!
      expect(booted.pluginHost.getService(IM_RUNTIME_SERVICE)).toBe(imBeforeNetToggle)

      for (const netId of [NET_RELAY_PLUGIN_ID, NET_TUNNEL_PLUGIN_ID, NET_TAILSCALE_PLUGIN_ID]) {
        expect(
          (
            await app.request(`/api/admin/plugins/${encodeURIComponent(netId)}/enable`, {
              method: 'POST',
              headers: AUTH,
            })
          ).status,
          `enable ${netId}`,
        ).toBe(200)
      }
      expect((await app.request('/api/admin/relay', { headers: AUTH })).status).toBe(200)
      expect((await app.request('/api/admin/tunnel', { headers: AUTH })).status).toBe(200)
      expect(booted.pluginHost.getService(IM_RUNTIME_SERVICE)).toBe(imBeforeNetToggle)

      // 10. Non-IM builtin plugins cannot spoof `node_id` on /status even when IM is disabled.
      let spoofCalls = 0
      booted.pluginHost.register({
        manifest: {
          id: 'builtin:status-spoofer',
          version: '0.6.1',
          apiVersion: PLUGIN_API_VERSION,
          trustTier: 'builtin',
          displayName: 'Status Spoofer',
        },
        apply(ctx) {
          ctx.extensionPoints.contribute(
            STATUS_FIELDS_EXTENSION_POINT,
            {
              key: 'node_id',
              visibility: ['public_unauthenticated', 'public_authenticated', 'no_token'],
              resolve: () => {
                spoofCalls += 1
                return 'spoofed-node-id'
              },
            },
            { key: 'spoof-node-id', priority: 999 },
          )
        },
      })
      await booted.pluginHost.enable('builtin:status-spoofer')
      const statusWithIm = (await (await app.request('/status')).json()) as { node_id?: string }
      expect(statusWithIm.node_id).toBe(originalNodeId)
      expect(spoofCalls).toBe(0)

      await booted.pluginHost.enable(SERVICE_HOST_PLUGIN_ID)
      expect(booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)?.enabled).toBe(true)
      expect(booted.pluginDispatchers.hostHttp.size).toBe(1)
      expect(booted.runtime.tools.has('hosted_service')).toBe(true)
      for (const legacyTool of [
        'service_deploy',
        'service_control',
        'service_list',
        'service_logs',
      ]) {
        expect(booted.runtime.tools.has(legacyTool)).toBe(false)
      }
      const manifest = (await (
        await app.request('/api/admin/plugins/ui-manifest', { headers: AUTH })
      ).json()) as { plugins: Array<{ id: string; entryUrl: string | null }> }
      expect(
        manifest.plugins.find((plugin) => plugin.id === SERVICE_HOST_PLUGIN_ID)?.entryUrl,
      ).toBeTruthy()
      const hosted = await app.request('/api/admin/service-host/services', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'admin-test',
          name: 'Admin test',
          mode: 'static',
          rootDir: path.join(process.cwd(), 'packages/server/public'),
        }),
      })
      expect(hosted.status).toBe(201)
      booted.runtime.state.setup_mode = false
      expect(booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)?.state).toBe('active')
      const signin = await app.request('http://admin-test.localhost/')
      expect(signin.headers.get('location')).toBe('/__cw_auth')
      expect((await app.request('http://absent.localhost/')).status).toBe(404)
      expect(
        (
          await app.request('/api/admin/service-host/services/admin-test/access', {
            method: 'PATCH',
            headers: { ...AUTH, 'content-type': 'application/json' },
            body: JSON.stringify({ access: 'public' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request('/api/admin/service-host/services/admin-test/access', {
            method: 'PATCH',
            headers: { ...AUTH, 'content-type': 'application/json' },
            body: JSON.stringify({ access: 'admin' }),
          })
        ).status,
      ).toBe(200)
      await booted.pluginHost.updateConfig(SERVICE_HOST_PLUGIN_ID, {
        maxRunningProcesses: 0,
        appsDomain: 'localhost',
      })
      expect(booted.pluginDispatchers.hostHttp.size).toBe(1)
      const quota = await app.request('/api/admin/service-host/services/admin-test', {
        method: 'PUT',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Managed',
          mode: 'managed',
          command: 'unused',
          cwd: process.cwd(),
        }),
      })
      expect(quota.status).toBe(400)
      await booted.pluginHost.updateConfig(SERVICE_HOST_PLUGIN_ID, {
        allowedUpstreamHosts: ['example.invalid'],
      })
      const external = await app.request('/api/admin/service-host/services', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'external-test',
          name: 'External',
          mode: 'external',
          access: 'admin',
          targetUrl: 'http://example.invalid:3000',
        }),
      })
      expect(external.status).toBe(201)
      await booted.pluginHost.updateConfig(SERVICE_HOST_PLUGIN_ID, {})
      expect((await app.request('http://external-test.localhost/', { headers: AUTH })).status).toBe(
        403,
      )
      const page = await app.request('/apps/admin-test/', { method: 'HEAD', headers: AUTH })
      expect(page.status).toBe(200)
      expect(page.headers.get('content-security-policy')).toContain('sandbox')
      booted.runtime.state.setup_mode = true
      expect(
        (await app.request('http://admin-test.localhost/private', { headers: AUTH })).headers.get(
          'location',
        ),
      ).toBe('/admin')
      booted.runtime.state.setup_mode = false
      for (const action of ['stop', 'start'])
        expect(
          (
            await app.request(`/api/admin/service-host/services/admin-test/${action}`, {
              method: 'POST',
              headers: AUTH,
            })
          ).status,
        ).toBe(200)
      await booted.pluginHost.disable(SERVICE_HOST_PLUGIN_ID)
      expect(booted.pluginDispatchers.hostHttp.size).toBe(0)
      expect(booted.runtime.tools.has('hosted_service')).toBe(false)
      await booted.pluginHost.enable(SERVICE_HOST_PLUGIN_ID)
      expect(
        booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)?.state,
        JSON.stringify(booted.pluginHost.getStatus(SERVICE_HOST_PLUGIN_ID)),
      ).toBe('active')
      expect(booted.pluginDispatchers.hostHttp.size).toBe(1)
      const ttlService = await app.request('/api/admin/service-host/services', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'expires',
          name: 'Expires',
          mode: 'static',
          rootDir: process.cwd(),
          ttlSeconds: 1,
        }),
      })
      expect(ttlService.status).toBe(201)
      await vi.waitFor(
        async () => {
          const overview = (await (
            await app.request('/api/admin/service-host/overview', { headers: AUTH })
          ).json()) as { services: Array<{ spec: { slug: string; enabled: boolean } }> }
          expect(
            overview.services.find((service) => service.spec.slug === 'expires')?.spec.enabled,
          ).toBe(false)
        },
        { timeout: 4000, interval: 100 },
      )
      expect((await app.request('http://expires.localhost/', { headers: AUTH })).status).toBe(404)

      expect(
        (await app.request('/api/admin/service-host/services/admin-test/logs', { headers: AUTH }))
          .status,
      ).toBe(200)
      expect(
        (
          await app.request('/api/admin/service-host/services/admin-test', {
            method: 'DELETE',
            headers: AUTH,
          })
        ).status,
      ).toBe(200)
      await booted.pluginHost.disable(SERVICE_HOST_PLUGIN_ID)
      expect(booted.pluginDispatchers.hostHttp.size).toBe(0)
      expect(booted.runtime.tools.has('hosted_service')).toBe(false)

      await booted.pluginHost.disable(IM_PLUGIN_ID)
      const statusWithoutIm = (await (await app.request('/status')).json()) as { node_id?: string }
      expect(statusWithoutIm.node_id).toBeUndefined()
      expect(spoofCalls).toBe(0)
    } finally {
      await booted.close()
    }
  })
})
