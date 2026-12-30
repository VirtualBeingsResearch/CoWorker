import { ac } from './adminStyles'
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
  Blocks,
  Brain,
  ChevronLeft,
  ChevronRight,
  FileCog,
  Fingerprint,
  HeartPulse,
  LogOut,
  Search,
  Settings2,
  Sparkles,
  Users,
} from 'lucide-react'
import {
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_COMMAND_EP,
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
} from '@coworker/web-contracts'
import {
  useHostSlotEntries,
  useWebI18nRevision,
  useWebPluginHost,
} from '../runtime/WebPluginHostContext'
import { matchPluginRoutePattern, parseAdminPluginPath } from '../shell/pluginPaths'
import { LanguageSwitch, useAdminI18n } from '../i18n/admin'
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
] as const

const SECONDARY: readonly Section[] = ['identity', 'content', 'people']
const SECONDARY_ICONS: Partial<Record<Section, typeof Activity>> = {
  identity: Fingerprint,
  content: FileCog,
  people: Users,
}

const SETTINGS_GROUP_LABEL_KEY = {
  models: 'web.hub.model_routing',
  runtime: 'web.hub.core_runtime',
  tools: 'web.hub.core_runtime',
  channels: 'web.hub.connections',
  network: 'web.hub.connections',
  plugins: 'web.hub.plugin_extensions',
} as const

