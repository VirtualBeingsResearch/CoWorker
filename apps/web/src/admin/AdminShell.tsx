import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { CommandPalette } from '@coworker/ui/patterns'
import { Button, SearchField } from '@coworker/ui/primitives'
import {
  Activity,
  BarChart3,
  Brain,
  ChevronLeft,
  ChevronRight,
  FileCog,
  Fingerprint,
  HeartPulse,
  LogOut,
  Network,
  Search,
  Settings2,
  Sparkles,
  Users,
} from 'lucide-react'
import { LanguageSwitch, t, tr } from '../i18n/admin'
import { ThemeCycleButton } from '../theme/ThemeSwitch'
import {
  activeSettingsItem,
  contentLayout,
  pageCrumbs,
  sectionHref,
  sectionPluginIds,
  SETTINGS_GROUPS,
  SETTINGS_ITEMS,
  settingsItemHref,
  SECTION_LABEL_KEY,
  type Section,
} from './adminNavigation'
import { settingsPanelRegistration } from './settings/registry'
import { searchSettingsFields, SETTINGS_FIELD_INDEX } from './settings/settingsSearchIndex'
import type { HubChrome } from './pageChrome'
import { usePluginRuntime } from './pluginRuntime'

export type LifeState = 'live' | 'resting' | 'paused' | 'degraded' | 'quiet'

type AdminShellProps = {
  name: string
  language: string
  lifeState: LifeState
  section: Section
  href: string
  spriteCount?: number
  chrome: HubChrome
  onNavigate: (next: Section) => void
  onNavigateHref: (href: string) => void
  onSectionLinkClick: (event: MouseEvent<HTMLAnchorElement>, next: Section) => void
  onLogout: () => void
  children: ReactNode
}

const PRIMARY = [
  ['overview', 'web.hub.overview', HeartPulse],
  ['usage', 'web.hub.analytics', BarChart3],
  ['runtime', 'web.hub.runtime', Activity],
  ['memory', 'web.hub.memory', Brain],
  ['sprites', 'web.hub.sprites', Sparkles],
  ['attention', 'web.hub.network', Network],
] as const

const SECONDARY: readonly Section[] = ['identity', 'content', 'people']
const SECONDARY_ICONS: Partial<Record<Section, typeof Activity>> = {
  identity: Fingerprint,
  content: FileCog,
  people: Users,
}

function followLink(event: MouseEvent<HTMLAnchorElement>, navigate: (href: string) => void) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return
  event.preventDefault()
  navigate(event.currentTarget.href)
}

