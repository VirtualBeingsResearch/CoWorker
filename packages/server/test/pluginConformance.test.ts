import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CommunicationTokenRegistry,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  ToolRegistry,
  ToolScopeRegistry,
  createCoreProvider,
  loadConfig,
  type AgentRuntime,
  type RuntimeConfig,
} from '@coworker/core'
import { ChannelRegistry, createChannelProvider } from '@coworker/channels'
import { createI18nProvider } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type ExtensionPointToken,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import {
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  STATUS_FIELDS_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
} from '@coworker/server-contracts'
import {
  createOpenAiCompatChannelPlugin,
  OPENAI_COMPAT_PLUGIN_ID,
} from '@coworker/plugin-channel-openai-compat'
import { createTelegramChannelPlugin, TELEGRAM_PLUGIN_ID } from '@coworker/plugin-channel-telegram'
import { createWeComChannelPlugin, WECOM_PLUGIN_ID } from '@coworker/plugin-channel-wecom'
import { createWeixinPlugin, WEIXIN_PLUGIN_ID } from '@coworker/plugin-channel-weixin'
import { createImPlugin, IM_PLUGIN_ID } from '@coworker/plugin-im'
import {
  createNetRelayPlugin,
  NET_RELAY_PLUGIN_ID,
  type RelayClient,
} from '@coworker/plugin-net-relay'
import { createNetTailscalePlugin } from '@coworker/plugin-net-tailscale'
import {
  createNetTunnelPlugin,
  NET_TUNNEL_PLUGIN_ID,
  type TunnelManager,
} from '@coworker/plugin-net-tunnel'
import { createServiceHostPlugin, SERVICE_HOST_PLUGIN_ID } from '@coworker/plugin-service-host'
import { createToolBrowserPlugin } from '@coworker/plugin-tool-browser'
import { createToolCodeExecPlugin } from '@coworker/plugin-tool-code-exec'
import { createToolScriptPlugin, TOOL_SCRIPT_PLUGIN_ID } from '@coworker/plugin-tool-script'
import {
  createToolWebSearchPlugin,
  TOOL_WEB_SEARCH_PLUGIN_ID,
} from '@coworker/plugin-tool-web-search'
import {
  createServerProvider,
  resolvePromptInstructionEntries,
  ServerPluginDispatchers,
} from '../src/plugins/index.js'
import { createStreamChannelPlugin } from '../src/plugins/streamChannelPlugin.js'
import type { StreamChannelAdapter } from '../src/streamHub.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins')
const SECRET_SENTINEL = 'sk-conformance-secret-9f8e7d6c'

const tempDirs: string[] = []
const activeFixtures: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeFixtures.length > 0) {
    await activeFixtures.pop()!()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function silentLogger(): PluginLogger {
  const logger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  }
  return logger
}

interface FixtureContext {
  readonly dataDir: string
  readonly workspaceRoot: string
  readonly config: RuntimeConfig
  readonly tokens: CommunicationTokenRegistry
}

interface ConformanceFixture {
  readonly host: CoworkerPluginHost
  readonly plugin: CoworkerPlugin<unknown>
  readonly dispatchers: ServerPluginDispatchers
  readonly channels: ChannelRegistry
  readonly toolRegistry: ToolRegistry
  readonly providerServiceIds: Set<string>
  readonly dispose: () => Promise<void>
}

const VALID_CONFIGS: Record<string, Record<string, unknown>> = {
  [OPENAI_COMPAT_PLUGIN_ID]: { timeoutSeconds: 120, toolResultFoldChars: 1500 },
  [TELEGRAM_PLUGIN_ID]: {
    bots: { 'conf-bot': { enabled: false, bot_token: SECRET_SENTINEL } },
  },
  [WECOM_PLUGIN_ID]: {
    bots: { 'conf-bot': { enabled: false, secret: SECRET_SENTINEL } },
  },
  [WEIXIN_PLUGIN_ID]: {
    enabled: false,
    maxDownloadMb: 32,
    maxUploadMb: 64,
    uploadTimeoutSeconds: 45,
  },
  [SERVICE_HOST_PLUGIN_ID]: { maxServices: 12, maxRunningProcesses: 2 },
  [TOOL_SCRIPT_PLUGIN_ID]: { maxCalls: 42 },
  [TOOL_WEB_SEARCH_PLUGIN_ID]: { tavilyApiKey: SECRET_SENTINEL, timeoutSeconds: 9 },
  [NET_RELAY_PLUGIN_ID]: { enabled: false, instance_private_key: SECRET_SENTINEL },
  [NET_TUNNEL_PLUGIN_ID]: { mode: 'off', token: SECRET_SENTINEL },
}

