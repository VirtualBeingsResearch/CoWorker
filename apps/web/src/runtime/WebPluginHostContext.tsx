import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react'
import type { ExtensionPointToken, PluginContributionEntry } from '@coworker/plugin-sdk'
import type { WebLanguage } from '@coworker/web-contracts'
import type { BrowserPluginHostHandle, WebPluginHostSnapshot } from './browserHost'
import type { WebProviderController } from '../provider/webProvider'
import type { WebPluginLoader } from './pluginLoader'

export interface WebPluginHostContextValue {
  readonly handle: BrowserPluginHostHandle
  readonly provider: WebProviderController
  readonly loader: WebPluginLoader
}

const WebPluginHostContext = createContext<WebPluginHostContextValue | null>(null)

export function WebPluginHostProvider({
  value,
  children,
}: {
  readonly value: WebPluginHostContextValue
  readonly children: ReactNode
}) {
  return <WebPluginHostContext.Provider value={value}>{children}</WebPluginHostContext.Provider>
}

export function useWebPluginHost(): WebPluginHostContextValue | null {
  return useContext(WebPluginHostContext)
}

const EMPTY_SNAPSHOT: WebPluginHostSnapshot = {
  loaded: false,
  release: null,
  releaseMismatch: null,
  manifestPlugins: [],
  runtimeById: new Map(),
}

export function useWebPluginHostSnapshot(): WebPluginHostSnapshot {
  const ctx = useContext(WebPluginHostContext)
  return useSyncExternalStore(
    (listener) => (ctx ? ctx.handle.subscribe(listener) : () => undefined),
    () => (ctx ? ctx.handle.getSnapshot() : EMPTY_SNAPSHOT),
    () => EMPTY_SNAPSHOT,
  )
}

const EMPTY_LIST: readonly never[] = []

export function useHostSlotEntries<T>(
  token: ExtensionPointToken<T>,
): readonly PluginContributionEntry<T>[] {
  const ctx = useContext(WebPluginHostContext)
  useSyncExternalStore(
    (listener) => (ctx ? ctx.handle.subscribeSlot(token, listener) : () => undefined),
    () => (ctx ? ctx.handle.getSlotList(token) : EMPTY_LIST),
    () => EMPTY_LIST,
  )
  return ctx
    ? (ctx.handle.getSlotEntries(token) as readonly PluginContributionEntry<T>[])
    : EMPTY_LIST
}

export function toWebLanguage(language: 'zh' | 'en'): WebLanguage {
  return language === 'zh' ? 'zh-CN' : 'en'
}
