import { CONFIG_LABELS } from './configLabels'
import { SETTINGS_CARDS } from './settingsSections'

export type SettingsFieldIndexEntry = {
  id: string
  group: string
  field: string
  path: string
  /** Chinese source label resolved through `t()` at display/search time. */
  label: string
  /** Chinese card title resolved through `t()` at display/search time. */
  cardTitle: string
  /** Hub translation key resolved through `tr()` at display/search time. */
  groupLabelKey: string
  /** Direct relative URL with `#setting-<field>` anchor for scroll-and-highlight. */
  href: string
}

const GROUP_LABEL_KEY: Record<string, string> = {
  llm: 'web.hub.providers_pricing',
  i18n: 'web.hub.runtime_language',
  memory: 'web.hub.memory_system',
  agent: 'web.hub.agent_loop',
  web_search: 'web.hub.web_search',
  api: 'web.hub.api',
}

const EXTRA_INDEX_GROUPS: Array<{ group: string; cardTitle: string; fields: string[] }> = [
  {
    group: 'llm',
    cardTitle: '启动默认值',
    fields: [
      'default_provider',
      'default_model',
      'max_tokens',
      'thinking_effort',
      'summary_thinking_effort',
      'fallback_recovery_seconds',
      'vision_thinking_effort',
    ],
  },
  {
    group: 'web_search',
    cardTitle: '搜索策略',
    fields: ['strategy', 'provider', 'timeout_seconds'],
  },
]

function settingsFieldHref(group: string, field: string) {
  const params = new URLSearchParams()
  params.set('section', 'settings')
  params.set('group', group)
  return `/admin?${params.toString()}#setting-${field}`
}

function buildSettingsFieldIndex(): SettingsFieldIndexEntry[] {
  const entries: SettingsFieldIndexEntry[] = []
  const seen = new Set<string>()
  const push = (group: string, cardTitle: string, field: string) => {
    const path = `${group}.${field}`
    if (seen.has(path)) return
    const label = CONFIG_LABELS[path]
    if (!label) return
    seen.add(path)
    entries.push({
      id: `setting-field-${group}-${field}`,
      group,
      field,
      path,
      label,
      cardTitle,
      groupLabelKey: GROUP_LABEL_KEY[group] || 'web.hub.settings',
      href: settingsFieldHref(group, field),
    })
  }
  for (const extra of EXTRA_INDEX_GROUPS) {
    for (const field of extra.fields) push(extra.group, extra.cardTitle, field)
  }
  for (const [group, cards] of Object.entries(SETTINGS_CARDS)) {
    for (const card of cards) {
      for (const field of card.fields) push(group, card.title, field)
    }
  }
  return entries
}

export const SETTINGS_FIELD_INDEX: readonly SettingsFieldIndexEntry[] = buildSettingsFieldIndex()

/** Match settings fields by localized label, source label, card title,
    or raw configuration key (e.g. `compress_ratio`, `port`, `thinking_effort`). */
export function searchSettingsFields(
  query: string,
  translate: (text: string) => string,
  limit = 8,
): SettingsFieldIndexEntry[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return []
  const matches: SettingsFieldIndexEntry[] = []
  for (const entry of SETTINGS_FIELD_INDEX) {
    const haystack = [
      entry.label,
      translate(entry.label),
      entry.cardTitle,
      translate(entry.cardTitle),
      entry.path,
      entry.field,
    ]
    if (haystack.some((part) => part.toLocaleLowerCase().includes(needle))) {
      matches.push(entry)
      if (matches.length >= limit) break
    }
  }
  return matches
}