const HOT_CONFIG_UPDATES: Record<string, Record<string, unknown>> = {
  [TOOL_SCRIPT_PLUGIN_ID]: {
    maxCalls: 88,
    maxConcurrency: 4,
    defaultTimeoutSeconds: 45,
    maxTimeoutSeconds: 180,
  },
  [TOOL_WEB_SEARCH_PLUGIN_ID]: {
    strategy: 'fixed',
    provider: 'tavily',
    tavilyApiKey: SECRET_SENTINEL,
    bochaApiKey: SECRET_SENTINEL,
    timeoutSeconds: 15,
  },
}

const INVALID_CONFIGS: Record<string, Record<string, unknown>> = {
  [OPENAI_COMPAT_PLUGIN_ID]: { timeoutSeconds: 0 },
  [TELEGRAM_PLUGIN_ID]: { bots: 'not-a-map' },
  [WECOM_PLUGIN_ID]: { bots: [] },
  [WEIXIN_PLUGIN_ID]: { enabled: 'yes', maxDownloadMb: 0 },
  [SERVICE_HOST_PLUGIN_ID]: { maxServices: 0 },
  [TOOL_SCRIPT_PLUGIN_ID]: { maxCalls: -1 },
  [TOOL_WEB_SEARCH_PLUGIN_ID]: { strategy: 'not-a-strategy' },
  [NET_RELAY_PLUGIN_ID]: { enabled: 'yes' },
  [NET_TUNNEL_PLUGIN_ID]: { mode: 'bogus' },
  'builtin:im': { unexpected: true },
  'builtin:net-tailscale': { refreshIntervalMs: 10 },
  'builtin:tool-browser': { unexpected: true },
  'builtin:tool-code-exec': { codeHardTimeout: 0 },
}

function blockedFetch(): typeof fetch {
  return (async () => {
    throw new Error('conformance fixture does not allow network requests')
  }) as unknown as typeof fetch
}

function fakeRelayClient(): RelayClient {
  return {
    snapshot: () => ({
      enabled: false,
      status: 'disabled',
      relay_url: '',
      public_base_url: '',
      connected: false,
    }),
    start: async () => undefined,
    stop: async () => undefined,
    setDispatchRequest: () => undefined,
    enroll: async () => ({}),
    test: async () => ({}),
    reconnect: async () => undefined,
    rotateToken: async () => ({}),
    disconnect: async () => undefined,
  } as unknown as RelayClient
}

function fakeTunnelManager(): TunnelManager {
  const snapshot = {
    mode: 'off',
    configured: false,
    phase: 'stopped',
    url: '',
    public_url: '',
    token_configured: false,
    protocol: 'auto',
  }
  return {
    url: '',
    snapshot: () => snapshot,
    stop: async () => undefined,
    refreshBinary: async () => undefined,
    connect: async () => snapshot,
    reconnect: async () => snapshot,
    test: async () => ({}),
    startFromConfig: async () => undefined,
  } as unknown as TunnelManager
}

