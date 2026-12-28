import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PROMPT_INSTRUCTIONS_EXTENSION_POINT, loadConfig } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { PUBLIC_HTTP_SERVICE } from '@coworker/server-contracts'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createPluginSectionBridges } from '../src/plugins/channelConfigBridges.js'
import { OPENAI_COMPAT_PLUGIN_ID } from '@coworker/plugin-channel-openai-compat'
import { IM_PLUGIN_ID, IM_RUNTIME_SERVICE } from '@coworker/plugin-im'
import { WEIXIN_PLUGIN_ID } from '@coworker/plugin-channel-weixin'

const ADMIN_TOKEN = 'builtin-plugin-test-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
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
      expect(booted.channels.getManagement('weixin')).toBeUndefined()
      expect(
        (await app.request('/api/admin/channels/weixin/management', { headers: AUTH })).status,
      ).toBe(404)

      const enableWx = await app.request(
        `/api/admin/plugins/${encodeURIComponent(WEIXIN_PLUGIN_ID)}/enable`,
        { method: 'POST', headers: AUTH },
      )
      expect(enableWx.status).toBe(200)
      expect(booted.channels.getManagement('weixin')).toBeDefined()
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

      // 6. Hot-patching `api.compat_timeout_seconds` reconfigures the
      // OpenAI-compat plugin through the same generic config path.
      const patchCompat = await app.request('/api/admin/config', {
        method: 'PATCH',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ changes: { api: { compat_timeout_seconds: 90 } } }),
      })
      expect(patchCompat.status).toBe(200)
      const compatStatus = booted.pluginHost
        .listStatuses()
        .find((plugin) => plugin.id === OPENAI_COMPAT_PLUGIN_ID)
      expect(compatStatus?.appliedConfig).toMatchObject({ timeoutSeconds: 90 })
    } finally {
      await booted.close()
    }
  })
})