function settingsPanelGroupHref(group: string, field?: string): string {
  const params = new URLSearchParams()
  params.set('group', group)
  return `/admin/settings?${params.toString()}${field ? `#setting-${field}` : ''}`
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
  const { t, tr } = useAdminI18n()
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
  const webPluginHost = useWebPluginHost()
  const webI18nRevision = useWebI18nRevision()
  const pluginNavEntries = useHostSlotEntries(ADMIN_NAV_EP)
  const pluginRouteEntries = useHostSlotEntries(ADMIN_ROUTE_EP)
  const pluginSettingsEntries = useHostSlotEntries(ADMIN_SETTINGS_PANEL_EP)
  const pluginChannelEntries = useHostSlotEntries(ADMIN_CHANNEL_ITEM_EP)
  const pluginCommandEntries = useHostSlotEntries(ADMIN_COMMAND_EP)
  const dynamicChannelGroups = useMemo(
    () => pluginChannelEntries.map((entry) => entry.contribution.channelId),
    [pluginChannelEntries],
  )
  const translatePlugin = useCallback(
    (namespace: string, key: string) => {
      void webI18nRevision
      return webPluginHost
        ? webPluginHost.provider.translate(
            namespace,
            key,
            undefined,
            language === 'zh' ? 'zh-CN' : 'en',
          )
        : key
    },
    [webPluginHost, language, webI18nRevision],
  )
  const sortedPluginNav = useMemo(
    () => [...pluginNavEntries].sort((a, b) => a.contribution.order - b.contribution.order),
    [pluginNavEntries],
  )
  const primaryPluginNav = useMemo(
    () => sortedPluginNav.filter((entry) => entry.contribution.workspace === 'primary'),
    [sortedPluginNav],
  )
  const secondaryPluginNav = useMemo(
    () => sortedPluginNav.filter((entry) => entry.contribution.workspace === 'secondary'),
    [sortedPluginNav],
  )
  const settingsPluginNav = useMemo(
    () => sortedPluginNav.filter((entry) => entry.contribution.workspace === 'settings'),
    [sortedPluginNav],
  )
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
  const parsedUrl = new URL(href)
  const params = parsedUrl.searchParams
  const currentPathname = parsedUrl.pathname
  const activePluginPath = parseAdminPluginPath(currentPathname)
  const matchedPluginRoute = activePluginPath
    ? pluginRouteEntries.find((entry) =>
        Boolean(matchPluginRoutePattern(entry.contribution.pathPattern, currentPathname)),
      )
    : undefined
  const settingsMode = contentLayout(section, params) === 'settings'
  const normalizedQuery = settingsQuery.trim().toLocaleLowerCase()
  const settingsGroupParam = params.get('group') || 'llm'
  const activeSettingsPlugin =
    !activePluginPath && section === 'settings'
      ? pluginSettingsEntries.find((entry) => entry.contribution.group === settingsGroupParam)
      : undefined
  const dynamicSettingsItems = useMemo(
    () =>
      [...pluginSettingsEntries]
        .sort((a, b) => a.contribution.order - b.contribution.order)
        .map((entry) => {
          const panel = entry.contribution
          const groupLabelKey =
            SETTINGS_GROUP_LABEL_KEY[panel.settingsGroup ?? 'plugins'] ??
            'web.hub.plugin_extensions'
          const label = translatePlugin(panel.namespace, panel.navLabelKey)
          const description = panel.descriptionKey
            ? translatePlugin(panel.namespace, panel.descriptionKey)
            : ''
          return {
            entry,
            id: `plugin-setting:${entry.pluginId}:${panel.key}`,
            group: panel.group,
            groupLabelKey,
            label,
            description,
            href: settingsPanelGroupHref(panel.group),
            searchTerms: panel.searchTerms ?? [],
          }
        }),
    [pluginSettingsEntries, translatePlugin],
  )
  const settingsGroups = SETTINGS_GROUPS.map((group) => {
    const activeItems = group.items.filter((item) => isNavActive(item.pluginId, item.pluginIds))
    const dynamicForGroup = dynamicSettingsItems.filter(
      (item) => item.groupLabelKey === group.labelKey,
    )
    const groupMatchesQuery = tr(group.labelKey).toLocaleLowerCase().includes(normalizedQuery)
    const filteredCore = groupMatchesQuery
      ? activeItems
      : activeItems.filter((item) =>
          tr(item.labelKey).toLocaleLowerCase().includes(normalizedQuery),
        )
    const filteredDynamic = groupMatchesQuery
      ? dynamicForGroup
      : dynamicForGroup.filter(
          (item) =>
            item.label.toLocaleLowerCase().includes(normalizedQuery) ||
            item.description.toLocaleLowerCase().includes(normalizedQuery) ||
            item.searchTerms.some((term) => term.toLocaleLowerCase().includes(normalizedQuery)),
        )
    return {
      labelKey: group.labelKey,
      items: filteredCore,
      dynamicItems: filteredDynamic,
    }
  }).filter((group) => group.items.length > 0 || group.dynamicItems.length > 0)
  const dynamicMatchedFields = useMemo(() => {
    if (!normalizedQuery) return []
    const matches: Array<{
      id: string
      label: string
      groupLabelKey: string
      cardTitle: string
      href: string
    }> = []
    for (const entry of pluginSettingsEntries) {
      const panel = entry.contribution
      const groupLabelKey =
        SETTINGS_GROUP_LABEL_KEY[panel.settingsGroup ?? 'plugins'] ?? 'web.hub.plugin_extensions'
      for (const sf of panel.searchFields ?? []) {
        const label = translatePlugin(panel.namespace, sf.labelKey)
        const cardTitle = translatePlugin(panel.namespace, sf.cardTitleKey)
        const haystack = [label, cardTitle, sf.field, `${panel.group}.${sf.field}`]
        if (haystack.some((part) => part.toLocaleLowerCase().includes(normalizedQuery))) {
          matches.push({
            id: `plugin-field:${entry.pluginId}:${panel.group}:${sf.field}`,
            label,
            groupLabelKey,
            cardTitle,
            href: settingsPanelGroupHref(panel.group, sf.field),
          })
        }
      }
    }
    return matches
  }, [normalizedQuery, pluginSettingsEntries, translatePlugin])
  const matchedFields = normalizedQuery
    ? [
        ...searchSettingsFields(normalizedQuery, t, 8).filter((entry) =>
          isPluginActive(settingsPanelRegistration(entry.group)?.pluginId),
        ),
        ...dynamicMatchedFields,
      ].slice(0, 12)
    : []
  const activeItem = activeSettingsItem(section, params, dynamicChannelGroups)
  const lifeLabel =
    lifeState === 'resting'
      ? tr('web.hub.idle')
      : t(
          lifeState === 'live'
            ? 'shell.life_signal_online'
            : lifeState === 'paused'
              ? 'shell.paused'
              : lifeState === 'degraded'
                ? 'shell.backing_off_after_request_error'
                : 'shell.waiting_for_life_signal',
        )
  const crumbs = activePluginPath
    ? [
        {
          label: matchedPluginRoute
            ? translatePlugin(
                matchedPluginRoute.contribution.namespace,
                matchedPluginRoute.contribution.titleKey,
              )
            : activePluginPath.slug,
          key: `plugin:${activePluginPath.slug}`,
        },
      ]
    : activeSettingsPlugin
      ? [
          { label: tr('web.hub.settings_root'), key: 'web.hub.settings_root' },
          {
            label: tr(
              SETTINGS_GROUP_LABEL_KEY[
                activeSettingsPlugin.contribution.settingsGroup ?? 'plugins'
              ] ?? 'web.hub.plugin_extensions',
            ),
            key: `plugin-group:${activeSettingsPlugin.contribution.settingsGroup ?? 'plugins'}`,
          },
          {
            label: translatePlugin(
              activeSettingsPlugin.contribution.namespace,
              activeSettingsPlugin.contribution.navLabelKey,
            ),
            key: `plugin-setting:${activeSettingsPlugin.pluginId}:${activeSettingsPlugin.contribution.key}`,
          },
        ]
      : pageCrumbs(section, params, dynamicChannelGroups).map((crumb) => ({
          label: tr(crumb.labelKey),
          key: crumb.labelKey,
        }))
  const secondaryLink = (id: Section) => {
    const ItemIcon = PRIMARY.find(([sectionId]) => sectionId === id)?.[2] ?? SECONDARY_ICONS[id]
    const selected = !activePluginPath && section === id
    return (
      <a
        className={ac(`workspace-section-link${selected ? ' active' : ''}`)}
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
  const renderPluginNavLink = (entry: (typeof sortedPluginNav)[number]) => {
    const nav = entry.contribution
    const NavIcon = nav.icon ?? Blocks
    const selected = currentPathname === nav.path || currentPathname.startsWith(`${nav.path}/`)
    return (
      <a
        className={ac(`workspace-section-link${selected ? ' active' : ''}`)}
        href={nav.path}
        onClick={(event) => followLink(event, onNavigateHref)}
        aria-current={selected ? 'page' : undefined}
        data-cw-plugin-nav={`${entry.pluginId}:${nav.id}`}
        key={`${entry.pluginId}:${nav.id}`}
      >
        <NavIcon size={16} />
        <span>{translatePlugin(nav.namespace, nav.labelKey)}</span>
        {nav.badge !== undefined ? <em className={ac('nav-count')}>{nav.badge}</em> : null}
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
        ...dynamicSettingsItems.map((item) => ({
          id: item.id,
          label: item.label,
          hint: tr(item.groupLabelKey),
          run: () => {
            setPaletteOpen(false)
            onNavigateHref(item.href)
          },
        })),
        ...pluginSettingsEntries.flatMap((entry) => {
          const panel = entry.contribution
          const groupLabelKey =
            SETTINGS_GROUP_LABEL_KEY[panel.settingsGroup ?? 'plugins'] ??
            'web.hub.plugin_extensions'
          return (panel.searchFields ?? []).map((sf) => ({
            id: `plugin-cmd-field:${entry.pluginId}:${panel.group}:${sf.field}`,
            label: `${translatePlugin(panel.namespace, sf.labelKey)} (${sf.field})`,
            hint: `${tr(groupLabelKey)} · ${translatePlugin(panel.namespace, sf.cardTitleKey)}`,
            run: () => {
              setPaletteOpen(false)
              onNavigateHref(settingsPanelGroupHref(panel.group, sf.field))
            },
          }))
        }),
        ...pluginCommandEntries.map((entry) => ({
          id: `plugin-cmd:${entry.pluginId}:${entry.contribution.id}`,
          label: translatePlugin(entry.contribution.namespace, entry.contribution.labelKey),
          hint: entry.pluginId,
          keywords: entry.contribution.keywords,
          run: () => {
            setPaletteOpen(false)
            void Promise.resolve()
              .then(() => entry.contribution.run())
              .catch(() => undefined)
          },
        })),
      ]
    : []
  return (
    <main
      className={ac(`admin-shell life-${lifeState}${settingsMode ? ' settings-mode' : ''}`)}
      data-language={language}
      data-layout={layout}
    >
      <aside className={ac('admin-sidebar')}>
        {settingsMode ? (
          <>
            <button
              className={ac('admin-back-link')}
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
                className: ac('settings-sidebar-search'),
                icon: <Search size={15} aria-hidden="true" />,
              }}
            />
            <nav
              className={ac('workspace-nav settings-sidebar-nav')}
              aria-label={tr('web.hub.settings')}
            >
              {settingsGroups.length === 0 && matchedFields.length === 0 && (
                <p className={ac('settings-sidebar-empty')} role="status">
                  {tr('web.hub.no_matches')}
                </p>
              )}
              {settingsGroups.map((group) => (
                <section className={ac('settings-sidebar-group')} key={group.labelKey}>
                  <h2>{tr(group.labelKey)}</h2>
                  {group.items.map((item) => (
                    <a
                      className={ac(
                        `workspace-section-link${!activeSettingsPlugin && activeItem?.id === item.id ? ' active' : ''}`,
                      )}
                      href={settingsItemHref(item)}
                      aria-current={
                        !activeSettingsPlugin && activeItem?.id === item.id ? 'page' : undefined
                      }
                      key={item.id}
                      onClick={(event) => followLink(event, onNavigateHref)}
                    >
                      <item.icon size={16} />
                      <span>{tr(item.labelKey)}</span>
                    </a>
                  ))}
                  {group.dynamicItems.map((item) => {
                    const selected =
                      activeSettingsPlugin?.pluginId === item.entry.pluginId &&
                      activeSettingsPlugin?.contribution.key === item.entry.contribution.key
                    return (
                      <a
                        className={ac(`workspace-section-link${selected ? ' active' : ''}`)}
                        href={item.href}
                        aria-current={selected ? 'page' : undefined}
                        data-cw-plugin-setting={`${item.entry.contribution.namespace}:${item.entry.contribution.key}`}
                        key={item.id}
                        onClick={(event) => followLink(event, onNavigateHref)}
                      >
                        <Settings2 size={16} />
                        <span>{item.label}</span>
                      </a>
                    )
                  })}
                </section>
              ))}
              {settingsPluginNav.length > 0 && (
                <section className={ac('settings-sidebar-group')}>
                  <h2>{tr('web.hub.plugins')}</h2>
                  {settingsPluginNav.map(renderPluginNavLink)}
                </section>
              )}
              {matchedFields.length > 0 && (
                <section className={ac('settings-sidebar-group settings-sidebar-matches')}>
                  <h2>{t('shell.matching_settings')}</h2>
                  {matchedFields.map((entry) => {
                    const isPluginField = entry.id.startsWith('plugin-field:')
                    const displayLabel = isPluginField ? entry.label : t(entry.label)
                    const displayCard = isPluginField ? entry.cardTitle : t(entry.cardTitle)
                    return (
                      <a
                        className={ac('workspace-section-link settings-sidebar-field-link')}
                        href={entry.href}
                        key={entry.id}
                        onClick={(event) => followLink(event, onNavigateHref)}
                      >
                        <span>{displayLabel}</span>
                        <small>
                          {tr(entry.groupLabelKey)} · {displayCard}
                        </small>
                      </a>
                    )
                  })}
                </section>
              )}
            </nav>
          </>
        ) : (
          <>
            <div className={ac('admin-brand')}>
              <img src="/favicon.png" alt="" />
              <b title={brand}>{brand}</b>
              <button
                type="button"
                className={ac('hub-shortcut')}
                aria-label={tr('web.hub.commands')}
                aria-keyshortcuts="Meta+K Control+K"
                onClick={() => setPaletteOpen(true)}
              >
                <kbd>⌘K</kbd>
              </button>
            </div>
            <nav className={ac('workspace-nav')} aria-label={tr('web.hub.title')}>
              {visiblePrimary.map(([id, key, Icon]) => {
                const selected = !activePluginPath && section === id
                return (
                  <a
                    className={ac(`workspace-section-link${selected ? ' active' : ''}`)}
                    href={sectionHref(id)}
                    onClick={(event) => onSectionLinkClick(event, id)}
                    aria-current={selected ? 'page' : undefined}
                    key={id}
                  >
                    <Icon size={16} />
                    <span>{tr(key)}</span>
                    {id === 'sprites' && spriteCount ? (
                      <em className={ac('nav-count')}>{spriteCount}</em>
                    ) : null}
                  </a>
                )
              })}
              {primaryPluginNav.map(renderPluginNavLink)}
              {(visibleSecondary.length > 0 || secondaryPluginNav.length > 0) && (
                <details className={ac('identity-nav-group')} ref={identityGroupRef}>
                  <summary>
                    <Fingerprint size={16} />
                    <span>{tr('web.hub.identity_group')}</span>
                    <ChevronRight className={ac('identity-chevron')} size={14} />
                  </summary>
                  <div
                    onClick={() => {
                      if (identityGroupRef.current) identityGroupRef.current.open = false
                    }}
                  >
                    {visibleSecondary.map((id) => secondaryLink(id))}
                    {secondaryPluginNav.map(renderPluginNavLink)}
                  </div>
                </details>
              )}
            </nav>
            <div className={ac('sidebar-foot')}>
              <a
                className={ac('workspace-section-link settings-entry')}
                href={settingsItemHref(SETTINGS_ITEMS[0])}
                onClick={(event) => followLink(event, onNavigateHref)}
              >
                <Settings2 size={16} />
                <span>{tr('web.hub.settings')}</span>
              </a>
              <div className={ac('sidebar-presence-row')}>
                <span className={ac('sidebar-presence')}>
                  <i />
                  {lifeLabel}
                </span>
                <button type="button" className={ac('sidebar-exit')} onClick={onLogout}>
                  <LogOut size={13} />
                  <span>{tr('web.hub.exit')}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </aside>
      <section className={ac('admin-main')} data-section={section}>
        <header className={ac('admin-topbar')}>
          <div className={ac('topbar-title')}>
            <div className={ac('topbar-heading')}>
              {crumbs.map((crumb, index) =>
                index === crumbs.length - 1 ? (
                  <h1 key={crumb.key}>{crumb.label}</h1>
                ) : (
                  <span className={ac('topbar-crumb')} key={crumb.key}>
                    {crumb.label}
                    <i aria-hidden="true">/</i>
                  </span>
                ),
              )}
            </div>
            {chrome.description ? (
              <span className={ac('topbar-description')}>{chrome.description}</span>
            ) : null}
            {chrome.subject ? <div className={ac('topbar-subject')}>{chrome.subject}</div> : null}
          </div>
          <div className={ac('topbar-actions')}>
            {settingsMode && (
              <button
                className={ac('mobile-hub-back')}
                type="button"
                onClick={() => onNavigate('overview')}
              >
                <ChevronLeft size={15} />
                <span>{tr('web.hub.back')}</span>
              </button>
            )}
            {chrome.actions}
            <div className={ac('admin-local-preferences')}>
              <ThemeCycleButton
                className={ac('hub-theme-cycle')}
                labels={{
                  appearance: t('common.appearance'),
                  system: t('shell.system'),
                  light: t('common.light'),
                  dark: t('common.dark'),
                }}
              />
              <LanguageSwitch className={ac('admin-language-toggle')} />
            </div>
            {!settingsMode && (
              <a
                className={ac('mobile-settings-link')}
                href={settingsItemHref(SETTINGS_ITEMS[0])}
                onClick={(event) => followLink(event, onNavigateHref)}
                aria-label={tr('web.hub.settings')}
              >
                <Settings2 size={16} />
              </a>
            )}
            <a className={ac('topbar-portal-link')} href="/">
              {tr('web.hub.life_home')}
            </a>
            <Button
              className={ac('mobile-hub-logout')}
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
        {chrome.banner ? <div className={ac('admin-banner')}>{chrome.banner}</div> : null}
        {chromeTabs ? <div className={ac('admin-tabbar')}>{chromeTabs}</div> : null}
        <div className={ac(`admin-content layout-${layout}`)}>{children}</div>
      </section>
      {paletteOpen && (
        <CommandPalette
          title={tr('web.hub.commands')}
          searchLabel={tr('web.hub.search_commands')}
          emptyLabel={tr('web.hub.no_matches')}
          closeLabel={t('common.off')}
          onDismiss={() => setPaletteOpen(false)}
          commands={paletteCommands}
        />
      )}
    </main>
  )
}