const PLUGIN_FACTORIES: Record<string, (context: FixtureContext) => CoworkerPlugin<unknown>> = {
  'channel-openai-compat': (context) =>
    createOpenAiCompatChannelPlugin({
      runtime: {} as AgentRuntime,
      tokens: context.tokens,
      dataDir: context.dataDir,
    }),
  'channel-telegram': () => createTelegramChannelPlugin(),
  'channel-wecom': () => createWeComChannelPlugin(),
  'channel-weixin': (context) =>
    createWeixinPlugin({
      dataDir: context.dataDir,
      stateDir: path.join(context.dataDir, 'memory'),
      workspaceRoot: context.workspaceRoot,
    }),
  im: (context) => createImPlugin({ imDataDir: context.dataDir }),
  'net-relay': (context) =>
    createNetRelayPlugin({
      config: context.config,
      tokens: context.tokens,
      createRelayClient: () => fakeRelayClient(),
    }),
  'net-tailscale': () =>
    createNetTailscalePlugin({
      detectCandidates: async () => [],
    }),
  'net-tunnel': (context) =>
    createNetTunnelPlugin({
      config: context.config,
      port: 43123,
      dataDir: context.dataDir,
      isCommunicationTokenExplicit: () => true,
      isSetupComplete: () => true,
      getQrEndpoint: () => 'https://example.invalid',
      createTunnelManager: () => fakeTunnelManager(),
    }),
  'service-host': (context) =>
    createServiceHostPlugin({
      tokens: context.tokens,
      adminToken: () => 'conformance-admin-token',
      serverPort: 43123,
    }),
  'tool-browser': (context) => createToolBrowserPlugin({ dataDir: context.dataDir }),
  'tool-code-exec': () => createToolCodeExecPlugin(),
  'tool-script': () => createToolScriptPlugin(),
  'tool-web-search': () =>
    createToolWebSearchPlugin({
      fetchImpl: blockedFetch(),
    }),
}

function scannedPluginSlugs(): string[] {
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

function readPluginPackageVersion(slug: string): string {
  const manifest = JSON.parse(
    readFileSync(path.join(PLUGINS_DIR, slug, 'package.json'), 'utf8'),
  ) as { version?: unknown }
  return typeof manifest.version === 'string' ? manifest.version : ''
}

/** Collects leaf values at a dot-separated path; `*` matches every map entry or array item. */
function valuesAtPath(value: unknown, relPath: string): unknown[] {
  const parts = relPath.split('.').filter(Boolean)
  const walk = (cursor: unknown, remaining: string[]): unknown[] => {
    const head = remaining[0]
    if (head === undefined) return [cursor]
    if (head === '*') {
      if (!cursor || typeof cursor !== 'object') return []
      return Object.values(cursor as Record<string, unknown>).flatMap((item) =>
        walk(item, remaining.slice(1)),
      )
    }
    if (!cursor || typeof cursor !== 'object') return []
    const rec = cursor as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(rec, head)) return []
    return walk(rec[head], remaining.slice(1))
  }
  return walk(value, parts)
}

function contributionSnapshot(fixture: {
  host: CoworkerPluginHost
  dispatchers: ServerPluginDispatchers
  channels: ChannelRegistry
  toolRegistry: ToolRegistry
}): Record<string, unknown> {
  const { host, dispatchers, channels, toolRegistry } = fixture
  const extensionEntries = (token: ExtensionPointToken<unknown>, keepOrder = false) => {
    const items = host.extensionPoints
      .listEntries(token)
      .map((entry) => `${entry.pluginId}:${entry.key}`)
    return keepOrder ? items : items.sort()
  }
  return {
    publicRoutes: dispatchers.publicHttp
      .listRoutes()
      .map((route) => `${route.pluginId} ${route.method} ${route.path}`)
      .sort(),
    adminRoutes: dispatchers.adminHttp
      .listRoutes()
      .map((route) => `${route.pluginId} ${route.method} ${route.path}`)
      .sort(),
    upgradeRoutes: dispatchers.upgrades.size,
    hostHttpRoutes: dispatchers.hostHttp.size,
    hostUpgradeRoutes: dispatchers.hostUpgrades.size,
    // Keep exact runtime order (no `.sort()`) to guard prompt-cache prefix determinism.
    tools: toolRegistry.definitions().map((definition) => definition.name),
    channels: channels
      .listChannelDescriptors()
      .map((descriptor) => descriptor.id)
      .sort(),
    promptInstructions: extensionEntries(PROMPT_INSTRUCTIONS_EXTENSION_POINT, true),
    webUi: extensionEntries(WEB_UI_EXTENSION_POINT),
    runtimeDiagnostics: extensionEntries(RUNTIME_DIAGNOSTICS_EXTENSION_POINT),
    networkCandidates: extensionEntries(NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT),
    statusFields: extensionEntries(STATUS_FIELDS_EXTENSION_POINT),
  }
}

