import { CoworkerPluginHost } from '@coworker/plugin-host/browser'
import type { Dispose, ExtensionPointToken } from '@coworker/plugin-sdk'
import type { UiManifestPluginEntry, WebReleaseInfo } from '@coworker/web-contracts'

export type WebPluginRuntimePhase =
  'loading' | 'active' | 'load_failed' | 'incompatible' | 'disabled'

export interface WebPluginRuntimeRecord {
  readonly id: string
  readonly rev: string
  readonly phase: WebPluginRuntimePhase
  readonly entryUrl: string | null
  readonly cssUrls: readonly string[]
  readonly error?: string
  readonly manifest?: UiManifestPluginEntry
}

export interface WebReleaseMismatch {
  readonly initial: WebReleaseInfo
  readonly current: WebReleaseInfo
}

export interface WebPluginHostSnapshot {
  readonly loaded: boolean
  readonly release: WebReleaseInfo | null
  readonly releaseMismatch: WebReleaseMismatch | null
  readonly manifestPlugins: readonly UiManifestPluginEntry[]
  readonly runtimeById: ReadonlyMap<string, WebPluginRuntimeRecord>
}

export interface BrowserPluginHostHandle {
  readonly surface: 'admin' | 'public'
  readonly host: CoworkerPluginHost
  getSnapshot(): WebPluginHostSnapshot
  subscribe(listener: () => void): Dispose
  updateState(patch: Partial<WebPluginHostSnapshot>): void
  getSlotList<T>(token: ExtensionPointToken<T>): readonly T[]
  subscribeSlot<T>(token: ExtensionPointToken<T>, listener: () => void): Dispose
  getSlotEntries<T>(
    token: ExtensionPointToken<T>,
  ): ReturnType<CoworkerPluginHost['extensionPoints']['listEntries']>
}

export function createBrowserPluginHost(surface: 'admin' | 'public'): BrowserPluginHostHandle {
  const host = new CoworkerPluginHost({ target: 'browser' })
  let snapshot: WebPluginHostSnapshot = {
    loaded: false,
    release: null,
    releaseMismatch: null,
    manifestPlugins: [],
    runtimeById: new Map(),
  }
  const listeners = new Set<() => void>()
  const slotCaches = new Map<
    string,
    {
      items: readonly unknown[]
      listeners: Set<() => void>
    }
  >()

  const getSlotCache = (token: ExtensionPointToken<unknown>) => {
    let cache = slotCaches.get(token.id)
    if (!cache) {
      const slotListeners = new Set<() => void>()
      cache = { items: host.extensionPoints.list(token), listeners: slotListeners }
      slotCaches.set(token.id, cache)
      host.extensionPoints.onChange(token, (items) => {
        cache!.items = items
        for (const listener of [...slotListeners]) listener()
      })
    }
    return cache
  }

  return {
    surface,
    host,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    updateState(patch) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of [...listeners]) listener()
    },
    getSlotList(token) {
      return getSlotCache(token as ExtensionPointToken<unknown>).items as readonly never[]
    },
    subscribeSlot(token, listener) {
      const cache = getSlotCache(token as ExtensionPointToken<unknown>)
      cache.listeners.add(listener)
      return () => {
        cache.listeners.delete(listener)
      }
    },
    getSlotEntries(token) {
      return host.extensionPoints.listEntries(token)
    },
  }
}
