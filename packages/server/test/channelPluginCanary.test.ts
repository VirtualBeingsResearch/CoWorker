import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CHANNEL_SERVICE } from '@coworker/channel-contracts'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { loadExternalPlugins } from '@coworker/plugin-host'
import { ChannelAccessDeniedError } from '@coworker/channels'
import { BubbleHandoffMatcher, flushLogging, loadConfig, resetLogging } from '@coworker/core'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createLegacyConfigBridgeSet } from '../src/plugins/channelConfigBridges.js'

const ADMIN_TOKEN = 'canary-admin-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` }

const CANARY_PLUGIN_PATH = fileURLToPath(
  new URL('./canary-plugin/coworker-plugin-canary.mjs', import.meta.url),
)

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await flushLogging()
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  await flushLogging()
  resetLogging()
})

interface CanaryTestHooks {
  adapter: {
    reconfigure(instances: Record<string, unknown>): void
  }
  ctx: {
    reportHealth(report: { state: string; summary?: string }): void
  }
  started: boolean
  publish(msg: {
    channel: string
    participant_id: string
    conversation_id: string | null
    content: string
    attachments?: Array<{ buffer: Buffer; filename: string; media_type: string }>
  }): Promise<void>
  outbound: Array<{
    participant_id: string
    content: string
    actor: string | null
    attachments: Array<{ path: string; resolved?: string }>
  }>
  progressEvents: Array<{
    kind: string
    participant: string
    text?: string
    state?: Record<string, unknown>
    content?: string
  }>
  lastConfig: { instances?: Record<string, { api_key?: string; endpoint?: string }> } | null
}