function createFixture(slug: string): ConformanceFixture {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), `coworker-conformance-${slug}-`))
  tempDirs.push(dataDir)
  const workspaceRoot = path.join(dataDir, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  const config = loadConfig({
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    MEMORY__BACKEND: 'file',
    ADMIN__TOKEN: 'conformance-admin-token',
  })
  const tokens = new CommunicationTokenRegistry({
    primaryToken: 'conformance-token',
    explicit: true,
  })

  const dispatchers = new ServerPluginDispatchers({
    getReservedPrimaryHosts: () => ['localhost', '127.0.0.1'],
    publicReservedOwners: [
      { prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID },
      { prefix: '/a2a', ownerPluginId: IM_PLUGIN_ID },
    ],
    adminReservedOwners: [
      { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
      { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
      { prefix: '/im', ownerPluginId: IM_PLUGIN_ID },
      { prefix: '/channels/weixin', ownerPluginId: WEIXIN_PLUGIN_ID },
    ],
  })
  const channels = new ChannelRegistry()
  const toolRegistry = new ToolRegistry()
  const toolScopes = new ToolScopeRegistry()
  const mainScope = toolScopes.openScope(
    { kind: 'main', scopeId: 'main', workspaceRoot },
    toolRegistry,
  )

  const coreProvider = createCoreProvider({ toolRegistry, toolScopes })
  const channelProvider = createChannelProvider({ registry: channels })
  const i18nProvider = createI18nProvider()
  const serverProvider = createServerProvider({
    dispatchers,
    dataDir,
    workspaceRoot,
    serverInfo: {
      identityName: () => 'conformance-host',
      listActiveSpriteIds: () => [],
      publicEndpoints: () => ['http://127.0.0.1:43123'],
      isSetupMode: () => false,
    },
  })
  const providerServiceIds = new Set(
    [coreProvider, channelProvider, i18nProvider, serverProvider].flatMap(
      (provider) => provider.manifest.providesServices ?? [],
    ),
  )

  const context: FixtureContext = { dataDir, workspaceRoot, config, tokens }
  const factory = PLUGIN_FACTORIES[slug]
  if (!factory) throw new Error(`No conformance fixture for plugin "${slug}"`)
  const plugin = factory(context)

  const host = new CoworkerPluginHost({
    logger: silentLogger(),
    startupTimeoutMs: 5_000,
    effectTimeoutMs: 2_000,
    pluginConfigs: {
      ...(VALID_CONFIGS[plugin.manifest.id]
        ? { [plugin.manifest.id]: VALID_CONFIGS[plugin.manifest.id]! }
        : {}),
    },
    disabledPlugins: [plugin.manifest.id],
  })
  host.register(coreProvider)
  host.register(channelProvider)
  host.register(i18nProvider)
  host.register(serverProvider)
  host.register(plugin)

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      await host.shutdown()
    } finally {
      try {
        await mainScope.dispose()
      } finally {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        const idx = tempDirs.indexOf(dataDir)
        if (idx >= 0) tempDirs.splice(idx, 1)
      }
    }
  }
  activeFixtures.push(dispose)

  return {
    host,
    plugin,
    dispatchers,
    channels,
    toolRegistry,
    providerServiceIds,
    dispose,
  }
}

