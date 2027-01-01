import { ac } from './adminStyles'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ADMIN_ROUTE_EP, ADMIN_SETTINGS_PANEL_EP } from '@coworker/web-contracts'
import { readAdminToken, clearAdminToken } from '../lib/adminToken'
import { type AdminIdentity, AdminLoading, AdminLogin } from './AdminLogin'
import { type LifeState, AdminShell } from './AdminShell'
import { isUnknownAdminLocation, modelPricingHref, sectionHref } from './adminNavigation'
import { useAdminNavigation, NavigationGuardContext } from './useAdminNavigation'
import { PageChromeProvider, type HubChrome } from './pageChrome'
import { PluginRuntimeProvider } from './pluginRuntime'
import type { Json } from './settings/types'
import { useAdminI18n } from '../i18n/admin'
import { SpritesPage } from './SpriteAdmin'
import { api, Loading, Panel } from './primitives'
import { DateTimeProvider } from '../lib/DateTimeContext'
import { normalizeServerTimezone } from '../lib/dateTime'
import { Audit } from './AdminAuditPage'
import { FirstRun } from './AdminBootstrap'
import { ContentManager } from './AdminContentPage'
import { Identity } from './AdminIdentityPage'
import { MemoryCenter } from './AdminMemoryPage'
import { Maintenance } from './AdminMaintenance'
import { Models } from './AdminModelsPage'
import { Overview, UsageAnalyticsPage } from './AdminOverviewPages'
import { PeopleView } from './AdminPeoplePage'
import { PluginsPage } from './AdminPluginsPage'
import { Runtime } from './AdminRuntimePage'
import { Settings } from './AdminSettingsPage'
import { Button } from '@coworker/ui/primitives'
import { NoticeBanner } from '@coworker/ui/patterns'
import { createBrowserPluginHost } from '../runtime/browserHost'
import { startAdminEventStream } from '../runtime/eventStream'
import { notifyChannelStatusEvent, startChannelStatusSync } from '../runtime/channelStatus'
import { WebPluginLoader } from '../runtime/pluginLoader'
import {
  toWebLanguage,
  useHostSlotEntries,
  useWebPluginHost,
  useWebPluginHostSnapshot,
  WebPluginHostProvider,
  type WebPluginHostContextValue,
} from '../runtime/WebPluginHostContext'
import { createWebProviderController } from '../provider/webProvider'
import { matchPluginRoutePattern, parseAdminPluginPath } from '../shell/pluginPaths'
import { PluginRouteView } from '../shell/PluginRouteView'
import { ReleaseMismatchBanner } from '../shell/ReleaseMismatchBanner'
import { ErrorStateCard } from '../shell/ErrorStateCard'
import { formatSafePathForDisplay } from '../shell/routeMatch'

function AdminPluginRouteOutlet({
  pathname,
  slug,
  subpath,
  onReloadPlugin,
  onOpenPlugins,
}: {
  readonly pathname: string
  readonly slug: string
  readonly subpath: string
  readonly onReloadPlugin: (pluginId: string) => void
  readonly onOpenPlugins: () => void
}) {
  const routes = useHostSlotEntries(ADMIN_ROUTE_EP)
  return (
    <PluginRouteView
      pathname={pathname}
      slug={slug}
      subpath={subpath}
      entries={routes}
      onReloadPlugin={onReloadPlugin}
      onOpenPlugins={onOpenPlugins}
      showAdminFallbackActions
    />
  )
}

function AdminReleaseBannerSlot() {
  const snapshot = useWebPluginHostSnapshot()
  if (!snapshot.releaseMismatch) return null
  return <ReleaseMismatchBanner mismatch={snapshot.releaseMismatch} />
}