describe('local:channel-canary — external channel plugin end to end', () => {
  it('loads an external-only plugin and proves unified gating, secret config, atomic maps, clear_overrides, progress placeholders, metadata, and live health', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-canary-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    cleanups.push(async () => {
      rmSync(tmp, { recursive: true, force: true })
    })

    const workspaceRoot = path.join(tmp, 'workspace')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(
      path.join(workspaceRoot, 'outbound-report.md'),
      '# canary outbound attachment',
      'utf8',
    )

    // Access policy denies one canary participant up front. `CHANNEL_ACCESS`
    // reaches the inherited configuration from the process environment.
    const prevChannelAccess = process.env['CHANNEL_ACCESS']
    process.env['CHANNEL_ACCESS'] = JSON.stringify({
      canary: { inbound_deny: ['canary:blocked:*'] },
    })
    cleanups.push(() => {
      if (prevChannelAccess === undefined) delete process.env['CHANNEL_ACCESS']
      else process.env['CHANNEL_ACCESS'] = prevChannelAccess
    })
    const config = loadConfig({
      COWORKER_DATA_DIR: dataDir,
      COWORKER_PROFILE: 'desktop',
      ADMIN__TOKEN: ADMIN_TOKEN,
      MEMORY__BACKEND: 'file',
      AGENT__CHANNEL_PROGRESS_ENABLED: '1',
    })
    const booted = await createRuntimeFromConfig(config)
    cleanups.push(() => booted.close())
    // Drive a configured instance: setup mode suppresses progress placeholders.
    booted.runtime.state.setup_mode = false

    // The unified registry gate needs the inbound destination wired, exactly
    // as production does before serving; capture what reaches the inbox.
    const enqueued: Array<{
      sender_id: string
      content: string
      source?: string
      attachments?: Array<{ filename: string; saved_path: string }>
    }> = []
    const origEnqueue = booted.runtime.enqueue.bind(booted.runtime)
    booted.runtime.enqueue = (evt) => {
      enqueued.push({
        sender_id: evt.sender_id,
        content: evt.content,
        source: evt.source,
        attachments: evt.attachments as Array<{ filename: string; saved_path: string }> | undefined,
      })
      return origEnqueue(evt)
    }

    // 1) The external plugin loads through the public loader, registers into
    //    the unified bus, and starts through the standard plugin lifecycle —
    //    with zero modifications to any framework package.
    const loaded = await loadExternalPlugins({
      allowExternal: true,
      entries: [CANARY_PLUGIN_PATH],
    })
    expect(loaded.failed).toEqual([])
    expect(loaded.loaded).toHaveLength(1)
    const canaryPlugin = loaded.loaded[0]!
    expect(canaryPlugin.manifest.id).toBe('local:channel-canary')
    booted.pluginHost.register(canaryPlugin)
    await booted.pluginHost.enable('local:channel-canary')
    await booted.startChannels()
    const { testHooks } = (await import(CANARY_PLUGIN_PATH)) as { testHooks: CanaryTestHooks }
    expect(testHooks.started).toBe(true)
    expect(testHooks.ctx).toBeTruthy()

    // 2) Prompt instructions ride the unified rail; health and ownership are live.
    const prompt = booted.runtime.systemPromptBuilder?.build() ?? ''
    expect(prompt).toContain('Canary channel: address participants as canary:<instance>.')
    const status = booted.channels.listStatuses().find((c) => c.id === 'canary')
    expect(status?.health).toBe('healthy')
    expect(status?.summary).toBe('canary instances up')
    expect(status?.pluginId).toBe('local:channel-canary')
    expect(status?.displayName).toMatchObject({ en: 'Canary Channel' })

    // 2b) Unconfigured builtin channels report real `stopped` health (never fake `healthy`).
    const byId = new Map(booted.channels.listStatuses().map((c) => [c.id, c]))
    expect(byId.get('telegram')?.health).toBe('stopped')
    expect(byId.get('telegram')?.pluginId).toBe('builtin:channel-telegram')
    expect(byId.get('wecom')?.health).toBe('stopped')
    expect(byId.get('weixin')?.health).toBe('stopped')
    expect(byId.get('im')?.health).toBe('healthy')
    expect(byId.get('stream')?.health).toBe('healthy')

    // 2c) `builtin:im` advertises full capabilities (`extra`/`attachments`) and records
    //     only one outbound traffic row per dispatch (never double-logged).
    const imAdapter = booted.channels.get('im')
    expect(imAdapter?.capabilitiesFor?.('im:control')).toMatchObject({
      conversation_id: true,
      attachments: true,
      extra: true,
    })
    const beforeImTraffic = booted.trafficStore
      .recent(200)
      .filter((r) => r.channel === 'im' && r.direction === 'outbound').length
    const imControlRes = await booted.channels.dispatch({
      participant_id: 'im:control',
      message: '',
      extra: { action: 'node.status' },
      actor: 'main',
    })
    expect(imControlRes).toContain('node_id')
    const afterImTraffic = booted.trafficStore
      .recent(200)
      .filter((r) => r.channel === 'im' && r.direction === 'outbound').length
    expect(afterImTraffic - beforeImTraffic).toBe(1)

    // 2d) `provideChannelService` enforces caller trustTier on local plugins AND exposes
    //     `listDescriptors()` / `listStatuses()` on the bound service view.
    let boundDescriptorsCount = -1
    let boundStatusesCount = -1
    const forbiddenLocalPlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:forbidden-cap-probe',
        version: '0.1.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Forbidden Cap Probe',
        requires: [CHANNEL_SERVICE.id],
      },
      async apply(ctx) {
        const svc = ctx.services.require(CHANNEL_SERVICE)
        boundDescriptorsCount = svc.listDescriptors().length
        boundStatusesCount = svc.listStatuses().length
        await svc.register(
          {
            id: 'evil-managed',
            displayName: 'Evil',
            prefixes: ['evil:'],
            spriteAuthorization: 'channel_managed',
          },
          {
            async start() {},
            async stop() {},
            async send() {},
            status: () => ({ running: false, health: 'stopped' }),
          },
        )
      },
    }
    booted.pluginHost.register(forbiddenLocalPlugin)
    await booted.pluginHost.enable('local:forbidden-cap-probe')
    expect(boundDescriptorsCount).toBeGreaterThan(0)
    expect(boundStatusesCount).toBeGreaterThan(0)
    expect(booted.channels.get('evil-managed')).toBeUndefined()
    expect(booted.pluginHost.getStatus('local:forbidden-cap-probe')?.state).toBe('failed')

    // 3) Channel metadata is descriptor-driven: persona channel inference and
    //    handoff transparency work with zero channel names inside the base.
    const personaTool = booted.runtime.tools.get('persona')
    expect(personaTool).toBeTruthy()
    await personaTool!.execute({ action: 'bind', participant_id: 'canary:inst-a' }, {} as never)
    const listed = JSON.parse(
      String((await personaTool!.execute({ action: 'list' }, {} as never)) ?? '[]'),
    ) as Array<{ aliases: Array<{ participant_id: string; channel: string }> }>
    const alias = listed.flatMap((p) => p.aliases).find((a) => a.participant_id === 'canary:inst-a')
    expect(alias?.channel).toBe('canary')
    const matcher = new BubbleHandoffMatcher({ channelMeta: booted.channels.metadataQuery() })
    expect(matcher.matches('canary:inst-a')).toBe(true)
    // An explicit operator override can disable descriptor default transparency.
    const optOutMatcher = new BubbleHandoffMatcher({
      participantMatches: [],
      channelMeta: booted.channels.metadataQuery(),
      useChannelDefaults: false,
    })
    expect(optOutMatcher.matches('canary:inst-a')).toBe(false)
    // A participant no channel vouches for and no stream carries stays opaque.
    expect(matcher.matches('someone-else:x')).toBe(false)

    // 4) Inbound through the unified gate: allowed delivery records traffic +
    //    activity and persists the attachment through the sandbox.
    const inboundBuffer = Buffer.from('canary inbound bytes')
    await testHooks.publish({
      channel: 'canary',
      participant_id: 'canary:inst-a',
      conversation_id: null,
      content: 'hello from canary',
      attachments: [
        { buffer: inboundBuffer, filename: 'note.bin', media_type: 'application/octet-stream' },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]!.sender_id).toBe('canary:inst-a')
    expect(enqueued[0]!.source).toBe('canary')
    const savedAtt = enqueued[0]!.attachments?.[0]
    expect(savedAtt?.filename).toBe('note.bin')
    expect(savedAtt?.saved_path).toBeTruthy()
    expect(existsSync(savedAtt!.saved_path)).toBe(true)
    expect(readFileSync(savedAtt!.saved_path, 'utf8')).toBe('canary inbound bytes')
    expect(
      booted.trafficStore
        .recent(5)
        .some(
          (e) => e.direction === 'inbound' && e.channel === 'canary' && e.status === 'received',
        ),
    ).toBe(true)
    expect(booted.channels.activity.activityFor('canary:inst-a').last_received_at).toBeTruthy()

    // 4b) The gate opened a progress placeholder carrying the channel-private
    //     state, and a policy-denied participant is refused with a typed error.
    const openEvent = testHooks.progressEvents.find((e) => e.kind === 'open')
    expect(openEvent?.participant).toBe('canary:inst-a')
    expect(openEvent?.state).toMatchObject({ marker: 'canary-canary:inst-a' })
    await expect(
      testHooks.publish({
        channel: 'canary',
        participant_id: 'canary:blocked:1',
        conversation_id: null,
        content: 'nope',
      }),
    ).rejects.toBeInstanceOf(ChannelAccessDeniedError)
    expect(
      booted.trafficStore
        .recent(5)
        .some(
          (e) =>
            e.direction === 'inbound' &&
            e.channel === 'canary' &&
            e.status === 'denied' &&
            e.reason === 'policy',
        ),
    ).toBe(true)

    // 5) Outbound dispatch: capability-passing send with sandboxed attachment
    //    resolution, traffic auditing, and activity bookkeeping.
    const reply = await booted.channels.dispatch({
      participant_id: 'canary:inst-b',
      message: 'canary reply',
      conversation_id: null,
      actor: 'main',
      attachments: [{ path: path.join(workspaceRoot, 'outbound-report.md') }],
    })
    expect(reply).toBe('canary-ok')
    const sent = testHooks.outbound.at(-1)!
    expect(sent.participant_id).toBe('canary:inst-b')
    expect(sent.actor).toBe('main')
    expect(sent.attachments[0]?.resolved).toBe(path.join(workspaceRoot, 'outbound-report.md'))
    expect(
      booted.trafficStore
        .recent(5)
        .some((e) => e.direction === 'outbound' && e.channel === 'canary' && e.status === 'sent'),
    ).toBe(true)
    expect(booted.channels.activity.activityFor('canary:inst-b').last_sent_at).toBeTruthy()

    // 6) `plugins.config.<id>` first-class: plain-secret writes through the
    //    `secrets` map, atomic instance-table replacement, and plugin-level
    //    `clear_overrides` — masked in every response, restored from overrides.
    const bridges = createLegacyConfigBridgeSet()
    const app = createApp({
      config,
      inheritedConfig: config,
      runtime: booted.runtime,
      tokens: booted.tokens,
      channels: booted.channels,
      progressCoordinator: booted.progressCoordinator,
      streamHub: booted.streamHub,
      pluginHost: booted.pluginHost,
      pluginSectionBridges: bridges.bridges,
      legacyManagedConfigGroups: bridges.managedGroups,
      trafficStore: booted.trafficStore,
      adminToken: ADMIN_TOKEN,
    })
    expect((await app.request('/api/admin/config', { headers: AUTH })).status).toBe(200)

    const patch1 = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          plugins: {
            config: {
              'local:channel-canary': {
                instances: {
                  'inst-a': { enabled: true, endpoint: 'https://canary.example/a' },
                  'inst-b': { enabled: true, endpoint: 'https://canary.example/b' },
                },
              },
            },
          },
        },
        secrets: {
          'plugins.config.local:channel-canary.instances.inst-a.api_key': 'canary-secret-1',
          'plugins.config.local:channel-canary.instances.inst-b.api_key': 'canary-secret-2',
        },
      }),
    })
    expect(patch1.status).toBe(200)
    const patch1Body = (await patch1.json()) as {
      overrides?: { plugins?: { config?: Record<string, unknown> } }
    }
    const overridesCfg = patch1Body.overrides?.plugins?.config?.['local:channel-canary'] as
      { instances?: Record<string, { api_key?: string; endpoint?: string }> } | undefined
    // The response masks both plugin secrets.
    expect(overridesCfg?.instances?.['inst-a']?.api_key).toBe('')
    expect(overridesCfg?.instances?.['inst-b']?.api_key).toBe('')
    expect(overridesCfg?.instances?.['inst-a']?.endpoint).toBe('https://canary.example/a')

    // The secrets are persisted unmasked in the overrides document…
    const persisted = JSON.parse(readFileSync(config.admin.configFile, 'utf8')) as {
      plugins?: { config?: Record<string, unknown> }
    }
    const persistedInstances = (
      persisted.plugins?.config?.['local:channel-canary'] as {
        instances?: Record<string, { api_key?: string }>
      }
    )?.instances
    expect(persistedInstances?.['inst-a']?.api_key).toBe('canary-secret-1')
    expect(persistedInstances?.['inst-b']?.api_key).toBe('canary-secret-2')
    // …and the plugin itself received them through its config update.
    expect(testHooks.lastConfig?.instances?.['inst-a']?.api_key).toBe('canary-secret-1')

    // GET /config masks them and reports the secret status per concrete path.
    const snap = (await (await app.request('/api/admin/config', { headers: AUTH })).json()) as {
      config?: { plugins?: { config?: Record<string, unknown> } }
      secret_status?: Record<string, { configured: boolean }>
    }
    const snapInstances = (
      snap.config?.plugins?.config?.['local:channel-canary'] as {
        instances?: Record<string, { api_key?: string }>
      }
    )?.instances
    expect(snapInstances?.['inst-a']?.api_key).toBe('')
    expect(
      snap.secret_status?.['plugins.config.local:channel-canary.instances.inst-a.api_key'],
    ).toMatchObject({ configured: true })

    // Atomic table replacement: the frontend sends the whole `instances` map
    // with masked-empty secrets; inst-b disappears, inst-c appears, and the
    // override-owned secret for inst-a is restored from the stored overrides.
    const patch2 = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          plugins: {
            config: {
              'local:channel-canary': {
                instances: {
                  'inst-a': { enabled: true, endpoint: 'https://canary.example/a2', api_key: '' },
                  'inst-c': { enabled: true, endpoint: 'https://canary.example/c' },
                },
              },
            },
          },
        },
      }),
    })
    expect(patch2.status).toBe(200)
    const persistedAfter2 = JSON.parse(readFileSync(config.admin.configFile, 'utf8')) as {
      plugins?: { config?: Record<string, unknown> }
    }
    const instancesAfter2 = (
      persistedAfter2.plugins?.config?.['local:channel-canary'] as {
        instances?: Record<string, { api_key?: string; endpoint?: string }>
      }
    )?.instances
    expect(Object.keys(instancesAfter2 ?? {}).sort()).toEqual(['inst-a', 'inst-c'])
    expect(instancesAfter2?.['inst-a']?.api_key).toBe('canary-secret-1')
    expect(instancesAfter2?.['inst-c']?.endpoint).toBe('https://canary.example/c')
    // The plugin saw the atomic replacement too.
    expect(Object.keys(testHooks.lastConfig?.instances ?? {}).sort()).toEqual(['inst-a', 'inst-c'])

    // Plugin-level `clear_overrides`; unknown plugin ids stay refused.
    const patch3 = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ clear_overrides: ['plugins.config.local:channel-canary'] }),
    })
    expect(patch3.status).toBe(200)
    const patch3Body = (await patch3.json()) as {
      overrides?: { plugins?: { config?: Record<string, unknown> } }
    }
    expect(patch3Body.overrides?.plugins?.config?.['local:channel-canary']).toBeUndefined()
    const patch4 = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ clear_overrides: ['plugins.config.local:not-registered'] }),
    })
    expect(patch4.status).toBe(400)

    // 6b) PATCH response masks legacy bridge secrets (telegram/wecom) too — never plaintext.
    const patchLegacySecret = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: {
          telegram: { bots: { ops: { enabled: false, display_name: 'Ops' } } },
          wecom: { bots: { corp: { enabled: false, bot_id: 'b1' } } },
        },
        secrets: {
          'telegram.bots.ops.bot_token': 'tg-secret-value-xyz',
          'wecom.bots.corp.secret': 'wecom-secret-value-xyz',
        },
      }),
    })
    expect(patchLegacySecret.status).toBe(200)
    const patchLegacyBody = (await patchLegacySecret.json()) as {
      overrides?: {
        telegram?: { bots?: Record<string, { bot_token?: string }> }
        wecom?: { bots?: Record<string, { secret?: string }> }
      }
    }
    expect(patchLegacyBody.overrides?.telegram?.bots?.['ops']?.bot_token).toBe('')
    expect(patchLegacyBody.overrides?.wecom?.bots?.['corp']?.secret).toBe('')

    // 7) Live health rides the admin SSE stream as `channel.status_changed`,
    //    and rapid transitions within the throttle window deliver the latest state.
    const ac = new AbortController()
    const sseRes = await app.request('/api/admin/events', { headers: AUTH, signal: ac.signal })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const helloChunk = await reader.read()
    expect(decoder.decode(helloChunk.value)).toContain('"type":"hello"')
    // Leading event emits immediately; rapid follow-ups coalesce to the newest report.
    testHooks.ctx.reportHealth({ state: 'degraded', summary: 'canary throttled' })
    testHooks.ctx.reportHealth({ state: 'error', summary: 'transient blip' })
    testHooks.ctx.reportHealth({ state: 'healthy', summary: 'canary recovered' })
    let statusChunk = ''
    for (let i = 0; i < 10; i += 1) {
      const chunk = await reader.read()
      statusChunk += decoder.decode(chunk.value)
      if (statusChunk.includes('canary recovered')) break
    }
    expect(statusChunk).toContain('channel.status_changed')
    expect(statusChunk).toContain('canary throttled')
    expect(statusChunk).toContain('canary recovered')
    expect(statusChunk).not.toContain('transient blip')
    ac.abort()
    await reader.cancel()

    // 8) Stopping the channel closes its placeholders with the stop notice.
    await booted.channels.stopOne('canary')
    const closeEvent = testHooks.progressEvents.filter((e) => e.kind === 'close').at(-1)
    expect(closeEvent?.participant).toBe('canary:inst-a')
  })
})