export function AdminShell({
  name,
  language,
  lifeState,
  section,
  href,
  spriteCount,
  chrome,
  onNavigate,
  onNavigateHref,
  onSectionLinkClick,
  onLogout,
  children,
}: AdminShellProps) {
  const [settingsQuery, setSettingsQuery] = useState('')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const identityGroupRef = useRef<HTMLDetailsElement | null>(null)
  // Keep a member section's group open on first paint only; afterwards the
  // group is a plain disclosure the visitor opens and closes themselves.
  const identityGroupOpenOnMount = useRef(SECONDARY.includes(section))
  useEffect(() => {
    const details = identityGroupRef.current
    if (!details) return
    if (identityGroupOpenOnMount.current) {
      details.open = true
      identityGroupOpenOnMount.current = false
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!details.open || !(event.target instanceof Node) || details.contains(event.target)) return
      details.open = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || event.key !== 'Escape' || !details.open)
        return
      details.open = false
      details.querySelector('summary')?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k'
      )
        return
      event.preventDefault()
      setPaletteOpen(true)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  const { isPluginActive } = usePluginRuntime()
  const isNavActive = useCallback(
    (pluginId?: string, pluginIds?: readonly string[]): boolean => {
      if (pluginIds && pluginIds.length > 0) {
        return pluginIds.some((id) => isPluginActive(id))
      }
      return isPluginActive(pluginId)
    },
    [isPluginActive],
  )
  const visiblePrimary = useMemo(
    () => PRIMARY.filter(([id]) => isNavActive(undefined, sectionPluginIds(id))),
    [isNavActive],
  )
  const visibleSecondary = useMemo(
    () => SECONDARY.filter((id) => isNavActive(undefined, sectionPluginIds(id))),
    [isNavActive],
  )
  const visibleSettingsItems = useMemo(
    () => SETTINGS_ITEMS.filter((item) => isNavActive(item.pluginId, item.pluginIds)),
    [isNavActive],
  )
  const params = new URL(href).searchParams
  const settingsMode = contentLayout(section, params) === 'settings'
  const normalizedQuery = settingsQuery.trim().toLocaleLowerCase()
  const settingsGroups = SETTINGS_GROUPS.map((group) => {
    const activeItems = group.items.filter((item) => isNavActive(item.pluginId, item.pluginIds))
    return {
      labelKey: group.labelKey,
      items: tr(group.labelKey).toLocaleLowerCase().includes(normalizedQuery)
        ? activeItems
        : activeItems.filter((item) =>
            tr(item.labelKey).toLocaleLowerCase().includes(normalizedQuery),
          ),
    }
  }).filter((group) => group.items.length > 0)
  const matchedFields = normalizedQuery
    ? searchSettingsFields(normalizedQuery, t, 8).filter((entry) =>
        isPluginActive(settingsPanelRegistration(entry.group)?.pluginId),
      )
    : []
  const activeItem = activeSettingsItem(section, params)
  const lifeLabel =
    lifeState === 'resting'
      ? tr('web.hub.idle')
      : t(
          lifeState === 'live'
            ? '生命信号在线'
            : lifeState === 'paused'
              ? '已暂停响应'
              : lifeState === 'degraded'
                ? '请求异常退避中'
                : '等待生命信号',
        )
  const crumbs = pageCrumbs(section, params)
  const secondaryLink = (id: Section) => {
    const ItemIcon = PRIMARY.find(([sectionId]) => sectionId === id)?.[2] ?? SECONDARY_ICONS[id]
    const selected = section === id
    return (
      <a
        className={`workspace-section-link${selected ? ' active' : ''}`}
        href={sectionHref(id)}
        onClick={(event) => onSectionLinkClick(event, id)}
        aria-current={selected ? 'page' : undefined}
        key={id}
      >
        {ItemIcon ? <ItemIcon size={16} /> : null}
        <span>{tr(SECTION_LABEL_KEY[id] || 'web.hub.title')}</span>
      </a>
    )
  }
  const brand = name ? `${name} · ${tr('web.hub.title')}` : tr('web.hub.title')
  const chromeTabs = chrome.tabs
  const layout = contentLayout(section, params)
  const paletteCommands = paletteOpen
    ? [
        ...visiblePrimary
          .map(([id]) => id as Section)
          .concat(visibleSecondary)
          .map((id) => ({
            id,
            label: tr(SECTION_LABEL_KEY[id] || 'web.hub.title'),
            run: () => {
              setPaletteOpen(false)
              onNavigate(id)
            },
          })),
        ...visibleSettingsItems.map((item) => ({
          id: `setting-${item.id}`,
          label: tr(item.labelKey),
          hint: tr(item.groupLabelKey),
          run: () => {
            setPaletteOpen(false)
            onNavigateHref(settingsItemHref(item))
          },
        })),
        ...SETTINGS_FIELD_INDEX.filter(
          (entry) =>
            isPluginActive(settingsPanelRegistration(entry.group)?.pluginId) &&
            t(entry.label).toLocaleLowerCase() !== tr(entry.groupLabelKey).toLocaleLowerCase(),
        ).map((entry) => ({
          id: entry.id,
          label: `${t(entry.label)} (${entry.field})`,
          hint: `${tr(entry.groupLabelKey)} · ${t(entry.cardTitle)}`,
          run: () => {
            setPaletteOpen(false)
            onNavigateHref(entry.href)
          },
        })),
      ]
    : []
  return (
    <main
      className={`admin-shell life-${lifeState}${settingsMode ? ' settings-mode' : ''}`}
      data-language={language}
      data-layout={layout}
    >
      <aside className="admin-sidebar">
        {settingsMode ? (
          <>
            <button
              className="admin-back-link"
              type="button"
              onClick={() => onNavigate('overview')}
            >
              <ChevronLeft size={15} />
              {tr('web.hub.back')}
            </button>
            <SearchField
              aria-label={tr('web.hub.search_settings')}
              placeholder={tr('web.hub.search_settings')}
              value={settingsQuery}
              onChange={setSettingsQuery}
              decoration={{
                className: 'settings-sidebar-search',
                icon: <Search size={15} aria-hidden="true" />,
              }}
            />
            <nav className="workspace-nav settings-sidebar-nav" aria-label={tr('web.hub.settings')}>
              {settingsGroups.length === 0 && matchedFields.length === 0 && (
                <p className="settings-sidebar-empty" role="status">
                  {tr('web.hub.no_matches')}
                </p>
              )}
              {settingsGroups.map((group) => (
                <section className="settings-sidebar-group" key={group.labelKey}>
                  <h2>{tr(group.labelKey)}</h2>
                  {group.items.map((item) => (
                    <a
                      className={`workspace-section-link${activeItem?.id === item.id ? ' active' : ''}`}
                      href={settingsItemHref(item)}
                      aria-current={activeItem?.id === item.id ? 'page' : undefined}
                      key={item.id}
                      onClick={(event) => followLink(event, onNavigateHref)}
                    >
                      <item.icon size={16} />
                      <span>{tr(item.labelKey)}</span>
                    </a>
                  ))}
                </section>
              ))}
              {matchedFields.length > 0 && (
                <section className="settings-sidebar-group settings-sidebar-matches">
                  <h2>{t('匹配的配置项')}</h2>
                  {matchedFields.map((entry) => (
                    <a
                      className="workspace-section-link settings-sidebar-field-link"
                      href={entry.href}
                      key={entry.id}
                      onClick={(event) => followLink(event, onNavigateHref)}
                    >
                      <span>{t(entry.label)}</span>
                      <small>
                        {tr(entry.groupLabelKey)} · {t(entry.cardTitle)}
                      </small>
                    </a>
                  ))}
                </section>
              )}
            </nav>
          </>
        ) : (
          <>
            <div className="admin-brand">
              <img src="/favicon.png" alt="" />
              <b title={brand}>{brand}</b>
              <button
                type="button"
                className="hub-shortcut"
                aria-label={tr('web.hub.commands')}
                aria-keyshortcuts="Meta+K Control+K"
                onClick={() => setPaletteOpen(true)}
              >
                <kbd>⌘K</kbd>
              </button>
            </div>
            <nav className="workspace-nav" aria-label={tr('web.hub.title')}>
              {visiblePrimary.map(([id, key, Icon]) => (
                <a
                  className={`workspace-section-link${section === id ? ' active' : ''}`}
                  href={sectionHref(id)}
                  onClick={(event) => onSectionLinkClick(event, id)}
                  aria-current={section === id ? 'page' : undefined}
                  key={id}
                >
                  <Icon size={16} />
                  <span>{tr(key)}</span>
                  {id === 'sprites' && spriteCount ? (
                    <em className="nav-count">{spriteCount}</em>
                  ) : null}
                </a>
              ))}
              {visibleSecondary.length > 0 && (
                <details className="identity-nav-group" ref={identityGroupRef}>
                  <summary>
                    <Fingerprint size={16} />
                    <span>{tr('web.hub.identity_group')}</span>
                    <ChevronRight className="identity-chevron" size={14} />
                  </summary>
                  <div
                    onClick={() => {
                      if (identityGroupRef.current) identityGroupRef.current.open = false
                    }}
                  >
                    {visibleSecondary.map((id) => secondaryLink(id))}
                  </div>
                </details>
              )}
            </nav>
            <div className="sidebar-foot">
              <a
                className="workspace-section-link settings-entry"
                href={settingsItemHref(SETTINGS_ITEMS[0])}
                onClick={(event) => followLink(event, onNavigateHref)}
              >
                <Settings2 size={16} />
                <span>{tr('web.hub.settings')}</span>
              </a>
              <div className="sidebar-presence-row">
                <span className="sidebar-presence">
                  <i />
                  {lifeLabel}
                </span>
                <button type="button" className="sidebar-exit" onClick={onLogout}>
                  <LogOut size={13} />
                  <span>{tr('web.hub.exit')}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </aside>
      <section className="admin-main" data-section={section}>
        <header className="admin-topbar">
          <div className="topbar-title">
            <div className="topbar-heading">
              {crumbs.map((crumb, index) =>
                index === crumbs.length - 1 ? (
                  <h1 key={crumb.labelKey}>{tr(crumb.labelKey)}</h1>
                ) : (
                  <span className="topbar-crumb" key={crumb.labelKey}>
                    {tr(crumb.labelKey)}
                    <i aria-hidden="true">/</i>
                  </span>
                ),
              )}
            </div>
            {chrome.description ? (
              <span className="topbar-description">{chrome.description}</span>
            ) : null}
            {chrome.subject ? <div className="topbar-subject">{chrome.subject}</div> : null}
          </div>
          <div className="topbar-actions">
            {settingsMode && (
              <button
                className="mobile-hub-back"
                type="button"
                onClick={() => onNavigate('overview')}
              >
                <ChevronLeft size={15} />
                <span>{tr('web.hub.back')}</span>
              </button>
            )}
            {chrome.actions}
            <div className="admin-local-preferences">
              <ThemeCycleButton
                labels={{
                  appearance: t('界面外观'),
                  system: t('跟随系统'),
                  light: t('浅色'),
                  dark: t('深色'),
                }}
              />
              <LanguageSwitch className="admin-language-toggle" />
            </div>
            {!settingsMode && (
              <a
                className="mobile-settings-link"
                href={settingsItemHref(SETTINGS_ITEMS[0])}
                onClick={(event) => followLink(event, onNavigateHref)}
                aria-label={tr('web.hub.settings')}
              >
                <Settings2 size={16} />
              </a>
            )}
            <a className="topbar-portal-link" href="/">
              {tr('web.hub.life_home')}
            </a>
            <Button
              className="mobile-hub-logout"
              variant="ghost"
              size="sm"
              aria-label={tr('web.hub.exit')}
              title={tr('web.hub.exit')}
              onClick={onLogout}
            >
              <LogOut size={16} />
            </Button>
          </div>
        </header>
        {chrome.banner ? <div className="admin-banner">{chrome.banner}</div> : null}
        {chromeTabs ? <div className="admin-tabbar">{chromeTabs}</div> : null}
        <div className={`admin-content layout-${layout}`}>{children}</div>
      </section>
      {paletteOpen && (
        <CommandPalette
          title={tr('web.hub.commands')}
          searchLabel={tr('web.hub.search_commands')}
          emptyLabel={tr('web.hub.no_matches')}
          closeLabel={t('关闭')}
          onDismiss={() => setPaletteOpen(false)}
          commands={paletteCommands}
        />
      )}
    </main>
  )
}
