import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { api } from './primitives'

export const IM_PLUGIN_ID = 'builtin:im'
export const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'
export const CHANNEL_TELEGRAM_PLUGIN_ID = 'builtin:channel-telegram'
export const CHANNEL_WECOM_PLUGIN_ID = 'builtin:channel-wecom'
export const OPENAI_COMPAT_PLUGIN_ID = 'builtin:channel-openai-compat'
export const NET_RELAY_PLUGIN_ID = 'builtin:net-relay'
export const NET_TUNNEL_PLUGIN_ID = 'builtin:net-tunnel'

export type PluginLifecycleState =
  | 'registered'
  | 'disabled'
  | 'waiting_deps'
  | 'starting'
  | 'active'
  | 'degraded'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'rejected'

export interface PluginStatusItem {
  id: string
  version: string
  trustTier: 'builtin' | 'local'
  displayName: string
  description?: string
  state: PluginLifecycleState
  enabled: boolean
  critical: boolean
  parentId: string | null
  children: string[]
  activeScopes?: string[]
  requires: string[]
  optionalRequires: string[]
  cascadeDependents: string[]
  providesServices: string[]
  definesExtensionPoints: string[]
  configRevision?: number
  residualTasks?: string[]
  cleanupTimedOut?: boolean
  error?: { message: string; since: string }
}

export interface PluginsResponse {
  plugins: PluginStatusItem[]
  external_allowed: boolean
  host_enabled: boolean
}

export interface PluginRuntimeContextValue {
  readonly plugins: readonly PluginStatusItem[]
  readonly hostEnabled: boolean
  readonly externalAllowed: boolean
  /** True when inside an active PluginRuntimeProvider (false in standalone tests). */
  readonly managed: boolean
  readonly loaded: boolean
  readonly isPluginActive: (pluginId?: string) => boolean
  readonly getPlugin: (pluginId: string) => PluginStatusItem | undefined
  readonly refresh: () => Promise<void>
}

const DEFAULT_VALUE: PluginRuntimeContextValue = {
  plugins: [],
  hostEnabled: false,
  externalAllowed: false,
  managed: false,
  loaded: true,
  isPluginActive: () => true,
  getPlugin: () => undefined,
  refresh: async () => undefined,
}

const PluginRuntimeContext = createContext<PluginRuntimeContextValue>(DEFAULT_VALUE)

/**
 * Fetches `/api/admin/plugins` for the Hub shell so navigation entries, command
 * palette actions, and plugin-owned settings tabs reflect live enable/disable
 * toggles immediately without reloading the page.
 *
 * When a server does not attach a PluginHost (or test fixtures omit
 * `/api/admin/plugins`), `isPluginActive()` defaults to `true` so static
 * built-in views remain accessible.
 */
export function PluginRuntimeProvider({
  enabled,
  children,
}: {
  enabled: boolean
  children: ReactNode
}) {
  const [plugins, setPlugins] = useState<PluginStatusItem[]>([])
  const [hostEnabled, setHostEnabled] = useState(false)
  const [externalAllowed, setExternalAllowed] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const refresh = useCallback(async () => {
    if (!enabled) return
    try {
      const res = await api<Partial<PluginsResponse>>('/api/admin/plugins')
      if (res && res.host_enabled === true && Array.isArray(res.plugins)) {
        setPlugins(res.plugins)
        setHostEnabled(true)
        setExternalAllowed(Boolean(res.external_allowed))
      } else {
        setPlugins([])
        setHostEnabled(false)
        setExternalAllowed(false)
      }
    } catch {
      setPlugins([])
      setHostEnabled(false)
      setExternalAllowed(false)
    } finally {
      setLoaded(true)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    void refresh()
  }, [enabled, refresh])

  const byId = useMemo(() => new Map(plugins.map((item) => [item.id, item])), [plugins])

  const value = useMemo<PluginRuntimeContextValue>(
    () => ({
      plugins,
      hostEnabled,
      externalAllowed,
      managed: enabled,
      loaded,
      isPluginActive(pluginId?: string) {
        if (!pluginId || !hostEnabled) return true
        const entry = byId.get(pluginId)
        if (!entry) return true
        return entry.state === 'active'
      },
      getPlugin(pluginId: string) {
        return byId.get(pluginId)
      },
      refresh,
    }),
    [plugins, hostEnabled, externalAllowed, enabled, loaded, byId, refresh],
  )

  return <PluginRuntimeContext.Provider value={value}>{children}</PluginRuntimeContext.Provider>
}

export function usePluginRuntime(): PluginRuntimeContextValue {
  return useContext(PluginRuntimeContext)
}
