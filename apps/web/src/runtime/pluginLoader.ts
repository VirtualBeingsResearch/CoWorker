import {
  PLUGIN_API_VERSION,
  validatePluginManifest,
  type CoworkerPlugin,
  type Dispose,
} from '@coworker/plugin-sdk'
import {
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_SETTINGS_PANEL_EP,
  WEB_CHANNEL_STATUS_CHANGED_EVENT,
  WEB_CONFIG_PATCHED_EVENT,
  WEB_CONTRACTS_API_VERSION,
  WEB_I18N_SERVICE,
  WEB_PLUGIN_GRAPH_CHANGED_EVENT,
  WEB_RUNTIME_STATUS_EVENT,
  WEB_SLOTS_SERVICE,
  type AdminSseEvent,
  type UiManifestPluginEntry,
  type UiManifestResponse,
  type WebReleaseInfo,
} from '@coworker/web-contracts'
import { createElement } from 'react'
import { readAdminToken } from '../lib/adminToken'
import type { WebProviderController } from '../provider/webProvider'
import {
  buildDeclarativeSearchTerms,
  DeclarativeSettingsRenderer,
} from '../shell/DeclarativeSettingsRenderer'
import { DefaultChannelSummaryCard } from '../shell/DefaultChannelSummaryCard'
import type { BrowserPluginHostHandle, WebPluginRuntimeRecord } from './browserHost'
import { clearPluginStyles, mountPluginStylesheet, prefetchStylesheet } from './styleRegistry'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
const FOCUS_REFRESH_THROTTLE_MS = 1_500

export interface WebPluginLoaderOptions {
  readonly handle: BrowserPluginHostHandle
  readonly provider: WebProviderController
  readonly surface: 'admin' | 'public'
  readonly getCommunicationToken?: () => string
  readonly onConfigPatched?: (groups: readonly string[]) => void
}

interface MountedEntry {
  readonly rev: string
  readonly entryUrl: string
  readonly styleDisposers: Dispose[]
}

function isCoworkerPlugin(value: unknown): value is CoworkerPlugin {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as CoworkerPlugin).apply === 'function' &&
    Boolean((value as CoworkerPlugin).manifest) &&
    typeof (value as CoworkerPlugin).manifest.id === 'string'
  )
}

function resolveExportedPlugin(mod: Record<string, unknown>): CoworkerPlugin | null {
  if (isCoworkerPlugin(mod.default)) return mod.default
  if (isCoworkerPlugin(mod.plugin)) return mod.plugin
  return null
}

/**
 * Coordinates manifest polling/SSE sync, safe prefetch + atomic plugin swaps,
 * LIFO disable teardown, and release-mismatch guarding for one browser surface.
 */
export class WebPluginLoader {
  private readonly handle: BrowserPluginHostHandle
  private readonly provider: WebProviderController
  private readonly surface: 'admin' | 'public'
  private readonly getCommunicationToken: () => string
  private readonly onConfigPatched?: (groups: readonly string[]) => void
  private readonly mounted = new Map<string, MountedEntry>()
  private readonly mountedDeclarative = new Map<string, string>()
  private readonly runtimeById = new Map<string, WebPluginRuntimeRecord>()
  private readonly forceReloadIds = new Set<string>()
  private initialRelease: WebReleaseInfo | null = null
  private lastRefreshAt = 0
  private refreshPromise: Promise<void> | null = null
  private queuedRefresh = false
  private disposed = false

  constructor(options: WebPluginLoaderOptions) {
    this.handle = options.handle
    this.provider = options.provider
    this.surface = options.surface
    this.getCommunicationToken = options.getCommunicationToken ?? (() => '')
    this.onConfigPatched = options.onConfigPatched
  }

  private checkRelease(release: WebReleaseInfo): boolean {
    if (!this.initialRelease) {
      this.initialRelease = release
      this.handle.updateState({ release })
      return true
    }
    if (release.hash !== this.initialRelease.hash) {
      this.handle.updateState({
        release,
        releaseMismatch: { initial: this.initialRelease, current: release },
      })
      this.handle.host.events.emit(WEB_RUNTIME_STATUS_EVENT, {
        state: 'release_mismatch',
        release,
      })
      return false
    }
    return true
  }

  handleSseEvent(event: AdminSseEvent): void {
    if (this.disposed) return
    if (event.type === 'hello') {
      this.checkRelease(event.release)
      return
    }
    if (event.type === 'plugin.graph_changed') {
      this.handle.host.events.emit(WEB_PLUGIN_GRAPH_CHANGED_EVENT, {
        pluginId: event.pluginId,
        state: event.state,
      })
      void this.refresh()
      return
    }
    if (event.type === 'config.patched') {
      this.handle.host.events.emit(WEB_CONFIG_PATCHED_EVENT, { groups: event.groups })
      this.onConfigPatched?.(event.groups)
      return
    }
    if (event.type === 'channel.status_changed') {
      this.handle.host.events.emit(WEB_CHANNEL_STATUS_CHANGED_EVENT, {
        channelId: event.channelId,
        health: event.health,
      })
    }
  }

