import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react'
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

const NOOP_UNSUBSCRIBE = () => undefined

export function useWebPluginHostSnapshot(): WebPluginHostSnapshot {
  const ctx = useContext(WebPluginHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (ctx ? ctx.handle.subscribe(listener) : NOOP_UNSUBSCRIBE),
    [ctx],
  )
  const getSnapshot = useCallback(() => (ctx ? ctx.handle.getSnapshot() : EMPTY_SNAPSHOT), [ctx])
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT)
}

const EMPTY_LIST: readonly never[] = []

export function useHostSlotEntries<T>(
  token: ExtensionPointToken<T>,
): readonly PluginContributionEntry<T>[] {
  const ctx = useContext(WebPluginHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (ctx ? ctx.handle.subscribeSlot(token, listener) : NOOP_UNSUBSCRIBE),
    [ctx, token],
  )
  const getSnapshot = useCallback(
    () => (ctx ? ctx.handle.getSlotList(token) : EMPTY_LIST),
    [ctx, token],
  )
  useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_LIST)
  return ctx
    ? (ctx.handle.getSlotEntries(token) as readonly PluginContributionEntry<T>[])
    : EMPTY_LIST
}

export function useWebI18nRevision(): number {
  const ctx = useContext(WebPluginHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (ctx ? ctx.provider.subscribeI18n(listener) : NOOP_UNSUBSCRIBE),
    [ctx],
  )
  const getSnapshot = useCallback(() => (ctx ? ctx.provider.getI18nRevision() : 0), [ctx])
  return useSyncExternalStore(subscribe, getSnapshot, () => 0)
}

export function toWebLanguage(language: 'zh' | 'en'): WebLanguage {
  return language === 'zh' ? 'zh-CN' : 'en'
}
