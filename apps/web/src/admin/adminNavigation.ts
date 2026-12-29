import {
  Activity,
  BarChart3,
  Blocks,
  Bot,
  Brain,
  CloudUpload,
  Database,
  FileCog,
  Fingerprint,
  HeartPulse,
  KeyRound,
  Languages,
  MessagesSquare,
  Network,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  Wrench,
} from 'lucide-react'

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
  | 'attention'
  | 'content'
  | 'relay'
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
    label: '生命总览',
    description: '状态、模型用量和关键运行指标',
    workspace: 'overview',
    icon: HeartPulse,
  },
  {
    id: 'usage',
    label: '运行分析',
    description: 'Token、工具、技能与自主执行结果',
    workspace: 'overview',
    icon: BarChart3,
  },
  {
    id: 'runtime',
    label: '运行中心',
    description: '任务、触发器、运行账本与维护',
    workspace: 'operations',
    icon: Activity,
  },
  {
    id: 'memory',
    label: '记忆中心',
    description: '短期上下文、长期召回与并行思考记录',
    workspace: 'operations',
    icon: Database,
  },
  {
    id: 'audit',
    label: '诊断与审计',
    description: '事件循环健康与管理员操作记录',
    workspace: 'operations',
    icon: ShieldCheck,
  },
  {
    id: 'models',
    label: '模型编排',
    description: '主线模型、摘要与失败降级链',
    workspace: 'configuration',
    icon: Brain,
  },
  {
    id: 'settings',
    label: '运行设置',
    description: '连接、记忆与循环参数',
    workspace: 'configuration',
    icon: Settings2,
  },
  {
    id: 'identity',
    label: '身份档案',
    description: '主线与精灵的姓名、人格和提示词',
    workspace: 'relationships',
    icon: Fingerprint,
  },
  {
    id: 'sprites',
    label: '精灵',
    description: '持久化精灵、直聊与独立记忆',
    workspace: 'relationships',
    icon: Bot,
  },
  {
    id: 'people',
    label: '通信录',
    description: '人物与跨信道身份',
    workspace: 'relationships',
    icon: Users,
  },
  {
    id: 'attention',
    label: 'IM 网络与好友',
    description: '节点、托管房间、中继队列与注意力策略',
    workspace: 'relationships',
    icon: Network,
    pluginId: 'builtin:im',
  },
  {
    id: 'content',
    label: '能力内容',
    description: 'Skill、Palace 与潜意识模式',
    workspace: 'advanced',
    icon: FileCog,
  },
  {
    id: 'relay',
    label: '远程访问',
    description: '安全连接自托管 Relay 或 Cloudflare Tunnel',
    workspace: 'advanced',
    icon: CloudUpload,
    pluginIds: ['builtin:net-relay', 'builtin:net-tunnel'],
  },
  {
    id: 'plugins',
    label: '插件管理',
    description: '管理外围插件状态、依赖链与运行时启停',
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
    label: '观测',
    mobileLabel: '总览',
    description: '状态、用量和关键指标',
    icon: HeartPulse,
    sections: ['overview', 'usage'],
  },
  {
    id: 'operations',
    label: '运维',
    mobileLabel: '运维',
    description: '任务、记忆与运行诊断',
    icon: Activity,
    sections: ['runtime', 'memory', 'audit'],
  },
  {
    id: 'configuration',
    label: '配置',
    mobileLabel: '配置',
    description: '模型连接与运行参数',
    icon: SlidersHorizontal,
    sections: ['models', 'settings'],
  },
  {
    id: 'relationships',
    label: '关系',
    mobileLabel: '人物',
    description: '身份、精灵与群聊信道',
    icon: Users,
    sections: ['identity', 'sprites', 'people', 'attention'],
  },
  {
    id: 'advanced',
    label: '扩展',
    mobileLabel: '高级',
    description: '能力与远程接入',
    icon: Sparkles,
    sections: ['content', 'relay', 'plugins'],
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
      {
        id: 'web-search',
        section: 'settings',
        group: 'web_search',
        icon: Search,
        labelKey: 'web.hub.web_search',
        groupLabelKey: 'web.hub.core_runtime',
        pluginId: 'builtin:tool-web-search',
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
        channelGroup: ['channel_access', 'wecom', 'weixin', 'telegram', 'api'],
        icon: MessagesSquare,
        labelKey: 'web.hub.channels',
        groupLabelKey: 'web.hub.connections',
        breadcrumbGroup: true,
      },
      {
        id: 'relay',
        section: 'relay',
        icon: CloudUpload,
        labelKey: 'web.hub.remote_access',
        groupLabelKey: 'web.hub.connections',
        breadcrumbGroup: true,
        pluginIds: ['builtin:net-relay', 'builtin:net-tunnel'],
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
    section === 'relay' ||
    section === 'plugins' ||
    (section === 'runtime' && params.get('runtime_tab') === 'maintenance')
  )
}

