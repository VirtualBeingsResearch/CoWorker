import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ExtensionPointToken, PluginHostContext } from '@coworker/plugin-sdk'
import type { WebLanguage } from './manifest.js'
import {
  WEB_CONFIG_SERVICE,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  WEB_SESSION_SERVICE,
  WEB_SLOTS_SERVICE,
  type WebConfigSnapshot,
  type WebLocationSnapshot,
  type WebObservable,
  type WebSessionSnapshot,
  type WebSlotsService,
  type WebTranslationValues,
} from './tokens.js'

/**
 * Tear-free store subscription built solely on the shared `react` singleton's
 * `useSyncExternalStore` so dynamic ESM plugins never depend on a global
 * `React.createContext()` identity across bundle boundaries.
 */
export function useWebStore<T>(store: WebObservable<T>): T {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store])
  const getSnapshot = useCallback(() => store.getSnapshot(), [store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSlotList<T>(
  slots: WebSlotsService,
  token: ExtensionPointToken<T>,
): readonly T[] {
  const subscribe = useCallback(
    (listener: () => void) => slots.subscribe(token, listener),
    [slots, token],
  )
  const getSnapshot = useCallback(() => slots.getSnapshot(token), [slots, token])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSlotItem<T extends { readonly key: string }>(
  slots: WebSlotsService,
  token: ExtensionPointToken<T>,
  key: string,
): T | undefined {
  const subscribe = useCallback(
    (listener: () => void) => slots.subscribe(token, listener),
    [slots, token],
  )
  const getSnapshot = useCallback(() => slots.getKeyedItem(token, key), [slots, token, key])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function usePluginI18n(
  ctx: PluginHostContext,
  namespace: string,
): {
  readonly language: WebLanguage
  readonly t: (key: string, values?: WebTranslationValues) => string
} {
  const i18n = useMemo(() => ctx.services.require(WEB_I18N_SERVICE), [ctx])
  const subscribe = useCallback((listener: () => void) => i18n.subscribe(listener), [i18n])
  const getSnapshot = useCallback(
    () => `${i18n.getLanguage()}:${i18n.getRevision?.() ?? 0}`,
    [i18n],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const language = i18n.getLanguage()
  const t = useCallback(
    (key: string, values?: WebTranslationValues) => {
      void snapshot
      return i18n.t(namespace, key, values)
    },
    [i18n, namespace, snapshot],
  )
  return { language, t }
}

export function useWebSession(ctx: PluginHostContext): WebSessionSnapshot {
  return useWebStore(useMemo(() => ctx.services.require(WEB_SESSION_SERVICE), [ctx]))
}

export function useWebLocation(ctx: PluginHostContext): WebLocationSnapshot {
  return useWebStore(useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx]))
}

export function useWebConfig(ctx: PluginHostContext): WebConfigSnapshot {
  return useWebStore(useMemo(() => ctx.services.require(WEB_CONFIG_SERVICE), [ctx]))
}

export function useWebSlotList<T>(
  ctx: PluginHostContext,
  token: ExtensionPointToken<T>,
): readonly T[] {
  return useSlotList(
    useMemo(() => ctx.services.require(WEB_SLOTS_SERVICE), [ctx]),
    token,
  )
}

export function useWebSlotItem<T extends { readonly key: string }>(
  ctx: PluginHostContext,
  token: ExtensionPointToken<T>,
  key: string,
): T | undefined {
  return useSlotItem(
    useMemo(() => ctx.services.require(WEB_SLOTS_SERVICE), [ctx]),
    token,
    key,
  )
}
