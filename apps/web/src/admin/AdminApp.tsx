import { useCallback, useEffect, useMemo, useState } from 'react'
import { readAdminToken, clearAdminToken } from '../lib/adminToken'
// Load the shared styles, feature styles, and responsive overrides in cascade order.
import './styles/foundation.css'
import './styles/access.css'
import './styles/actions.css'
import './styles/shell.css'
import './styles/overview.css'
import './styles/usage-analytics.css'
import './styles/form-controls.css'
import './styles/panels-and-forms.css'
import './styles/settings-and-models.css'
import './styles/runtime.css'
import './styles/memory-and-logs.css'
import './styles/identity-and-content.css'
import './styles/audit.css'
import './styles/typography-and-motion.css'
import './styles/responsive.css'
import './styles/relay.css'
import './styles/people.css'
import './styles/responsive-refinements.css'
import './styles/tunnel.css'
import './styles/sprites-and-subject.css'
import './styles/hub-refresh.css'
import { type AdminIdentity, AdminLoading, AdminLogin } from './AdminLogin'
import { type LifeState, AdminShell } from './AdminShell'
import { modelPricingHref } from './adminNavigation'
import { useAdminNavigation, NavigationGuardContext } from './useAdminNavigation'
import { PageChromeProvider, type HubChrome } from './pageChrome'
import { PluginRuntimeProvider } from './pluginRuntime'
import type { Json } from './settings/types'
import { useAdminI18n, t, tr } from '../i18n/admin'
import { SpritesPage } from './SpriteAdmin'
import { AttentionRoomsPage } from './attention/AttentionRoomsPage'
import { api } from './primitives'
import { setServerTimezone } from '../lib/dateTime'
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
import { RelayAccess } from './AdminRelayPage'
import { Runtime } from './AdminRuntimePage'
import { Settings } from './AdminSettingsPage'
import { NoticeBanner } from '@coworker/ui/patterns'

export default function AdminApp() {
  const { language } = useAdminI18n()
  const [ready, setReady] = useState(false)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [bootstrap, setBootstrap] = useState<Json | null>(null)
  const [identity, setIdentity] = useState<AdminIdentity>({ name: '', confirmation_name: '' })
  const [displayName, setDisplayName] = useState('')
  const navigation = useAdminNavigation()
  const { section, href, onSectionLinkClick, openRuntimeLogs } = navigation
  const params = new URL(href).searchParams
  const maintenanceView = section === 'runtime' && params.get('runtime_tab') === 'maintenance'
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
  useEffect(() => {
    if (!ready) return
    api<Json>('/api/admin/bootstrap')
      .then((result) => {
        setServerTimezone(result.server_timezone)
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
    document.title = ready && displayName ? `${displayName} · ${hub}` : hub
  }, [language, displayName, ready])
  const confirmationName = identity.confirmation_name || ''
  if (!sessionChecked) return <AdminLoading message={t('正在确认本地值守状态…')} />
  if (!ready)
    return (
      <AdminLogin
        onReady={(result) => {
          setIdentity(result)
          setReady(true)
        }}
      />
    )
  if (!bootstrap) return <AdminLoading message={t('正在读取初始化状态…')} />
  if (bootstrap.required)
    return (
      <FirstRun
        data={bootstrap}
        onComplete={() => {
          setBootstrap({ required: false })
          location.reload()
        }}
      />
    )

  function logout() {
    void (async () => {
      if (!(await navigation.confirmNavigation())) return
      navigation.clearDirtyOwners()
      clearAdminToken()
      location.reload()
    })()
  }

  return (
    <NavigationGuardContext.Provider value={navigation.reportNavigationDirty}>
      <PluginRuntimeProvider enabled={ready}>
        <PageChromeProvider publish={publishChrome} navigate={navigation.navigateHref}>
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
          >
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
            {section === 'attention' && <AttentionRoomsPage hostName={name} />}
            {section === 'relay' && <RelayAccess />}
            {section === 'plugins' && <PluginsPage />}
            {section === 'audit' && <Audit />}
          </AdminShell>
        </PageChromeProvider>
      </PluginRuntimeProvider>
    </NavigationGuardContext.Provider>
  )
}
