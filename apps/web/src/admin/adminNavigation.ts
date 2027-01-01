import {
  Activity,
  BarChart3,
  Blocks,
  Bot,
  Brain,
  Database,
  FileCog,
  Fingerprint,
  HeartPulse,
  KeyRound,
  Languages,
  MessagesSquare,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  Wrench,
} from 'lucide-react'
import { parseAdminPluginPath } from '../shell/pluginPaths.ts'

export type Section =
  | 'overview'
  | 'usage'
  | 'memory'
  | 'models'
  | 'settings'
  | 'runtime'
  | 'identity'
  | 'people'
  | 'sprites'
  | 'content'
  | 'plugins'
  | 'audit'
export type Workspace = 'overview' | 'operations' | 'configuration' | 'relationships' | 'advanced'
export const NAV: Array<{
  id: Section
  label: string
  description: string
  workspace: Workspace
  icon: typeof Activity
  /** Optional owning server plugin ID; hidden when that plugin is inactive. */
  pluginId?: string
  /** Optional list of owning plugin IDs; stays visible while ANY one is active. */
  pluginIds?: readonly string[]
}> = [
  {
    id: 'overview',
    label: 'shell.overview_2',
    description: 'shell.status_model_usage_and_key_runtime_metrics',
    workspace: 'overview',
    icon: HeartPulse,
  },
  {
    id: 'usage',
    label: 'shell.runtime_analytics',
    description: 'shell.tokens_tools_skill_loads_and_autonomous',
    workspace: 'overview',
    icon: BarChart3,
  },
  {
    id: 'runtime',
    label: 'common.runtime_center',
    description: 'shell.tasks_triggers_runtime_ledger_and_maintenance',
    workspace: 'operations',
    icon: Activity,
  },
  {
    id: 'memory',
    label: 'common.memory_center',
    description: 'common.short_term_context_long_term_recall_and',
    workspace: 'operations',
    icon: Database,
  },
  {
    id: 'audit',
    label: 'shell.diagnostics_audit',
    description: 'shell.event_loop_health_and_administrator_activity',
    workspace: 'operations',
    icon: ShieldCheck,
  },
  {
    id: 'models',
    label: 'shell.model_orchestration',
    description: 'shell.primary_model_summarization_and_fallback_chain',
    workspace: 'configuration',
    icon: Brain,
  },
  {
    id: 'settings',
    label: 'shell.runtime_settings',
    description: 'shell.connection_memory_and_loop_parameters',
    workspace: 'configuration',
    icon: Settings2,
  },
  {
    id: 'identity',
    label: 'shell.identity_profile',
    description: 'shell.names_temperament_and_prompts_of_the_main_line',
    workspace: 'relationships',
    icon: Fingerprint,
  },
  {
    id: 'sprites',
    label: 'common.sprite',
    description: 'shell.persistent_sprites_direct_chat_and_independent',
    workspace: 'relationships',
    icon: Bot,
  },
  {
    id: 'people',
    label: 'shell.people',
    description: 'shell.people_and_cross_channel_identities',
    workspace: 'relationships',
    icon: Users,
  },
  {
    id: 'content',
    label: 'common.capability_content',
    description: 'shell.skills_palaces_and_subconscious_modes',
    workspace: 'advanced',
    icon: FileCog,
  },
  {
    id: 'plugins',
    label: 'shell.plugins',
    description: 'shell.manage_outer_plugin_status_dependency_chains',
    workspace: 'advanced',
    icon: Blocks,
  },
]
export const WORKSPACES: Array<{
  id: Workspace
  label: string
  mobileLabel: string
  description: string
  icon: typeof Activity
  sections: Section[]
}> = [
  {
    id: 'overview',
    label: 'shell.observability',
    mobileLabel: 'shell.overview',
    description: 'shell.status_usage_and_key_metrics',
    icon: HeartPulse,
    sections: ['overview', 'usage'],
  },
  {
    id: 'operations',
    label: 'shell.ops',
    mobileLabel: 'shell.ops',
    description: 'shell.tasks_memory_and_runtime_diagnostics',
    icon: Activity,
    sections: ['runtime', 'memory', 'audit'],
  },
  {
    id: 'configuration',
    label: 'shell.config',
    mobileLabel: 'shell.config',
    description: 'shell.model_connections_and_runtime_parameters',
    icon: SlidersHorizontal,
    sections: ['models', 'settings'],
  },
  {
    id: 'relationships',
    label: 'shell.relationships',
    mobileLabel: 'common.people',
    description: 'shell.identity_sprites_and_room_channels',
    icon: Users,
    sections: ['identity', 'sprites', 'people'],
  },
  {
    id: 'advanced',
    label: 'shell.extensions',
    mobileLabel: 'shell.advanced',
    description: 'shell.capabilities_and_remote_access',
    icon: Sparkles,
    sections: ['content', 'plugins'],
  },
]
export const DEFAULT_SECTION_BY_WORKSPACE: Record<Workspace, Section> = {
  overview: 'overview',
  operations: 'runtime',
  configuration: 'models',
  relationships: 'identity',
  advanced: 'content',
}