export function activeSettingsItem(
  section: Section,
  params: URLSearchParams,
): SettingsNavItem | null {
  const group = params.get('group') || 'llm'
  return (
    SETTINGS_ITEMS.find((item) => {
      if (item.section !== section) return false
      if (item.runtimeTab) return params.get('runtime_tab') === item.runtimeTab
      if (item.channelGroup) return item.channelGroup.includes(group)
      if (item.group) return item.group === group
      return true
    }) || null
  )
}

/** The topbar breadcrumb: 设置 / [group] / page, or the plain page title. */
export function pageCrumbs(
  section: Section,
  params: URLSearchParams,
): Array<{ labelKey: string; muted: boolean }> {
  const item = activeSettingsItem(section, params)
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
  attention: 'web.hub.network',
  identity: 'web.hub.identity',
  people: 'web.hub.contacts',
  content: 'web.hub.capabilities',
  models: 'web.hub.model_orchestration',
  settings: 'web.hub.settings',
  relay: 'web.hub.remote_access',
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

export function sectionFromLocation(location = window.location.href): Section {
  const requested = new URL(location).searchParams.get('section')
  return NAV.some((item) => item.id === requested) ? (requested as Section) : 'overview'
}

export function workspaceForSection(section: Section) {
  const navItem = NAV.find((item) => item.id === section) || NAV[0]
  return WORKSPACES.find((workspace) => workspace.id === navItem.workspace) || WORKSPACES[0]
}

export function sectionHref(next: Section, location = window.location.href) {
  const url = new URL(location)
  const current = sectionFromLocation(location)
  // Core sections always live under `/admin`; leaving a plugin route (`/admin/p/<slug>`)
  // must reset the pathname back to `/admin`.
  if (url.pathname.startsWith('/admin/p/')) {
    url.pathname = '/admin'
  }
  if (next === 'overview') url.searchParams.delete('section')
  else url.searchParams.set('section', next)
  if (next !== 'settings' || current !== 'settings') {
    url.searchParams.delete('group')
    url.searchParams.delete('source')
  }
  if (next !== 'runtime' || current !== 'runtime') {
    url.searchParams.delete('runtime_tab')
    url.searchParams.delete('log_start')
    url.searchParams.delete('log_end')
    url.searchParams.delete('log_type')
    url.searchParams.delete('log_seq')
    url.searchParams.delete('log_q')
    url.searchParams.delete('log_seq_start')
    url.searchParams.delete('log_seq_end')
    url.searchParams.delete('log_cursor')
  }
  if (next === 'runtime' && url.searchParams.get('runtime_tab') === 'maintenance') {
    url.searchParams.delete('runtime_tab')
  }
  if (next !== 'memory' || current !== 'memory') {
    url.searchParams.delete('memory_tab')
    url.searchParams.delete('thought_scope')
    url.searchParams.delete('bubble_id')
  }
  if (next !== 'usage') {
    const rawSubject = url.searchParams.get('subject') || ''
    if (rawSubject === 'all' || rawSubject === 'main') {
      url.searchParams.delete('subject')
    }
  }
  if (next !== 'attention') {
    url.searchParams.delete('attention_tab')
    url.searchParams.delete('attention_owner')
    url.searchParams.delete('attention_room')
    url.searchParams.delete('im_ops_view')
  }
  url.hash = ''
  return `${url.pathname}${url.search}${url.hash}`
}

export function settingsItemHref(item: SettingsNavItem, location = window.location.href) {
  const url = new URL(sectionHref(item.section, location), 'http://hub.local')
  if (item.runtimeTab) url.searchParams.set('runtime_tab', item.runtimeTab)
  else if (item.group) url.searchParams.set('group', item.group)
  return `${url.pathname}${url.search}${url.hash}`
}

export function modelPricingHref(location = window.location.href) {
  const url = new URL(location)
  url.searchParams.set('section', 'settings')
  url.searchParams.set('group', 'llm')
  url.searchParams.delete('source')
  url.hash = 'model-pricing'
  return `${url.pathname}${url.search}${url.hash}`
}
