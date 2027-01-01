import { createChannelProvider } from '@coworker/channels'
import {
  createCoreProvider,
  type AgentRuntime,
  type CommunicationTokenRegistry,
  type PersonStore,
  type RuntimeConfig,
  type ShortTermMemory,
} from '@coworker/core'
import { createI18nProvider } from '@coworker/i18n'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import {
  createOpenAiCompatChannelPlugin,
  OPENAI_COMPAT_PLUGIN_ID,
  createRegistryExtraTokenStore,
} from '@coworker/plugin-channel-openai-compat'
import { createTelegramChannelPlugin } from '@coworker/plugin-channel-telegram'
import { createWeComChannelPlugin } from '@coworker/plugin-channel-wecom'
import { createWeixinPlugin, WEIXIN_PLUGIN_ID } from '@coworker/plugin-channel-weixin'
import { createImPlugin, IM_PLUGIN_ID } from '@coworker/plugin-im'
import { createNetRelayPlugin, NET_RELAY_PLUGIN_ID } from '@coworker/plugin-net-relay'
import { createNetTailscalePlugin } from '@coworker/plugin-net-tailscale'
import { createNetTunnelPlugin, NET_TUNNEL_PLUGIN_ID } from '@coworker/plugin-net-tunnel'
import { createServiceHostPlugin } from '@coworker/plugin-service-host'
import { createToolBrowserPlugin } from '@coworker/plugin-tool-browser'
import { createToolCodeExecPlugin } from '@coworker/plugin-tool-code-exec'
import { createToolScriptPlugin } from '@coworker/plugin-tool-script'
import { createToolWebSearchPlugin } from '@coworker/plugin-tool-web-search'
import { createServerProvider } from './serverRuntimeDispatchers.js'
import type { ReservedRouteOwnerRule } from './dispatchers/httpDispatcher.js'
import { createStreamChannelPlugin } from './streamChannelPlugin.js'

/** Public route prefixes reserved for built-in business plugins. */
export const BUILTIN_PUBLIC_RESERVED_OWNERS: readonly ReservedRouteOwnerRule[] = [
  { prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID },
  // Reserved even while builtin:im is disabled, so no other plugin can claim
  // the A2A endpoint surface out from under it.
  { prefix: '/a2a', ownerPluginId: IM_PLUGIN_ID },
]

/** Admin route prefixes reserved for built-in business plugins. */
export const BUILTIN_ADMIN_RESERVED_OWNERS: readonly ReservedRouteOwnerRule[] = [
  { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
  { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
  { prefix: '/im', ownerPluginId: IM_PLUGIN_ID },
  // The Weixin pairing management surface keeps its historic URLs.
  { prefix: '/channels/weixin', ownerPluginId: WEIXIN_PLUGIN_ID },
]

export interface BuiltinProviderAssemblyOptions {
  readonly core: Parameters<typeof createCoreProvider>[0]
  readonly channels: Parameters<typeof createChannelProvider>[0]
  readonly stream: Parameters<typeof createStreamChannelPlugin>[0]
  readonly server: Parameters<typeof createServerProvider>[0]
}

/**
 * Registers the Layer 3 critical providers in dependency order before any
 * business plugin attaches, so soft dependencies (notably NODE_HOST_ENV_SERVICE)
 * are mounted first.
 */
export function registerBuiltinProviders(
  pluginHost: CoworkerPluginHost,
  options: BuiltinProviderAssemblyOptions,
): void {
  pluginHost.register(createCoreProvider(options.core))
  pluginHost.register(createChannelProvider(options.channels))
  pluginHost.register(createStreamChannelPlugin(options.stream))
  pluginHost.register(createI18nProvider())
  pluginHost.register(createServerProvider(options.server))
}

export interface BuiltinBusinessAssemblyOptions {
  readonly appFetchHandle: { fetch?: (request: Request) => Promise<Response> }
  readonly im: {
    readonly getImPublicEndpoint: () => string | null
    readonly setImPublicEndpoint: (endpoint: string | null) => void
  }
  readonly openAiCompat: {
    readonly runtime: AgentRuntime
    readonly tokens: CommunicationTokenRegistry
    readonly stateDir?: string
    readonly getShortTerm: () => ShortTermMemory | null
    readonly getPersonStore: () => PersonStore | null
    readonly persistExtraTokens: (snapshot: Record<string, string>) => void
  }
  readonly relay: {
    readonly config: RuntimeConfig
    readonly tokens: CommunicationTokenRegistry
  }
  readonly tunnel: {
    readonly config: RuntimeConfig
    readonly port: number
    readonly isCommunicationTokenExplicit: () => boolean
    readonly isSetupComplete: () => boolean
    readonly getQrEndpoint: () => string | null
  }
  readonly weixin: { readonly stateDir?: string }
  readonly serviceHost: {
    readonly tokens: CommunicationTokenRegistry
    readonly adminToken: () => string
    readonly serverPort: number
  }
}

/** Registers all built-in Layer 4 business plugins and returns their shared dispatch handle. */
export function registerBuiltinBusinessPlugins(
  pluginHost: CoworkerPluginHost,
  options: BuiltinBusinessAssemblyOptions,
): { fetch?: (request: Request) => Promise<Response> } {
  pluginHost.register(createToolBrowserPlugin())
  pluginHost.register(createToolCodeExecPlugin())
  pluginHost.register(createToolScriptPlugin())
  pluginHost.register(createToolWebSearchPlugin())
  pluginHost.register(
    createImPlugin({
      getImPublicEndpoint: options.im.getImPublicEndpoint,
      setImPublicEndpoint: options.im.setImPublicEndpoint,
    }),
  )
  pluginHost.register(createTelegramChannelPlugin())
  pluginHost.register(createWeComChannelPlugin())
  pluginHost.register(
    createOpenAiCompatChannelPlugin({
      runtime: options.openAiCompat.runtime,
      tokens: options.openAiCompat.tokens,
      ...(options.openAiCompat.stateDir !== undefined
        ? { stateDir: options.openAiCompat.stateDir }
        : {}),
      getShortTerm: options.openAiCompat.getShortTerm,
      getPersonStore: options.openAiCompat.getPersonStore,
      createExtraTokenStore: () =>
        createRegistryExtraTokenStore(options.openAiCompat.tokens, {
          onChange: options.openAiCompat.persistExtraTokens,
        }),
    }),
  )
  pluginHost.register(createWeixinPlugin(options.weixin))
  pluginHost.register(
    createNetRelayPlugin({
      config: options.relay.config,
      tokens: options.relay.tokens,
      dispatchRequest: (request) => {
        const fetch = options.appFetchHandle.fetch
        if (!fetch) {
          throw new Error('HTTP server is not ready to accept relay-forwarded requests yet')
        }
        return fetch(request)
      },
    }),
  )
  pluginHost.register(
    createNetTunnelPlugin({
      config: options.tunnel.config,
      port: options.tunnel.port,
      isCommunicationTokenExplicit: options.tunnel.isCommunicationTokenExplicit,
      isSetupComplete: options.tunnel.isSetupComplete,
      getQrEndpoint: options.tunnel.getQrEndpoint,
    }),
  )
  pluginHost.register(createNetTailscalePlugin())
  pluginHost.register(
    createServiceHostPlugin({
      tokens: options.serviceHost.tokens,
      adminToken: options.serviceHost.adminToken,
      serverPort: options.serviceHost.serverPort,
    }),
  )
  return options.appFetchHandle
}