/** Compatibility outlet for legacy `/admin?section=relay` links without hardcoding plugin IDs. */
function LegacyNetworkOutlet({
  onRedirect,
  onOpenPlugins,
}: {
  readonly onRedirect: (href: string) => void
  readonly onOpenPlugins: () => void
}) {
  const { t } = useAdminI18n()
  const webHost = useWebPluginHost()
  const snapshot = useWebPluginHostSnapshot()
  const settingsEntries = useHostSlotEntries(ADMIN_SETTINGS_PANEL_EP)
  const networkEntries = useMemo(
    () =>
      [...settingsEntries]
        .filter(
          (entry) =>
            entry.contribution.settingsGroup === 'network' &&
            (entry.contribution.group === 'relay' || entry.contribution.group === 'tunnel'),
        )
        .sort((a, b) => a.contribution.order - b.contribution.order),
    [settingsEntries],
  )
  const pending = Boolean(webHost && !snapshot.loaded)
  const targetGroup = pending ? undefined : networkEntries[0]?.contribution.group
  const redirectedRef = useRef(false)

  useEffect(() => {
    if (!targetGroup || redirectedRef.current) return
    redirectedRef.current = true
    onRedirect(`/admin/settings?group=${encodeURIComponent(targetGroup)}`)
  }, [targetGroup, onRedirect])

  if (pending || targetGroup) {
    return <Loading error="" />
  }

  return (
    <Panel
      title={t('common.remote_access')}
      note={t('shell.enable_the_plugin_on_the_plugin_management_page')}
    >
      <NoticeBanner tone="neutral">
        {t('shell.the_name_plugin_is_currently_disabled_and_its', {
          name: t('common.remote_access'),
        })}
      </NoticeBanner>
      <div className={ac('row-actions')}>
        <Button size="sm" variant="primary" onClick={onOpenPlugins}>
          {t('common.open_plugins')}
        </Button>
      </div>
    </Panel>
  )
}

/** Compatibility outlet for legacy `/admin?section=attention` links without hardcoding plugin IDs. */
function LegacyImOutlet({
  search,
  onRedirect,
  onOpenPlugins,
}: {
  readonly search: string
  readonly onRedirect: (href: string) => void
  readonly onOpenPlugins: () => void
}) {
  const { t } = useAdminI18n()
  const webHost = useWebPluginHost()
  const snapshot = useWebPluginHostSnapshot()
  const routeEntries = useHostSlotEntries(ADMIN_ROUTE_EP)
  const hasImRoute = useMemo(
    () =>
      routeEntries.some((entry) =>
        Boolean(matchPluginRoutePattern(entry.contribution.pathPattern, '/admin/p/im')),
      ),
    [routeEntries],
  )
  const pending = Boolean(webHost && !snapshot.loaded)
  const redirectedRef = useRef(false)

  useEffect(() => {
    if (pending || !hasImRoute || redirectedRef.current) return
    redirectedRef.current = true
    const nextParams = new URLSearchParams(search)
    nextParams.delete('section')
    const query = nextParams.toString()
    onRedirect(query ? `/admin/p/im?${query}` : '/admin/p/im')
  }, [pending, hasImRoute, search, onRedirect])

  if (pending || hasImRoute) {
    return <Loading error="" />
  }

  return (
    <Panel
      title={t('shell.im_plugin_is_disabled_or_unavailable')}
      note={t('shell.enable_the_plugin_on_the_plugin_management_page')}
    >
      <NoticeBanner tone="neutral">
        {t('shell.the_name_plugin_is_currently_disabled_and_its', {
          name: 'IM',
        })}
      </NoticeBanner>
      <div className={ac('row-actions')}>
        <Button size="sm" variant="primary" onClick={onOpenPlugins}>
          {t('common.open_plugins')}
        </Button>
      </div>
    </Panel>
  )
}