/**
 * The settings column of the Hub: four labeled groups whose items map to the
 * `section`/`group`/`runtime_tab` route parameters. The channel providers share
 * one "消息信道" entry and are reached through that page's tabs.
 */
export type SettingsNavItem = {
  id: string
  section: Section
  group?: string
  runtimeTab?: string
  icon: typeof Activity
  labelKey: string
  groupLabelKey: string
  /** Provider groups reached through the 消息信道 page tabs. */
  channelGroup?: string[]
  /** The group participates in the topbar breadcrumb. */
  breadcrumbGroup?: boolean
  /** Optional owning server plugin ID; hidden when that plugin is inactive. */
  pluginId?: string
  /** Optional list of owning plugin IDs; stays visible while ANY one is active. */
  pluginIds?: readonly string[]
}

export const SETTINGS_GROUPS: Array<{ labelKey: string; items: SettingsNavItem[] }> = [
  {
    labelKey: 'web.hub.model_routing',
    items: [
      {
        id: 'models',
        section: 'models',
        icon: Brain,
        labelKey: 'web.hub.model_orchestration',
        groupLabelKey: 'web.hub.model_routing',
      },
      {
        id: 'pricing',
        section: 'settings',
        group: 'llm',
        icon: SlidersHorizontal,
        labelKey: 'web.hub.providers_pricing',
        groupLabelKey: 'web.hub.model_routing',
      },
    ],
  },
  {
    labelKey: 'web.hub.core_runtime',
    items: [
      {
        id: 'i18n',
        section: 'settings',
        group: 'i18n',
        icon: Languages,
        labelKey: 'web.hub.runtime_language',
        groupLabelKey: 'web.hub.core_runtime',
      },
      {
        id: 'memory-settings',
        section: 'settings',
        group: 'memory',
        icon: Database,
        labelKey: 'web.hub.memory_system',
        groupLabelKey: 'web.hub.core_runtime',
      },
      {
        id: 'agent',
        section: 'settings',
        group: 'agent',
        icon: Activity,
        labelKey: 'web.hub.agent_loop',
        groupLabelKey: 'web.hub.core_runtime',
      },
    ],
  },
  {
    labelKey: 'web.hub.connections',
    items: [
      {
        id: 'channels',
        section: 'settings',
        group: 'channel_access',
        channelGroup: ['channel_access', 'api'],
        icon: MessagesSquare,
        labelKey: 'web.hub.channels',
        groupLabelKey: 'web.hub.connections',
        breadcrumbGroup: true,
      },
    ],
  },
  {
    labelKey: 'web.hub.plugin_extensions',
    items: [
      {
        id: 'plugins',
        section: 'plugins',
        icon: Blocks,
        labelKey: 'web.hub.plugins',
        groupLabelKey: 'web.hub.plugin_extensions',
        breadcrumbGroup: true,
      },
    ],
  },
  {
    labelKey: 'web.hub.security_diagnostics',
    items: [
      {
        id: 'audit',
        section: 'audit',
        icon: ShieldCheck,
        labelKey: 'web.hub.diagnostics',
        groupLabelKey: 'web.hub.security_diagnostics',
        breadcrumbGroup: true,
      },
      {
        id: 'access-tokens',
        section: 'settings',
        group: 'admin',
        icon: KeyRound,
        labelKey: 'web.hub.access_tokens',
        groupLabelKey: 'web.hub.security_diagnostics',
        breadcrumbGroup: true,
      },
      {
        id: 'maintenance',
        section: 'runtime',
        runtimeTab: 'maintenance',
        icon: Wrench,
        labelKey: 'web.hub.maintenance',
        groupLabelKey: 'web.hub.security_diagnostics',
        breadcrumbGroup: true,
      },
    ],
  },
]

export const SETTINGS_ITEMS = SETTINGS_GROUPS.flatMap((group) => group.items)

/** Settings-like sections render the settings column and the centered form flow. */
export function isSettingsSection(section: Section, params: URLSearchParams) {
  return (
    section === 'models' ||
    section === 'settings' ||
    section === 'audit' ||
    section === 'plugins' ||
    (section === 'runtime' && params.get('runtime_tab') === 'maintenance')
  )
}

export function activeSettingsItem(
  section: Section,
  params: URLSearchParams,
  extraChannelGroups: readonly string[] = [],
): SettingsNavItem | null {
  const group = params.get('group') || 'llm'
  return (
    SETTINGS_ITEMS.find((item) => {
      if (item.section !== section) return false
      if (item.runtimeTab) return params.get('runtime_tab') === item.runtimeTab
      if (item.channelGroup)
        return item.channelGroup.includes(group) || extraChannelGroups.includes(group)
      if (item.group) return item.group === group
      return true
    }) || null
  )
}