describe('builtin plugin conformance fixtures', () => {
  it('keeps all five Layer 3 core providers metadata-complete', () => {
    const providers: CoworkerPlugin<unknown>[] = [
      createCoreProvider({ toolRegistry: new ToolRegistry(), toolScopes: new ToolScopeRegistry() }),
      createChannelProvider({ registry: new ChannelRegistry() }),
      createStreamChannelPlugin({ adapter: {} as StreamChannelAdapter }),
      createI18nProvider(),
      createServerProvider({
        dispatchers: new ServerPluginDispatchers(),
        dataDir: os.tmpdir(),
        workspaceRoot: os.tmpdir(),
        serverInfo: {
          identityName: () => 'conformance-host',
          listActiveSpriteIds: () => [],
          publicEndpoints: () => [],
          isSetupMode: () => false,
        },
      }),
    ]
    for (const provider of providers) {
      expect(provider.manifest.target).toBe('node')
      expect(provider.manifest.category).toBe('core')
      expect(provider.manifest.localizedDisplayName?.['zh-CN']?.trim()).toBeTruthy()
      expect(provider.manifest.localizedDisplayName?.en?.trim()).toBeTruthy()
      expect(provider.manifest.localizedDescription?.['zh-CN']?.trim()).toBeTruthy()
      expect(provider.manifest.localizedDescription?.en?.trim()).toBeTruthy()
      expect(provider.manifest.docsUrl).toBeTruthy()
    }
  })

  it('keeps the fixture factory table aligned 1:1 with plugins/*', () => {
    expect(Object.keys(PLUGIN_FACTORIES).sort()).toEqual(scannedPluginSlugs())
  })
})

