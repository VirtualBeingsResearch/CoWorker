import * as React from 'react'
import {
  IconCheckOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerDetail, CoworkerView } from '../types.js'
import type { CoworkerStore } from '../store.js'
import { Badge, Button, EmptyState, Field, Select, TextInput, colors } from './ui.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function owners(snapshot: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!snapshot) return []
  return array(snapshot['owners']).filter(
    (owner): owner is Record<string, unknown> =>
      Boolean(owner) && typeof owner === 'object' && !Array.isArray(owner),
  )
}

export function AttentionPanel(props: {
  t: Translate
  coworker: CoworkerView | null
  detail: CoworkerDetail | null
  actions: CoworkerStore
}): React.ReactElement {
  const { t, coworker, detail, actions } = props
  const snapshot = detail?.attention ?? null
  const list = owners(snapshot)
  const [ownerId, setOwnerId] = React.useState('main')
  const [channelKey, setChannelKey] = React.useState('')
  const [mode, setMode] = React.useState('badge')
  const [reason, setReason] = React.useState('')
  const [focus, setFocus] = React.useState('')
  const [ruleKind, setRuleKind] = React.useState<'keyword' | 'sender' | 'channel'>('keyword')
  const [rulePattern, setRulePattern] = React.useState('')
  const [removeRule, setRemoveRule] = React.useState('')
  const [version, setVersion] = React.useState('1')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const canAdmin = coworker?.adminTokenConfigured === true || coworker?.mode === 'local'

  React.useEffect(() => {
    if (!list.some((owner) => text(owner['owner_id']) === ownerId)) {
      const first = text(list[0]?.['owner_id'])
      if (first) setOwnerId(first)
    }
  }, [ownerId, list])

  React.useEffect(() => {
    void actions.refreshAttention()
  }, [coworker?.id, actions])

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return React.createElement(
    'div',
    {
      className: 'cw-scroll',
      style: {
        padding: 0,
        overflow: 'visible',
        height: 'auto',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        color: colors.label,
        fontFamily: 'var(--dsw-font-family)',
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 8 } },
      React.createElement(
        'div',
        { style: { fontWeight: 500, fontSize: 16, lineHeight: '24px' } },
        t('attention.title'),
      ),
      coworker
        ? React.createElement(
            Badge,
            { tone: coworker.online ? 'success' : 'neutral' },
            coworker.displayName,
          )
        : null,
      canAdmin ? null : React.createElement(Badge, { tone: 'warning' }, t('attention.readOnly')),
    ),
    error
      ? React.createElement('div', { style: { color: colors.danger, fontSize: 12 } }, error)
      : null,
    list.length === 0
      ? React.createElement(EmptyState, null, t('attention.empty'))
      : list.map((owner) => {
          const id = text(owner['owner_id'], 'main')
          const locks = record(owner['l0_locks'])
          const defaults = record(owner['channel_defaults'])
          const feedback = record(owner['feedback_stats'])
          const decisions = array(owner['recent_decisions'])
          return React.createElement(
            'section',
            {
              key: id,
              className: 'cw-card',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              },
            },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              React.createElement('strong', { style: { fontSize: 14, fontWeight: 500 } }, id),
              React.createElement(Badge, null, `v${text(owner['version'])}`),
              ...(array(owner['history_versions']).length > 0
                ? [
                    React.createElement(
                      Badge,
                      { tone: 'neutral' },
                      `${t('attention.version')} ${array(owner['history_versions']).join(', ')}`,
                    ),
                  ]
                : []),
            ),
            React.createElement(
              'div',
              { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.5 } },
              React.createElement('div', null, `${t('attention.focus')}:`),
              React.createElement(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 } },
                array(owner['active_focus']).length === 0
                  ? React.createElement('span', null, t('common.none'))
                  : array(owner['active_focus']).map((item, index) =>
                      React.createElement(Badge, { key: index, tone: 'brand' }, String(item)),
                    ),
              ),
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 } },
              React.createElement(
                'div',
                { style: { color: colors.labelSecondary } },
                `${t('attention.channel')} / ${t('attention.mode')}`,
              ),
              Object.keys(defaults).length === 0
                ? React.createElement(
                    'span',
                    { style: { color: colors.labelSecondary } },
                    t('common.none'),
                  )
                : Object.entries(defaults).map(([channel, value]) =>
                    React.createElement(
                      'div',
                      { key: channel, style: { display: 'flex', gap: 6 } },
                      React.createElement('code', null, channel),
                      React.createElement(
                        'span',
                        { style: { color: colors.labelSecondary } },
                        String(value),
                      ),
                    ),
                  ),
              Object.keys(locks).length > 0
                ? Object.entries(locks).map(([channel, value]) => {
                    const lock = record(value)
                    return React.createElement(
                      'div',
                      {
                        key: `lock-${channel}`,
                        style: { display: 'flex', gap: 6, alignItems: 'center' },
                      },
                      React.createElement(Badge, { tone: 'warning' }, `L0 ${channel}`),
                      React.createElement('span', null, text(lock['mode'])),
                      text(lock['reason'])
                        ? React.createElement(
                            'span',
                            { style: { color: colors.labelSecondary, fontSize: 11 } },
                            text(lock['reason']),
                          )
                        : null,
                    )
                  })
                : null,
            ),
            React.createElement(
              'div',
              { style: { fontSize: 11, color: colors.labelSecondary } },
              `${t('attention.feedback')}: ${t('attention.owner')} ${text(feedback['helpful'])} · missed ${text(feedback['missed_urgent'])}`,
            ),
            decisions.length > 0
              ? React.createElement(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 } },
                  decisions.slice(0, 3).map((raw, index) => {
                    const decision = record(raw)
                    const inner = record(decision['decision'])
                    return React.createElement(
                      'div',
                      { key: index, style: { color: colors.labelSecondary } },
                      `${text(inner['route'])} · ${text(inner['salience'])} · ${text(inner['event_id'])}`,
                    )
                  }),
                )
              : null,
            canAdmin
              ? React.createElement(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                  React.createElement(
                    Button,
                    {
                      small: true,
                      icon: React.createElement(IconUsersOutlineRegular, { size: 14 }),
                      onClick: () => {
                        setOwnerId(id)
                      },
                    },
                    id,
                  ),
                )
              : null,
          )
        }),
    canAdmin
      ? React.createElement(
          'section',
          {
            className: 'cw-card',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            },
          },
          React.createElement(
            'strong',
            { style: { fontSize: 14, fontWeight: 500 } },
            t('attention.apply'),
          ),
          React.createElement(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
            React.createElement(
              Field,
              { label: t('attention.owner') },
              React.createElement(Select, {
                value: ownerId,
                ariaLabel: t('attention.owner'),
                onChange: (value) => setOwnerId(value),
                options: (list.length > 0
                  ? list.map((owner) => text(owner['owner_id']))
                  : ['main']
                ).map((id) => ({ value: id, label: id })),
              }),
            ),
            React.createElement(
              Field,
              { label: t('attention.mode') },
              React.createElement(Select, {
                value: mode,
                ariaLabel: t('attention.mode'),
                onChange: (value) => setMode(value),
                options: ['immediate', 'digest', 'badge', 'mention_or_badge'].map((value) => ({
                  value,
                  label: value,
                })),
              }),
            ),
            React.createElement(
              Field,
              { label: t('attention.channel') },
              React.createElement(TextInput, {
                value: channelKey,
                placeholder: 'room:frontend',
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setChannelKey(event.target.value),
              }),
            ),
            React.createElement(
              Field,
              { label: t('attention.reason') },
              React.createElement(TextInput, {
                value: reason,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setReason(event.target.value),
              }),
            ),
          ),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            React.createElement(
              Button,
              {
                small: true,
                primary: true,
                icon: React.createElement(IconCheckOutlineRegular, { size: 14 }),
                disabled: busy || !channelKey.trim(),
                onClick: () => {
                  void run(async () => {
                    await actions.setAttentionLock({
                      ownerId,
                      channelKey: channelKey.trim(),
                      mode,
                      ...(reason.trim() ? { reason: reason.trim() } : {}),
                    })
                  })
                },
              },
              t('attention.lock'),
            ),
            React.createElement(
              Button,
              {
                small: true,
                icon: React.createElement(IconCloseOutlineRegular, { size: 14 }),
                disabled: busy || !channelKey.trim(),
                onClick: () => {
                  void run(async () => {
                    await actions.setAttentionLock({
                      ownerId,
                      channelKey: channelKey.trim(),
                      mode: '',
                      ...(reason.trim() ? { reason: reason.trim() } : {}),
                    })
                  })
                },
              },
              t('attention.unlock'),
            ),
            React.createElement(
              Button,
              {
                small: true,
                icon: React.createElement(IconRefreshOutlineRegular, { size: 14 }),
                onClick: () => {
                  void run(async () => {
                    await actions.refreshAttention()
                  })
                },
              },
              t('common.refresh'),
            ),
          ),
          React.createElement(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
            React.createElement(
              Field,
              { label: t('attention.focus') },
              React.createElement(TextInput, {
                value: focus,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setFocus(event.target.value),
              }),
            ),
            React.createElement(
              Field,
              { label: t('attention.rollback') },
              React.createElement(
                'div',
                { style: { display: 'flex', gap: 6 } },
                React.createElement(TextInput, {
                  value: version,
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    setVersion(event.target.value),
                }),
                React.createElement(
                  Button,
                  {
                    small: true,
                    icon: React.createElement(IconClockOutlineRegular, { size: 14 }),
                    disabled: busy,
                    onClick: () => {
                      void run(async () => {
                        await actions.rollbackAttention(ownerId, Number(version))
                      })
                    },
                  },
                  t('attention.rollback'),
                ),
              ),
            ),
          ),
          React.createElement(
            Field,
            { label: `${t('attention.policy')} · rule` },
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '110px 1fr', gap: 6 } },
              React.createElement(Select, {
                value: ruleKind,
                ariaLabel: t('attention.policy'),
                size: 'sm',
                style: { width: 110 },
                onChange: (value) => setRuleKind(value as 'keyword' | 'sender' | 'channel'),
                options: ['keyword', 'sender', 'channel'].map((value) => ({
                  value,
                  label: value,
                })),
              }),
              React.createElement(TextInput, {
                value: rulePattern,
                placeholder: 'pattern',
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setRulePattern(event.target.value),
              }),
            ),
          ),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            React.createElement(
              Button,
              {
                small: true,
                icon: React.createElement(IconCheckOutlineRegular, { size: 14 }),
                disabled: busy || (!focus.trim() && !rulePattern.trim()),
                onClick: () => {
                  void run(async () => {
                    const patch: Record<string, unknown> = {}
                    if (focus.trim()) {
                      patch['active_focus'] = focus
                        .split(',')
                        .map((item) => item.trim())
                        .filter(Boolean)
                    }
                    if (rulePattern.trim()) {
                      patch['rule'] = { kind: ruleKind, pattern: rulePattern.trim() }
                    }
                    await actions.setAttentionPolicy(ownerId, patch)
                  })
                },
              },
              t('attention.apply'),
            ),
            React.createElement(
              Button,
              {
                small: true,
                icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
                disabled: busy || !removeRule.trim(),
                onClick: () => {
                  void run(async () => {
                    await actions.setAttentionPolicy(ownerId, {
                      remove_rule_id: removeRule.trim(),
                    })
                  })
                },
              },
              `${t('common.close')} rule`,
            ),
          ),
          React.createElement(
            Field,
            { label: 'Rule id' },
            React.createElement(TextInput, {
              value: removeRule,
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                setRemoveRule(event.target.value),
            }),
          ),
        )
      : React.createElement(
          'div',
          { style: { fontSize: 12, color: colors.labelSecondary } },
          t('attention.readOnly'),
        ),
  )
}
