import { ac } from '../../adminStyles'
import { ArrowDownToLine, ArrowUpFromLine, ChevronDown, Plus } from 'lucide-react'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { Button, DisclosureRow, Input } from '@coworker/ui/primitives'
import { TagInput } from '@coworker/ui/patterns'
import { useEffect, useMemo, useState } from 'react'

import { useAdminI18n } from '../../../i18n/admin'
import { useChannelDisplayName } from '../../../runtime/channelMeta'
import { useChannelStatuses } from '../../../runtime/channelStatus'
import { LineNumberTextarea } from '../../LineNumberTextarea'
import type { Json, SettingsPanelProps } from '../types'

type RuleField = 'inbound_allow' | 'inbound_deny' | 'outbound_allow' | 'outbound_deny'

type RuleFieldMeta = {
  /** Source label; also the field's accessible name. */
  label: string
  hint: string
  tag: string
  tone: 'success' | 'accent' | 'danger' | 'neutral'
}

const RULE_FIELDS: RuleField[] = [
  'inbound_allow',
  'inbound_deny',
  'outbound_allow',
  'outbound_deny',
]

const RULE_FIELD_META: Record<RuleField, RuleFieldMeta> = {
  inbound_allow: {
    label: 'settings.inbound_allow_list',
    hint: 'settings.when_non_empty_only_matching_entries_are',
    tag: 'settings.inbound_allowed',
    tone: 'success',
  },
  inbound_deny: {
    label: 'settings.inbound_deny_list',
    hint: 'settings.matching_entries_are_always_denied_even_if_they',
    tag: 'settings.inbound_blocked',
    tone: 'danger',
  },
  outbound_allow: {
    label: 'settings.outbound_allow_list',
    hint: 'settings.when_non_empty_messages_may_be_sent_only_to',
    tag: 'settings.outbound_allowed',
    tone: 'accent',
  },
  outbound_deny: {
    label: 'settings.outbound_deny_list',
    hint: 'settings.matching_entries_are_hidden_from_the_model',
    tag: 'settings.outbound_blocked',
    tone: 'neutral',
  },
}

/** Fallback list for the moment before the first live snapshot lands. */
const FALLBACK_CHANNELS = ['stream', 'desktop']
const EMPTY_RULES: Record<RuleField, string[]> = {
  inbound_allow: [],
  inbound_deny: [],
  outbound_allow: [],
  outbound_deny: [],
}

function rulesFor(value: Json, channel: string): Record<RuleField, string[]> {
  const raw = value[channel] || {}
  return {
    inbound_allow: Array.isArray(raw.inbound_allow) ? raw.inbound_allow : [],
    inbound_deny: Array.isArray(raw.inbound_deny) ? raw.inbound_deny : [],
    outbound_allow: Array.isArray(raw.outbound_allow) ? raw.outbound_allow : [],
    outbound_deny: Array.isArray(raw.outbound_deny) ? raw.outbound_deny : [],
  }
}

function ruleTotal(rules: Record<RuleField, string[]>) {
  return RULE_FIELDS.reduce((count, field) => count + rules[field].length, 0)
}

function parsePatterns(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/\r?\n/)
        .map((pattern) => pattern.trim())
        .filter(Boolean),
    ),
  ]
}

function appendPatterns(current: string[], raw: string): string[] {
  const seen = new Set(current)
  const additions = parsePatterns(raw).filter((pattern) => {
    if (seen.has(pattern)) return false
    seen.add(pattern)
    return true
  })
  return additions.length ? [...current, ...additions] : current
}

/**
 * One deny/allow list as a rule card: the matching-pattern chips, the single
 * pattern adder, and the collapsed multi-line importer that appends every line.
 */
function RuleCard({
  field,
  value,
  onChange,
}: {
  field: RuleField
  value: string[]
  onChange: (next: string[]) => void
}) {
  const { t } = useAdminI18n()
  const meta = RULE_FIELD_META[field]
  const { guards: guardComposition } = useCompositionGuard()
  const [bulkCandidate, setBulkCandidate] = useState('')
  const addBulk = () => {
    const next = appendPatterns(value, bulkCandidate)
    if (next !== value) onChange(next)
    setBulkCandidate('')
  }
  return (
    <article className={ac('channel-rule-card')} data-field={field}>
      <header>
        <div className={ac('channel-rule-title')}>
          <b>{t(meta.label)}</b>
          <code>{field}</code>
        </div>
        <span className={ac('channel-rule-tag')} data-tone={meta.tone}>
          <i />
          {t(meta.tag)}
        </span>
      </header>
      <TagInput
        className={ac('channel-rule-add')}
        values={value}
        onChange={onChange}
        addLabel={t(meta.label)}
        removeLabel={(pattern) => t('common.remove_match_rule_item', { item: pattern })}
        emptyLabel={t('settings.no_rules_configured')}
        placeholder={t('settings.enter_a_match_pattern_e_g_wecom_t42n')}
      />
      <small className={ac('channel-rule-hint')}>{t(meta.hint)}</small>
      <DisclosureRow
        className={ac('channel-rule-bulk')}
        summary={
          <>
            <ChevronDown size={13} />
            <span>{t('settings.add_in_bulk')}</span>
          </>
        }
      >
        <div>
          <LineNumberTextarea
            aria-label={t('settings.add_rules_in_bulk')}
            value={bulkCandidate}
            onChange={(event) => setBulkCandidate(event.target.value)}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === 'Enter' &&
                !guardComposition(event.nativeEvent)
              ) {
                event.preventDefault()
                addBulk()
              }
            }}
            placeholder={t('settings.one_rule_per_line_duplicates_are_ignored')}
            rows={3}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!parsePatterns(bulkCandidate).length}
            onClick={addBulk}
          >
            <Plus size={14} />
            {t('settings.add_in_bulk')}
          </Button>
        </div>
      </DisclosureRow>
    </article>
  )
}