  refreshOnFocus(): void {
    if (this.disposed) return
    const now = Date.now()
    if (now - this.lastRefreshAt < FOCUS_REFRESH_THROTTLE_MS) return
    void this.refresh()
  }

  async refresh(): Promise<void> {
    if (this.disposed) return
    if (this.refreshPromise) {
      this.queuedRefresh = true
      return this.refreshPromise
    }
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null
      if (this.queuedRefresh && !this.disposed) {
        this.queuedRefresh = false
        void this.refresh()
      }
    })
    return this.refreshPromise
  }

  async reloadPlugin(pluginId: string): Promise<void> {
    if (this.disposed || this.handle.getSnapshot().releaseMismatch) return
    this.forceReloadIds.add(pluginId)
    // Wait for any in-flight refresh, then ensure a fresh pass fetches current
    // capability tokens and force-reimports `pluginId` without racing.
    if (this.refreshPromise) {
      this.queuedRefresh = true
      await this.refreshPromise
      if (this.forceReloadIds.has(pluginId) && !this.disposed) {
        await this.refresh()
      }
      return
    }
    await this.refresh()
  }

  dispose(): void {
    this.disposed = true
    for (const mountKey of [...this.mountedDeclarative.keys()]) {
      void this.provider.unmountDynamicPlugin(mountKey)
    }
    this.mountedDeclarative.clear()
    for (const [pluginId, mounted] of this.mounted) {
      for (const dispose of mounted.styleDisposers) void dispose()
      clearPluginStyles(pluginId)
    }
    this.mounted.clear()
  }

  private async fetchManifest(): Promise<UiManifestResponse> {
    const endpoint =
      this.surface === 'admin'
        ? `${API_BASE}/api/admin/plugins/ui-manifest`
        : `${API_BASE}/api/public/plugins/ui-manifest`
    const headers: Record<string, string> = {}
    if (this.surface === 'admin') {
      const token = readAdminToken()
      if (token) headers['Authorization'] = `Bearer ${token}`
    } else {
      const token = this.getCommunicationToken()
      if (token) headers['Authorization'] = `Bearer ${token}`
    }
    const response = await fetch(endpoint, { headers, cache: 'no-store' })
    if (!response.ok) {
      throw new Error(`UI manifest request failed with HTTP ${response.status}`)
    }
    return (await response.json()) as UiManifestResponse
  }

  private async doRefresh(): Promise<void> {
    this.lastRefreshAt = Date.now()
    let manifest: UiManifestResponse
    try {
      manifest = await this.fetchManifest()
    } catch {
      this.handle.updateState({ loaded: true })
      return
    }
    if (this.disposed) return
    if (manifest.release && !this.checkRelease(manifest.release)) {
      // Release mismatch detected: refuse to mix modules across server releases.
      return
    }
    if (manifest.webApiVersion !== WEB_CONTRACTS_API_VERSION) {
      this.handle.updateState({ loaded: true })
      return
    }

    const activeIds = new Set<string>()
    const activeDeclarativeKeys = new Set<string>()
    const bundlePluginsThisPass = new Set<string>()
    const incompatiblePluginsThisPass = new Set<string>()
    for (const entry of manifest.plugins) {
      if (this.surface === 'admin' && entry.declarativeConfig && !entry.incompatible) {
        const safeContribId =
          entry.contributionId
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'default'
        const mountKey = `${entry.id}/declarative/${safeContribId}`
        activeDeclarativeKeys.add(mountKey)
        if (this.mountedDeclarative.get(mountKey) !== entry.rev) {
          await this.mountDeclarativeEntry(mountKey, entry)
        }
      }
      if (entry.incompatible) {
        incompatiblePluginsThisPass.add(entry.id)
        this.runtimeById.set(entry.id, {
          id: entry.id,
          rev: entry.rev,
          phase: 'incompatible',
          entryUrl: null,
          cssUrls: [],
          error: entry.error ?? 'Incompatible webApiVersion',
          manifest: entry,
        })
        continue
      }
      if (!entry.entryUrl) {
        // Tier 1 / Tier 3-only contribution: never overwrite a real clientBundle's
        // runtime record (active / load_failed / incompatible) for the same plugin ID.
        if (
          !bundlePluginsThisPass.has(entry.id) &&
          !incompatiblePluginsThisPass.has(entry.id) &&
          !this.mounted.has(entry.id)
        ) {
          this.runtimeById.set(entry.id, {
            id: entry.id,
            rev: entry.rev,
            phase: 'active',
            entryUrl: null,
            cssUrls: [],
            manifest: entry,
          })
        }
        continue
      }
      // Keep the deterministic first clientBundle contribution per (pluginId, surface).
      if (bundlePluginsThisPass.has(entry.id)) continue
      bundlePluginsThisPass.add(entry.id)
      activeIds.add(entry.id)
      const current = this.mounted.get(entry.id)
      const forceReload = this.forceReloadIds.delete(entry.id)
      if (
        forceReload ||
        !current ||
        current.rev !== entry.rev ||
        current.entryUrl !== entry.entryUrl
      ) {
        await this.loadAndSwapPlugin(entry, forceReload)
      }
    }

    // Also unmount removed declarative Tier 1 entries and removed Tier 2 bundles.
    for (const mountKey of [...this.mountedDeclarative.keys()]) {
      if (!activeDeclarativeKeys.has(mountKey)) {
        this.mountedDeclarative.delete(mountKey)
        await this.provider.unmountDynamicPlugin(mountKey).catch(() => undefined)
      }
    }
    for (const pluginId of [...this.mounted.keys()]) {
      if (!activeIds.has(pluginId)) {
        await this.unmountPlugin(pluginId)
        const prev = this.runtimeById.get(pluginId)
        if (prev && prev.phase !== 'incompatible') {
          this.runtimeById.delete(pluginId)
        }
      }
    }
    for (const pluginId of [...this.runtimeById.keys()]) {
      if (!manifest.plugins.some((item) => item.id === pluginId)) {
        this.runtimeById.delete(pluginId)
      }
    }

    this.commitState(manifest.plugins)
  }

  private async mountDeclarativeEntry(
    mountKey: string,
    entry: UiManifestPluginEntry,
  ): Promise<void> {
    const configUi = entry.declarativeConfig
    if (!configUi || this.disposed) return
    const pluginId = entry.id
    const locales = entry.locales
    const searchTerms = buildDeclarativeSearchTerms(entry, configUi)
    const searchFields = configUi.cards.flatMap((card) =>
      card.fields.map((field) => ({
        field: field.key,
        labelKey: field.labelKey,
        cardTitleKey: card.titleKey,
      })),
    )

    const declarativePlugin: CoworkerPlugin = {
      manifest: {
        id: mountKey,
        version: entry.version,
        apiVersion: PLUGIN_API_VERSION,
        trustTier: entry.trustTier,
        target: 'browser',
        displayName: entry.displayName,
        defaultEnabled: true,
      },
      apply(ctx) {
        if (locales) {
          ctx.services.optional(WEB_I18N_SERVICE)?.register(pluginId, locales)
        }
        const slots = ctx.services.optional(WEB_SLOTS_SERVICE)
        if (configUi.settingsGroup === 'channels') {
          // Tier 1 declarative channel: mount straight into the message-channel
          // workbench (real status card via the default summary card), not as
          // a standalone sidebar settings entry.
          slots?.registerList(
            ADMIN_CHANNEL_ITEM_EP,
            {
              channelId: entry.channelMeta?.channelId ?? configUi.navId,
              tabLabelKey: configUi.titleKey,
              namespace: pluginId,
              order: configUi.order ?? 100,
              SummaryCard: () =>
                createElement(DefaultChannelSummaryCard, {
                  channelId: entry.channelMeta?.channelId ?? configUi.navId,
                }),
              Panel: () => createElement(DeclarativeSettingsRenderer, { entry }),
            },
            {
              key: `channel:${entry.channelMeta?.channelId ?? configUi.navId}`,
              priority: configUi.order !== undefined ? -configUi.order : 0,
            },
          )
          return
        }
        slots?.registerKeyed(
          ADMIN_SETTINGS_PANEL_EP,
          {
            key: configUi.navId,
            group: configUi.navId,
            settingsGroup: configUi.settingsGroup,
            navLabelKey: configUi.titleKey,
            descriptionKey: configUi.descriptionKey,
            namespace: pluginId,
            order: configUi.order ?? 100,
            searchTerms,
            searchFields,
            Component: () => createElement(DeclarativeSettingsRenderer, { entry }),
          },
          { priority: configUi.order !== undefined ? -configUi.order : 0 },
        )
      },
    }

    try {
      await this.provider.mountDynamicPlugin(mountKey, declarativePlugin)
      this.mountedDeclarative.set(mountKey, entry.rev)
    } catch {
      this.mountedDeclarative.delete(mountKey)
    }
  }

  private async loadAndSwapPlugin(
    entry: UiManifestPluginEntry,
    forceReload: boolean,
  ): Promise<void> {
    if (!entry.entryUrl || this.disposed) return
    const previous = this.mounted.get(entry.id)
    if (!forceReload && previous?.rev === entry.rev && previous.entryUrl === entry.entryUrl) {
      return
    }

    // Step 1: Prefetch module + CSS before touching the running version.
    let importedPlugin: CoworkerPlugin | null = null
    try {
      await Promise.all(entry.cssUrls.map((href) => prefetchStylesheet(href)))
      const importUrl = forceReload
        ? `${entry.entryUrl}${entry.entryUrl.includes('?') ? '&' : '?'}cw_reload=${Date.now()}`
        : entry.entryUrl
      const mod = (await import(/* @vite-ignore */ importUrl)) as Record<string, unknown>
      importedPlugin = resolveExportedPlugin(mod)
      if (!importedPlugin) {
        throw new Error(
          `Plugin module "${entry.id}" does not export a CoworkerPlugin default export`,
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Preserve the previous live version when prefetch/import fails.
      this.runtimeById.set(entry.id, {
        id: entry.id,
        rev: entry.rev,
        phase: previous ? 'active' : 'load_failed',
        entryUrl: previous?.entryUrl ?? entry.entryUrl,
        cssUrls: entry.cssUrls,
        error: message,
        manifest: entry,
      })
      return
    }
    if (this.disposed) return

    // Validate manifest before touching the currently running version.
    const candidateManifest = {
      ...importedPlugin.manifest,
      id: entry.id,
      target: importedPlugin.manifest.target ?? ('browser' as const),
      defaultEnabled: true,
    }
    try {
      validatePluginManifest(candidateManifest)
      if (candidateManifest.target !== 'browser' && candidateManifest.target !== 'isomorphic') {
        throw new Error(
          `Plugin "${entry.id}" targets "${candidateManifest.target}" and cannot run in browser host`,
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.runtimeById.set(entry.id, {
        id: entry.id,
        rev: entry.rev,
        phase: previous ? 'active' : 'load_failed',
        entryUrl: previous?.entryUrl ?? entry.entryUrl,
        cssUrls: entry.cssUrls,
        error: message,
        manifest: entry,
      })
      return
    }

    // Step 2: Atomically disable the previous version (if any) and mount the new one.
    if (previous) {
      await this.unmountPlugin(entry.id)
    }

    const cssUrls = entry.cssUrls
    const manifestLocales = entry.locales
    const pluginId = entry.id
    const wrappedPlugin: CoworkerPlugin = {
      ...importedPlugin,
      manifest: candidateManifest,
      async apply(ctx) {
        if (manifestLocales) {
          const i18n = ctx.services.optional(WEB_I18N_SERVICE)
          if (i18n) {
            i18n.register(pluginId, manifestLocales)
          }
        }
        cssUrls.forEach((href, index) => {
          ctx.effect(
            () => mountPluginStylesheet(pluginId, `bundle-css-${index}`, href),
            `bundle-css-${index}`,
          )
        })
        return importedPlugin.apply(ctx)
      },
    }

    try {
      await this.provider.mountDynamicPlugin(pluginId, wrappedPlugin)
      const status = this.handle.host.getStatus(pluginId)
      if (!status || status.state !== 'active') {
        throw new Error(
          status?.error?.message ??
            `Plugin "${pluginId}" ended in state "${status?.state ?? 'unknown'}"`,
        )
      }
      this.mounted.set(pluginId, {
        rev: entry.rev,
        entryUrl: entry.entryUrl,
        styleDisposers: [],
      })
      this.runtimeById.set(pluginId, {
        id: pluginId,
        rev: entry.rev,
        phase: 'active',
        entryUrl: entry.entryUrl,
        cssUrls: entry.cssUrls,
        manifest: entry,
      })
    } catch (error) {
      await this.provider.unmountDynamicPlugin(pluginId).catch(() => undefined)
      clearPluginStyles(pluginId)
      const message = error instanceof Error ? error.message : String(error)
      this.runtimeById.set(pluginId, {
        id: pluginId,
        rev: entry.rev,
        phase: 'load_failed',
        entryUrl: entry.entryUrl,
        cssUrls: entry.cssUrls,
        error: message,
        manifest: entry,
      })
    }
  }

  private async unmountPlugin(pluginId: string): Promise<void> {
    const mounted = this.mounted.get(pluginId)
    if (mounted) {
      for (const dispose of mounted.styleDisposers) void dispose()
      this.mounted.delete(pluginId)
    }
    try {
      await this.provider.unmountDynamicPlugin(pluginId)
    } catch {
      // Ignore teardown errors so remaining plugins stay consistent.
    }
    clearPluginStyles(pluginId)
  }

  private commitState(manifestPlugins: readonly UiManifestPluginEntry[]): void {
    this.handle.updateState({
      loaded: true,
      manifestPlugins,
      runtimeById: new Map(this.runtimeById),
    })
  }
}
