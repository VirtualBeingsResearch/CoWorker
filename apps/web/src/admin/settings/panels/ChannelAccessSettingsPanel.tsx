import { ArrowDownToLine, ArrowUpFromLine, ChevronDown, Plus } from 'lucide-react'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { Button, DisclosureRow, Input } from '@coworker/ui/primitives'
import { TagInput } from '@coworker/ui/patterns'
import { useEffect, useMemo, useState } from 'react'

import { t } from '../../../i18n/admin'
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
    label: '入站允许列表',
    hint: '非空时，仅接受匹配项；空列表表示不启用允许限制。',
    tag: '入站放行',
    tone: 'success',
  },
  inbound_deny: {
    label: '入站拒绝列表',
    hint: '匹配项始终拒绝，即使同时命中允许列表。',
    tag: '入站拦截',
    tone: 'danger',
  },
  outbound_allow: {
    label: '出站允许列表',
    hint: '非空时，仅可向匹配项发送；空列表表示不启用允许限制。',
    tag: '出站放行',
    tone: 'accent',
  },
  outbound_deny: {
    label: '出站拒绝列表',
    hint: '匹配项不会出现在模型连接列表中，也不能直接发送。',
    tag: '出站拦截',
    tone: 'neutral',
  },
}

const BUILTIN_CHANNELS = ['stream', 'desktop', 'wecom', 'weixin', 'telegram']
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
  const meta = RULE_FIELD_META[field]
  const { guards: guardComposition } = useCompositionGuard()
  const [bulkCandidate, setBulkCandidate] = useState('')
  const addBulk = () => {
    const next = appendPatterns(value, bulkCandidate)
    if (next !== value) onChange(next)
    setBulkCandidate('')
  }
  return (
    <article className="channel-rule-card" data-field={field}>
      <header>
        <div className="channel-rule-title">
          <b>{t(meta.label)}</b>
          <code>{field}</code>
        </div>
        <span className="channel-rule-tag" data-tone={meta.tone}>
          <i />
          {t(meta.tag)}
        </span>
      </header>
      <TagInput
        className="channel-rule-add"
        values={value}
        onChange={onChange}
        addLabel={t(meta.label)}
        removeLabel={(pattern) => t('删除匹配规则 {{item}}', { item: pattern })}
        emptyLabel={t('未配置规则')}
        placeholder={t('输入匹配模式，例如 wecom:t42n:*')}
      />
      <small className="channel-rule-hint">{t(meta.hint)}</small>
      <DisclosureRow
        className="channel-rule-bulk"
        summary={
          <>
            <ChevronDown size={13} />
            <span>{t('批量添加')}</span>
          </>
        }
      >
        <div>
          <LineNumberTextarea
            aria-label={t('批量添加规则')}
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
            placeholder={t('每行一条规则，重复项会自动忽略。')}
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
            {t('批量添加')}
          </Button>
        </div>
      </DisclosureRow>
    </article>
  )
}

export function ChannelAccessSettingsPanel({ value, change }: SettingsPanelProps) {
  const { guards: guardComposition } = useCompositionGuard()
  const channelNames = useMemo(
    () => [...new Set([...BUILTIN_CHANNELS, ...Object.keys(value)])],
    [value],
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
    <div className="channel-console">
      <aside className="channel-directory">
        <p className="channel-directory-title">{t('选择信道')}</p>
        <div className="channel-directory-list">
          {channelNames.map((channel) => {
            const count = ruleTotal(rulesFor(value, channel))
            return (
              <button
                type="button"
                className={channel === selected ? 'active' : ''}
                onClick={() => setSelected(channel)}
                key={channel}
              >
                <b>{channel}</b>
                <small>{count ? t('{{count}} 条规则', { count }) : t('未限制')}</small>
              </button>
            )
          })}
        </div>
        <div className="channel-directory-add">
          <Input
            aria-label={t('扩展信道名称')}
            value={newChannel}
            onChange={(event) => setNewChannel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !guardComposition(event.nativeEvent)) {
                event.preventDefault()
                addChannel()
              }
            }}
            placeholder={t('扩展信道名称')}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!newChannel.trim() || channelNames.includes(newChannel.trim())}
            onClick={addChannel}
          >
            <Plus size={13} />
            {t('添加信道')}
          </Button>
        </div>
        <p className="channel-directory-note">
          <span>
            <ArrowDownToLine size={12} />
            <b>{t('入站')}</b>
            {t('控制哪些 participant 消息可以进入 Coworker。')}
          </span>
          <span>
            <ArrowUpFromLine size={12} />
            <b>{t('出站')}</b>
            {t('控制 Agent 可以发现并发送到哪些 participant。')}
          </span>
        </p>
        {ruleCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="channel-directory-clear"
            onClick={() => change(selected, structuredClone(EMPTY_RULES))}
          >
            {t('清空本信道规则')}
          </Button>
        )}
      </aside>
      <div className="channel-rule-grid">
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