/** The topbar breadcrumb: 设置 / [group] / page, or the plain page title. */
export function pageCrumbs(
  section: Section,
  params: URLSearchParams,
  extraChannelGroups: readonly string[] = [],
): Array<{ labelKey: string; muted: boolean }> {
  const item = activeSettingsItem(section, params, extraChannelGroups)
  if (item) {
    const crumbs: Array<{ labelKey: string; muted: boolean }> = [
      { labelKey: 'web.hub.settings_root', muted: true },
    ]
    if (item.breadcrumbGroup) crumbs.push({ labelKey: item.groupLabelKey, muted: true })
    crumbs.push({ labelKey: item.labelKey, muted: false })
    return crumbs
  }
  if (section === 'identity' || section === 'content' || section === 'people') {
    return [
      { labelKey: 'web.hub.identity_group', muted: true },
      { labelKey: SECTION_LABEL_KEY[section] || 'web.hub.title', muted: false },
    ]
  }
  return [{ labelKey: SECTION_LABEL_KEY[section] || 'web.hub.title', muted: false }]
}

export function sectionPluginId(section: Section): string | undefined {
  return NAV.find((item) => item.id === section)?.pluginId
}

export function sectionPluginIds(section: Section): readonly string[] | undefined {
  const item = NAV.find((entry) => entry.id === section)
  if (item?.pluginIds && item.pluginIds.length > 0) return item.pluginIds
  return item?.pluginId ? [item.pluginId] : undefined
}

export const SECTION_LABEL_KEY: Partial<Record<Section, string>> = {
  overview: 'web.hub.overview',
  usage: 'web.hub.analytics',
  runtime: 'web.hub.runtime',
  memory: 'web.hub.memory',
  sprites: 'web.hub.sprites',
  identity: 'web.hub.identity',
  people: 'web.hub.contacts',
  content: 'web.hub.capabilities',
  models: 'web.hub.model_orchestration',
  settings: 'web.hub.settings',
  plugins: 'web.hub.plugins',
  audit: 'web.hub.diagnostics',
}

/** Where the page body sits inside the work area. */
export type ContentLayout = 'page' | 'settings' | 'split'

export function contentLayout(section: Section, params: URLSearchParams): ContentLayout {
  if (isSettingsSection(section, params)) return 'settings'
  if (section === 'sprites' || section === 'people' || section === 'content') return 'split'
  return 'page'
}

export function sectionPath(next: Section): string {
  return `/admin/${next}`
}

/**
 * Resolves a legacy `/admin?section=<coreSection>[&...]` bookmark to its
 * canonical `/admin/<section>[?...]` path, returning `null` if no redirect applies.
 */
export function resolveLegacySectionRedirect(location = window.location.href): string | null {
  const url = new URL(location, 'http://hub.local')
  if (url.pathname !== '/admin' && url.pathname !== '/admin/') return null
  const requested = url.searchParams.get('section')
  if (!requested || !NAV.some((item) => item.id === requested)) return null
  url.pathname = sectionPath(requested as Section)
  url.searchParams.delete('section')
  return `${url.pathname}${url.search}${url.hash}`
}

export function isUnknownAdminLocation(location = window.location.href): boolean {
  const url = new URL(location, 'http://hub.local')
  if (parseAdminPluginPath(url.pathname)) return false
  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    const requested = url.searchParams.get('section')
    if (!requested) return false
    if (requested === 'relay' || requested === 'attention') return false
    if (NAV.some((item) => item.id === requested)) return false
    return true
  }
  const sectionMatch = /^\/admin\/([^/]+)\/?$/.exec(url.pathname)
  if (sectionMatch) {
    if (NAV.some((item) => item.id === sectionMatch[1])) return false
    return true
  }
  return url.pathname.startsWith('/admin/')
}

export function sectionFromLocation(location = window.location.href): Section {
  const url = new URL(location, 'http://hub.local')
  const pathMatch = /^\/admin\/([^/]+)\/?$/.exec(url.pathname)
  if (pathMatch) {
    const candidate = pathMatch[1]
    if (NAV.some((item) => item.id === candidate)) return candidate as Section
  }
  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    const requested = url.searchParams.get('section')
    if (NAV.some((item) => item.id === requested)) return requested as Section
  }
  return 'overview'
}

export function workspaceForSection(section: Section) {
  const navItem = NAV.find((item) => item.id === section) || NAV[0]
  return WORKSPACES.find((workspace) => workspace.id === navItem.workspace) || WORKSPACES[0]
}

export function sectionHref(next: Section, location = window.location.href) {
  const path = sectionPath(next)
  const url = new URL(location, 'http://hub.local')
  const rawSubject = url.searchParams.get('subject') || ''
  if (rawSubject && rawSubject !== 'all' && rawSubject !== 'main') {
    return `${path}?subject=${encodeURIComponent(rawSubject)}`
  }
  return path
}

export function settingsItemHref(item: SettingsNavItem) {
  const params = new URLSearchParams()
  if (item.runtimeTab) params.set('runtime_tab', item.runtimeTab)
  else if (item.group) params.set('group', item.group)
  const query = params.toString()
  const path = sectionPath(item.section)
  return query ? `${path}?${query}` : path
}

export function modelPricingHref() {
  return `${sectionPath('settings')}?group=llm#model-pricing`
}