/** One directory row's localized name plus an "unregistered" hint. */
function ChannelRowName({ channel }: { readonly channel: string }) {
  const { t } = useAdminI18n()
  const displayName = useChannelDisplayName(channel)
  const statuses = useChannelStatuses()
  // `desktop` is a policy namespace owned by the `stream` fallback channel.
  const live = statuses.some(
    (status) => status.id === channel || (channel === 'desktop' && status.id === 'stream'),
  )
  return (
    <>
      <b>{displayName ?? channel}</b>
      {!live && <small>{t('plugins.disabled_2')}</small>}
    </>
  )
}

export function ChannelAccessSettingsPanel({ value, change }: SettingsPanelProps) {
  const { t } = useAdminI18n()
  const { guards: guardComposition } = useCompositionGuard()
  const statuses = useChannelStatuses()
  const channelNames = useMemo(
    () =>
      [...statuses.map((status) => status.id), ...Object.keys(value), ...FALLBACK_CHANNELS].filter(
        (channel, index, all) => all.indexOf(channel) === index,
      ),
    [statuses, value],
  )
  const [selected, setSelected] = useState(channelNames[0] || 'stream')
  const [newChannel, setNewChannel] = useState('')

  useEffect(() => {
    if (!channelNames.includes(selected)) setSelected(channelNames[0] || 'stream')
  }, [channelNames, selected])

  const rules = rulesFor(value, selected)
  const ruleCount = ruleTotal(rules)
  const update = (field: RuleField, patterns: string[]) => {
    change(selected, { ...rules, [field]: patterns })
  }
  const addChannel = () => {
    const name = newChannel.trim()
    if (!name || channelNames.includes(name)) return
    change(name, structuredClone(EMPTY_RULES))
    setSelected(name)
    setNewChannel('')
  }

  return (
    <div className={ac('channel-console')}>
      <aside className={ac('channel-directory')}>
        <p className={ac('channel-directory-title')}>{t('settings.select_channel')}</p>
        <div className={ac('channel-directory-list')}>
          {channelNames.map((channel) => {
            const count = ruleTotal(rulesFor(value, channel))
            return (
              <button
                type="button"
                className={ac(channel === selected ? 'active' : '')}
                onClick={() => setSelected(channel)}
                key={channel}
              >
                <ChannelRowName channel={channel} />
                <small>
                  {count ? t('settings.count_rules', { count }) : t('settings.unrestricted')}
                </small>
              </button>
            )
          })}
        </div>
        <div className={ac('channel-directory-add')}>
          <Input
            aria-label={t('settings.extension_channel_name')}
            value={newChannel}
            onChange={(event) => setNewChannel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !guardComposition(event.nativeEvent)) {
                event.preventDefault()
                addChannel()
              }
            }}
            placeholder={t('settings.extension_channel_name')}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!newChannel.trim() || channelNames.includes(newChannel.trim())}
            onClick={addChannel}
          >
            <Plus size={13} />
            {t('settings.add_channel')}
          </Button>
        </div>
        <p className={ac('channel-directory-note')}>
          <span>
            <ArrowDownToLine size={12} />
            <b>{t('common.inbound')}</b>
            {t('settings.control_which_participant_messages_may_enter')}
          </span>
          <span>
            <ArrowUpFromLine size={12} />
            <b>{t('common.outbound')}</b>
            {t('settings.control_which_participants_the_agent_can')}
          </span>
        </p>
        {ruleCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={ac('channel-directory-clear')}
            onClick={() => change(selected, structuredClone(EMPTY_RULES))}
          >
            {t('settings.clear_rules_for_this_channel')}
          </Button>
        )}
      </aside>
      <div className={ac('channel-rule-grid')}>
        {RULE_FIELDS.map((field) => (
          <RuleCard
            key={field}
            field={field}
            value={rules[field]}
            onChange={(next) => update(field, next)}
          />
        ))}
      </div>
    </div>
  )
}