describe.each(scannedPluginSlugs())('builtin plugin conformance: %s', (slug) => {
  it('satisfies manifest invariants, lifecycle/teardown, reload idempotency, config validation, and secret redaction', async () => {
    const fixture = createFixture(slug)
    const { host, plugin, dispatchers, channels, toolRegistry, providerServiceIds } = fixture
    const id = plugin.manifest.id
    const manifest = plugin.manifest

    // Manifest invariants.
    expect(manifest.apiVersion).toBe(PLUGIN_API_VERSION)
    expect(manifest.apiVersion).toBe(2)
    expect(manifest.trustTier).toBe('builtin')
    expect(manifest.id).toBe(`builtin:${slug}`)
    expect(manifest.target).toBe('node')
    expect(manifest.version).toBe(readPluginPackageVersion(slug))
    expect(manifest.displayName.trim()).not.toBe('')
    expect(manifest.description?.trim()).toBeTruthy()
    expect(manifest.category).toMatch(/^[a-z][a-z0-9_-]*$/)
    expect(manifest.localizedDisplayName?.['zh-CN']?.trim()).toBeTruthy()
    expect(manifest.localizedDisplayName?.en?.trim()).toBeTruthy()
    expect(manifest.localizedDescription?.['zh-CN']?.trim()).toBeTruthy()
    expect(manifest.localizedDescription?.en?.trim()).toBeTruthy()
    expect(manifest.docsUrl).toBeTruthy()
    const requires = manifest.requires ?? []
    const provides = manifest.providesServices ?? []
    for (const required of requires) {
      expect(required, `${id} requires must be a service token ID`).toMatch(
        /^[a-z][a-z0-9_-]*:[a-z0-9._-]+$/,
      )
      expect(provides.includes(required), `${id} requires must not overlap providesServices`).toBe(
        false,
      )
      expect(providerServiceIds.has(required), `${id} requires ${required}`).toBe(true)
    }

    await host.start()
    expect(host.getStatus(id)?.state).toBe('disabled')
    const baseline = contributionSnapshot({ host, dispatchers, channels, toolRegistry })

    // Enable → active with fresh contributions.
    const enabled = await host.enable(id)
    expect(enabled.state).toBe('active')
    expect(enabled.cleanupTimedOut).toBe(false)
    const active = contributionSnapshot({ host, dispatchers, channels, toolRegistry })
    expect(active).not.toEqual(baseline)

    // Static two-tick idempotency guard: tool schemas and prompt instructions must
    // stay byte-identical across turns without runtime mutations.
    const firstTickSnapshot = JSON.stringify({
      tools: toolRegistry.definitions(),
      instructions: resolvePromptInstructionEntries(host).map(({ key, label, text }) => ({
        key,
        label,
        text,
      })),
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const secondTickSnapshot = JSON.stringify({
      tools: toolRegistry.definitions(),
      instructions: resolvePromptInstructionEntries(host).map(({ key, label, text }) => ({
        key,
        label,
        text,
      })),
    })
    expect(secondTickSnapshot).toBe(firstTickSnapshot)

    // Config validation and secret redaction on snapshots.
    if (manifest.secretConfigPaths && manifest.secretConfigPaths.length > 0) {
      const statuses = host.listStatuses()
      expect(JSON.stringify(statuses)).not.toContain(SECRET_SENTINEL)
      const status = statuses.find((entry) => entry.id === id)!
      for (const [label, configSnapshot] of [
        ['desiredConfig', status.desiredConfig],
        ['appliedConfig', status.appliedConfig],
      ] as const) {
        const leaves = manifest.secretConfigPaths.flatMap((secretPath) =>
          valuesAtPath(configSnapshot, secretPath),
        )
        expect(
          leaves.length,
          `${id} ${label} should contain the injected secret path`,
        ).toBeGreaterThan(0)
        expect(
          leaves.every((value) => value === ''),
          `${id} ${label} should redact secret leaves`,
        ).toBe(true)
      }
    }

    if (plugin.configSchema) {
      const beforeInvalid = host.getStatus(id)!
      expect(beforeInvalid.appliedConfig).toBeDefined()
      const beforeApplied = beforeInvalid.appliedConfig
      const beforeDesired = beforeInvalid.desiredConfig
      const invalidConfig = INVALID_CONFIGS[id]
      expect(
        invalidConfig,
        `${id} configSchema fixture should provide an invalid config`,
      ).toBeDefined()
      const rejected = await host.updateConfig(id, invalidConfig!)
      expect(rejected.accepted).toBe(false)
      expect(rejected.applied).toBe(false)
      expect(rejected.status).toBe('validation_failed')
      const afterInvalid = host.getStatus(id)!
      expect(afterInvalid.state).toBe('active')
      expect(afterInvalid.appliedConfig).toEqual(beforeApplied)
      expect(afterInvalid.desiredConfig).toEqual(beforeDesired)
      expect(host.listStatuses().find((entry) => entry.id === id)?.appliedConfig).toEqual(
        beforeApplied,
      )

      const hotUpdate = HOT_CONFIG_UPDATES[id]
      if (hotUpdate) {
        const beforeHotDefs = JSON.stringify(toolRegistry.definitions())
        const applied = await host.updateConfig(id, hotUpdate)
        expect(applied.accepted).toBe(true)
        expect(applied.applied).toBe(true)
        // Static schema invariant: hot config updates must never mutate tool JSON schemas.
        expect(JSON.stringify(toolRegistry.definitions())).toBe(beforeHotDefs)
      }
    }

    // Disable → all contributions cleared and teardown report clean.
    const disabled = await host.disable(id)
    expect(disabled.state).toBe('disabled')
    expect(disabled.cleanupTimedOut).toBe(false)
    expect(disabled.residualTasks).toEqual([])
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(baseline)

    // Re-enable → reload (idempotent, no duplicate registrations) → disable → re-enable → disable.
    const reenabled = await host.enable(id)
    expect(reenabled.state).toBe('active')
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(active)

    const reloaded = await host.reload(id)
    expect(reloaded.state).toBe('active')
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(active)

    const disabledAgain = await host.disable(id)
    expect(disabledAgain.state).toBe('disabled')
    expect(disabledAgain.cleanupTimedOut).toBe(false)
    expect(disabledAgain.residualTasks).toEqual([])
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(baseline)

    const reenabledAgain = await host.enable(id)
    expect(reenabledAgain.state).toBe('active')
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(active)

    const finalDisable = await host.disable(id)
    expect(finalDisable.state).toBe('disabled')
    expect(finalDisable.cleanupTimedOut).toBe(false)
    expect(finalDisable.residualTasks).toEqual([])
    expect(contributionSnapshot({ host, dispatchers, channels, toolRegistry })).toEqual(baseline)

    await fixture.dispose()
    const idx = activeFixtures.indexOf(fixture.dispose)
    if (idx >= 0) activeFixtures.splice(idx, 1)
  })
})