export default function AdminApp() {
  const { language, tr, t, registerServiceTranslator } = useAdminI18n()
  const [serverTimezone, setServerTimezone] = useState('')
  const [ready, setReady] = useState(false)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [bootstrap, setBootstrap] = useState<Json | null>(null)
  const [identity, setIdentity] = useState<AdminIdentity>({ name: '', confirmation_name: '' })
  const [displayName, setDisplayName] = useState('')
  const pluginHostRef = useRef<WebPluginHostContextValue | null>(null)
  const [pluginHostValue, setPluginHostValue] = useState<WebPluginHostContextValue | null>(null)
  const isPluginDirty = useCallback(() => Boolean(pluginHostRef.current?.provider.isAnyDirty()), [])
  const navigation = useAdminNavigation({ isExternalDirty: isPluginDirty })
  const { section, href, onSectionLinkClick, openRuntimeLogs } = navigation
  const parsedUrl = new URL(href)
  const params = parsedUrl.searchParams
  const pluginPath = parseAdminPluginPath(parsedUrl.pathname)
  const navigateHrefRef = useRef(navigation.navigateHref)
  useEffect(() => {
    navigateHrefRef.current = navigation.navigateHref
  }, [navigation.navigateHref])
  const languageRef = useRef(language)
  useEffect(() => {
    languageRef.current = language
  }, [language])
  const serverTimezoneRef = useRef(serverTimezone)
  useEffect(() => {
    serverTimezoneRef.current = serverTimezone
  }, [serverTimezone])
  const maintenanceView =
    !pluginPath && section === 'runtime' && params.get('runtime_tab') === 'maintenance'
  const legacyNetworkView = !pluginPath && params.get('section') === 'relay'
  const legacyImView = !pluginPath && params.get('section') === 'attention'
  const adminNotFound =
    !pluginPath && !legacyNetworkView && !legacyImView && isUnknownAdminLocation(href)
  const showAdminNotFound = ready && bootstrap !== null && !bootstrap.required && adminNotFound
  const isScopedMaintenance = maintenanceView && (params.has('subject') || params.has('sprite'))
  const [lifeState, setLifeState] = useState<LifeState>('quiet')
  const [spriteCount, setSpriteCount] = useState(0)
  const [chromeSlots, setChromeSlots] = useState<Record<string, HubChrome>>({})
  const publishChrome = useCallback((owner: string, next: HubChrome | null) => {
    setChromeSlots((current) => {
      if (next) return { ...current, [owner]: next }
      if (!(owner in current)) return current
      const remaining = { ...current }
      delete remaining[owner]
      return remaining
    })
  }, [])
  const chrome = useMemo<HubChrome>(
    () => Object.assign({}, ...Object.values(chromeSlots)) as HubChrome,
    [chromeSlots],
  )
  useEffect(() => {
    if (!readAdminToken()) {
      setSessionChecked(true)
      return
    }
    api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
      .then((result) => {
        setIdentity(result)
        setReady(true)
      })
      .catch(() => clearAdminToken())
      .finally(() => setSessionChecked(true))
  }, [])
  const bootstrapLoaded = Boolean(bootstrap)
  useEffect(() => {
    if (!ready || !bootstrapLoaded) return
    let active = true
    const handle = createBrowserPluginHost('admin')
    const provider = createWebProviderController({
      handle,
      surface: 'admin',
      initialPrincipal: 'admin',
      initialLanguage: toWebLanguage(languageRef.current),
      initialTimezone: serverTimezoneRef.current,
      initialHref: window.location.href,
      navigate: (nextPath, opts) => {
        if (opts?.replace) {
          const nextUrl = new URL(nextPath, window.location.href)
          window.history.replaceState(
            window.history.state,
            '',
            `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
          )
          provider.setLocation(nextUrl.href)
          window.dispatchEvent(new PopStateEvent('popstate'))
          return
        }
        navigateHrefRef.current(nextPath)
      },
      publishChrome,
    })
    const loader = new WebPluginLoader({
      handle,
      provider,
      surface: 'admin',
      onConfigPatched: () => {
        void provider.refreshConfig()
      },
    })
    handle.host.register(provider.plugin)
    const contextValue: WebPluginHostContextValue = { handle, provider, loader }
    pluginHostRef.current = contextValue
    setPluginHostValue(contextValue)

    const onFocus = () => loader.refreshOnFocus()
    window.addEventListener('focus', onFocus)
    let stopEvents: (() => void) | null = null
    const stopChannelStatus = startChannelStatusSync()

    void handle.host.start().then(() => {
      if (!active) return
      void loader.refresh()
      stopEvents = startAdminEventStream({
        onEvent: (event) => {
          loader.handleSseEvent(event)
          notifyChannelStatusEvent(event)
        },
      })
    })

    return () => {
      active = false
      stopEvents?.()
      stopChannelStatus()
      window.removeEventListener('focus', onFocus)
      loader.dispose()
      pluginHostRef.current = null
      setPluginHostValue(null)
      void handle.host.shutdown()
    }
  }, [ready, bootstrapLoaded, publishChrome])
  useEffect(() => {
    pluginHostValue?.provider.setLanguage(toWebLanguage(language))
  }, [pluginHostValue, language])
  useEffect(() => {
    pluginHostValue?.provider.setTimezone(serverTimezone)
  }, [pluginHostValue, serverTimezone])
  useEffect(() => {
    if (!pluginHostValue) {
      registerServiceTranslator(null)
      return
    }
    const { provider } = pluginHostValue
    registerServiceTranslator((ns, localKey, values) => provider.translate(ns, localKey, values))
    return () => registerServiceTranslator(null)
  }, [pluginHostValue, registerServiceTranslator])
  useEffect(() => {
    pluginHostValue?.provider.setLocation(href)
  }, [pluginHostValue, href])
  useEffect(() => {
    if (!ready) return
    api<Json>('/api/admin/bootstrap')
      .then((result) => {
        setServerTimezone(normalizeServerTimezone(result.server_timezone))
        setBootstrap(result)
      })
      .catch(() => setBootstrap({ required: false }))
  }, [ready])
  useEffect(() => {
    if (!ready) return
    let active = true
    const refreshPresence = async () => {
      try {
        const result = await api<Json>('/api/admin/overview')
        if (!active) return
        const running = Boolean(result.status?.is_running)
        setLifeState(
          !running
            ? 'quiet'
            : result.status?.paused
              ? 'paused'
              : result.status?.error_state
                ? 'degraded'
                : result.status?.is_sleeping
                  ? 'resting'
                  : 'live',
        )
      } catch {
        if (active) setLifeState('quiet')
      }
    }
    void refreshPresence()
    const timer = window.setInterval(() => void refreshPresence(), 30_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [ready])
  useEffect(() => {
    if (!ready) return
    let active = true
    api<{ sprites?: unknown[] }>('/api/admin/sprites')
      .then((result) => {
        if (active) setSpriteCount(Array.isArray(result.sprites) ? result.sprites.length : 0)
      })
      .catch(() => {
        if (active) setSpriteCount(0)
      })
    return () => {
      active = false
    }
  }, [ready])
  useEffect(() => {
    if (!ready) return
    let active = true
    const normalizeCustomName = (raw?: string) => {
      const trimmed = (raw || '').trim()
      const lower = trimmed.toLowerCase()
      return !trimmed || lower === 'coworker' || trimmed === '搭档' ? '' : trimmed
    }
    api<{ name?: string }>('/api/admin/identity')
      .then((result) => {
        if (active) setDisplayName(normalizeCustomName(result.name))
      })
      .catch(() => {
        if (active) setDisplayName(normalizeCustomName(identity.name))
      })
    return () => {
      active = false
    }
  }, [ready, identity])
  const name = identity.name || ''
  useEffect(() => {
    const hub = tr('web.hub.title')
    document.title = showAdminNotFound
      ? `404 · ${hub}`
      : ready && displayName
        ? `${displayName} · ${hub}`
        : hub
  }, [showAdminNotFound, language, displayName, ready, tr])
  const confirmationName = identity.confirmation_name || ''
  if (!sessionChecked)
    return <AdminLoading message={t('shell.confirming_local_supervision_status')} />
  if (!ready)
    return (
      <AdminLogin
        onReady={(result) => {
          setIdentity(result)
          setReady(true)
        }}
      />
    )
  if (!bootstrap) return <AdminLoading message={t('shell.reading_initialization_status')} />
  if (bootstrap.required) {
    const firstRun = (
      <FirstRun
        data={bootstrap}
        onComplete={() => {
          setBootstrap({ required: false })
          location.reload()
        }}
      />
    )
    return pluginHostValue ? (
      <WebPluginHostProvider value={pluginHostValue}>{firstRun}</WebPluginHostProvider>
    ) : (
      firstRun
    )
  }

  function logout() {
    void (async () => {
      if (!(await navigation.confirmNavigation())) return
      navigation.clearDirtyOwners()
      clearAdminToken()
      location.reload()
    })()
  }

  const shellContent = (
    <PageChromeProvider publish={publishChrome} navigate={navigation.navigateHref}>
      <AdminReleaseBannerSlot />
      <AdminShell
        name={displayName}
        language={language}
        lifeState={lifeState}
        section={section}
        href={href}
        spriteCount={spriteCount}
        chrome={chrome}
        onNavigate={navigation.navigate}
        onNavigateHref={navigation.navigateHref}
        onSectionLinkClick={onSectionLinkClick}
        onLogout={logout}
        notFound={adminNotFound}
      >
        {adminNotFound ? (
          <ErrorStateCard
            variant="admin-404"
            align="start"
            kaomoji="(・-・?)"
            badgeLabel={t('common.error_404_admin_badge')}
            title={t('common.error_404_admin_title')}
            description={t('common.error_404_admin_desc')}
            pathLabel={`GET ${formatSafePathForDisplay(parsedUrl.pathname)}`}
            pathStatusTag="404"
            quickLinksTitle={t('common.error_404_quick_links')}
            quickLinks={[
              {
                id: 'overview',
                label: tr('web.hub.overview'),
                href: sectionHref('overview'),
                onClick: (event) => onSectionLinkClick(event, 'overview'),
              },
              {
                id: 'runtime',
                label: tr('web.hub.runtime'),
                href: sectionHref('runtime'),
                onClick: (event) => onSectionLinkClick(event, 'runtime'),
              },
              {
                id: 'settings',
                label: tr('web.hub.settings'),
                href: sectionHref('settings'),
                onClick: (event) => onSectionLinkClick(event, 'settings'),
              },
              {
                id: 'plugins',
                label: tr('web.hub.plugins'),
                href: sectionHref('plugins'),
                onClick: (event) => onSectionLinkClick(event, 'plugins'),
              },
            ]}
            actions={
              <>
                <Button variant="primary" onClick={() => navigation.navigate('overview')}>
                  {t('common.back_to_overview')}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    if (window.history.length > 1) window.history.back()
                    else navigation.navigate('overview')
                  }}
                >
                  {t('common.go_back')}
                </Button>
              </>
            }
            footerRight={t('common.error_404_cmd_k_hint')}
          />
        ) : pluginPath ? (
          <AdminPluginRouteOutlet
            pathname={parsedUrl.pathname}
            slug={pluginPath.slug}
            subpath={pluginPath.subpath}
            onReloadPlugin={(pluginId) => {
              void pluginHostValue?.loader.reloadPlugin(pluginId)
            }}
            onOpenPlugins={() => navigation.navigate('plugins')}
          />
        ) : legacyNetworkView ? (
          <LegacyNetworkOutlet
            onRedirect={(nextHref) => {
              const nextUrl = new URL(nextHref, window.location.href)
              window.history.replaceState(
                window.history.state,
                '',
                `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
              )
              pluginHostValue?.provider.setLocation(nextUrl.href)
              window.dispatchEvent(new PopStateEvent('popstate'))
            }}
            onOpenPlugins={() => navigation.navigateHref(sectionHref('plugins'))}
          />
        ) : legacyImView ? (
          <LegacyImOutlet
            search={parsedUrl.search}
            onRedirect={(nextHref) => {
              const nextUrl = new URL(nextHref, window.location.href)
              window.history.replaceState(
                window.history.state,
                '',
                `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
              )
              pluginHostValue?.provider.setLocation(nextUrl.href)
              window.dispatchEvent(new PopStateEvent('popstate'))
            }}
            onOpenPlugins={() => navigation.navigateHref(sectionHref('plugins'))}
          />
        ) : (
          <>
            {section === 'overview' && <Overview name={name} onNavigate={onSectionLinkClick} />}
            {section === 'usage' && (
              <UsageAnalyticsPage
                hostName={name}
                onOpenLogs={openRuntimeLogs}
                pricingHref={modelPricingHref()}
              />
            )}
            {section === 'models' && <Models hostName={name} />}
            {section === 'settings' && <Settings />}
            {section === 'memory' && (
              <MemoryCenter coworkerName={name} confirmationName={confirmationName} />
            )}
            {section === 'runtime' &&
              (isScopedMaintenance ? (
                <NoticeBanner tone="danger" role="alert">
                  {tr('web.hub.maintenance_host_only')}
                </NoticeBanner>
              ) : maintenanceView ? (
                <Maintenance confirmationName={confirmationName} />
              ) : (
                <Runtime hostName={name} />
              ))}
            {section === 'identity' && (
              <Identity onIdentity={setIdentity} hostName={identity.name} />
            )}
            {section === 'sprites' && <SpritesPage />}
            {section === 'people' && <PeopleView />}
            {section === 'content' && <ContentManager />}
            {section === 'plugins' && <PluginsPage />}
            {section === 'audit' && <Audit />}
          </>
        )}
      </AdminShell>
    </PageChromeProvider>
  )

  return (
    <DateTimeProvider
      serverTimezone={serverTimezone}
      locale={language === 'zh' ? 'zh-CN' : 'en-US'}
    >
      <NavigationGuardContext.Provider value={navigation.reportNavigationDirty}>
        <PluginRuntimeProvider enabled={ready}>
          {pluginHostValue ? (
            <WebPluginHostProvider value={pluginHostValue}>{shellContent}</WebPluginHostProvider>
          ) : (
            shellContent
          )}
        </PluginRuntimeProvider>
      </NavigationGuardContext.Provider>
    </DateTimeProvider>
  )
}
