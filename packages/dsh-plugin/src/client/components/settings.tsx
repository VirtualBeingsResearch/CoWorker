import * as React from 'react'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState, CoworkerView } from '../types.js'
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  Field,
  StatusDot,
  colors,
  inputStyle,
} from './ui.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

interface DraftCoworker {
  id: string
  displayName: string
  mode: 'direct' | 'relay' | 'local'
  baseUrl: string
  enabled: boolean
  permissionsMode: 'user' | 'deny' | 'delegate'
  approvalsReviewer: 'user' | 'coworker' | 'none'
  actorId: string
  autoStart: boolean
  developmentMode: boolean
  dataDir: string
  token: string
  adminToken: string
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function listText(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(', ') : ''
}

function parseList(value: string): string[] | null {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return items.length === 0 ? null : items
}

function draftFromConfig(
  config: Record<string, unknown> | null,
  coworkers: CoworkerView[],
): DraftCoworker[] {
  const rawCoworkers = Array.isArray(config?.['coworkers'])
    ? (config?.['coworkers'] as unknown[])
    : []
  if (rawCoworkers.length === 0) {
    return coworkers.map((coworker) => ({
      id: coworker.id,
      displayName: coworker.displayName,
      mode: coworker.mode,
      baseUrl: coworker.baseUrl,
      enabled: coworker.enabled,
      permissionsMode: coworker.permissionsMode,
      approvalsReviewer: coworker.approvalsReviewer,
      actorId: coworker.actorId,
      autoStart: true,
      developmentMode: false,
      dataDir: coworker.local?.dataDir ?? '',
      token: '',
      adminToken: '',
    }))
  }
  return rawCoworkers.map((raw, index) => {
    const item = record(raw)
    const id = text(item['id'], `coworker-${index + 1}`)
    const modeRaw = text(item['mode'], 'direct')
    return {
      id,
      displayName: text(item['displayName'], id),
      mode: modeRaw === 'relay' || modeRaw === 'local' ? modeRaw : 'direct',
      baseUrl: text(item['baseUrl']),
      enabled: bool(item['enabled'], true),
      permissionsMode:
        text(item['permissionsMode']) === 'deny' || text(item['permissionsMode']) === 'delegate'
          ? (text(item['permissionsMode']) as DraftCoworker['permissionsMode'])
          : 'user',
      approvalsReviewer:
        text(item['approvalsReviewer']) === 'coworker' || text(item['approvalsReviewer']) === 'none'
          ? (text(item['approvalsReviewer']) as DraftCoworker['approvalsReviewer'])
          : 'user',
      actorId: text(item['actorId'], 'standard'),
      autoStart: bool(item['autoStart'], true),
      developmentMode: bool(item['developmentMode'], false),
      dataDir: text(item['dataDir']),
      token: '',
      adminToken: '',
    }
  })
}

function CoworkerEditor(props: {
  t: Translate
  draft: DraftCoworker
  index: number
  configured: CoworkerView | undefined
  onChange: (draft: DraftCoworker) => void
  onRemove: () => void
  onStart: () => void
  onStop: () => void
}): React.ReactElement {
  const { t, draft, index, configured, onChange, onRemove, onStart, onStop } = props
  const update = (patch: Partial<DraftCoworker>): void => onChange({ ...draft, ...patch })
  const local = configured?.local ?? null
  return React.createElement(
    'section',
    {
      style: {
        border: `1px solid ${colors.border}`,
        borderRadius: 10,
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        background: colors.bgSoft,
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      configured ? React.createElement(StatusDot, { status: configured.status }) : null,
      React.createElement(
        'strong',
        { style: { fontSize: 13, flex: 1 } },
        draft.displayName || draft.id,
      ),
      configured?.online
        ? React.createElement(Badge, { tone: 'success' }, t('status.online'))
        : null,
      configured?.tokenConfigured ? React.createElement(Badge, null, 'token ✓') : null,
      React.createElement(
        Button,
        { small: true, danger: true, onClick: onRemove },
        t('settings.remove'),
      ),
    ),
    React.createElement(
      'div',
      { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
      React.createElement(
        Field,
        { label: t('settings.name') },
        React.createElement('input', {
          value: draft.displayName,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            update({ displayName: event.target.value }),
          style: inputStyle,
        }),
      ),
      React.createElement(
        Field,
        { label: 'id' },
        React.createElement('input', {
          value: draft.id,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            update({ id: event.target.value.replace(/[^A-Za-z0-9._-]/g, '-') }),
          style: inputStyle,
        }),
      ),
      React.createElement(
        Field,
        { label: t('settings.mode.direct') },
        React.createElement(
          'select',
          {
            value: draft.mode,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
              update({ mode: event.target.value as DraftCoworker['mode'] }),
            style: inputStyle,
          },
          React.createElement('option', { value: 'direct' }, t('settings.mode.direct')),
          React.createElement('option', { value: 'relay' }, t('settings.mode.relay')),
          React.createElement('option', { value: 'local' }, t('settings.mode.local')),
        ),
      ),
      React.createElement(
        Field,
        { label: t('settings.enabled') },
        React.createElement(
          'select',
          {
            value: draft.enabled ? 'yes' : 'no',
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
              update({ enabled: event.target.value === 'yes' }),
            style: inputStyle,
          },
          React.createElement('option', { value: 'yes' }, t('common.yes')),
          React.createElement('option', { value: 'no' }, t('common.no')),
        ),
      ),
    ),
    draft.mode !== 'local'
      ? React.createElement(
          Field,
          { label: t('settings.baseUrl') },
          React.createElement('input', {
            value: draft.baseUrl,
            placeholder: 'https://coworker.example.com',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              update({ baseUrl: event.target.value }),
            style: inputStyle,
          }),
        )
      : null,
    draft.mode !== 'local'
      ? React.createElement(
          Field,
          {
            label: t('settings.token'),
            hint:
              draft.mode === 'relay'
                ? `${t('settings.mode.relay')} · ${t('settings.tokenPlaceholder')}`
                : t('settings.tokenPlaceholder'),
          },
          React.createElement('input', {
            type: 'password',
            value: draft.token,
            placeholder: configured?.tokenConfigured ? '••••••••' : '',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              update({ token: event.target.value }),
            style: inputStyle,
          }),
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
      React.createElement(
        Field,
        { label: t('settings.permissionsMode') },
        React.createElement(
          'select',
          {
            value: draft.permissionsMode,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
              update({
                permissionsMode: event.target.value as DraftCoworker['permissionsMode'],
              }),
            style: inputStyle,
          },
          React.createElement('option', { value: 'user' }, t('settings.allow')),
          React.createElement('option', { value: 'deny' }, t('settings.deny')),
          React.createElement('option', { value: 'delegate' }, t('settings.delegate')),
        ),
      ),
      React.createElement(
        Field,
        { label: t('settings.approvalsReviewer') },
        React.createElement(
          'select',
          {
            value: draft.approvalsReviewer,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
              update({
                approvalsReviewer: event.target.value as DraftCoworker['approvalsReviewer'],
              }),
            style: inputStyle,
          },
          React.createElement('option', { value: 'user' }, t('settings.user')),
          React.createElement('option', { value: 'coworker' }, t('settings.coworker')),
          React.createElement('option', { value: 'none' }, t('settings.none')),
        ),
      ),
      React.createElement(
        Field,
        { label: 'actor' },
        React.createElement('input', {
          value: draft.actorId,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            update({ actorId: event.target.value.replace(/[^a-z0-9._:-]/g, '') }),
          style: inputStyle,
        }),
      ),
      React.createElement(
        Field,
        { label: t('settings.adminToken') },
        React.createElement('input', {
          type: 'password',
          value: draft.adminToken,
          placeholder: configured?.adminTokenConfigured ? '••••••••' : '',
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            update({ adminToken: event.target.value }),
          style: inputStyle,
        }),
      ),
    ),
    draft.mode === 'local'
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          React.createElement(
            Field,
            { label: t('settings.localDataDir') },
            React.createElement('input', {
              value: draft.dataDir,
              placeholder: '<DSH_HOME>/coworker/<id>',
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                update({ dataDir: event.target.value }),
              style: inputStyle,
            }),
          ),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            React.createElement(
              Button,
              { small: true, primary: true, onClick: onStart },
              t('settings.localStart'),
            ),
            React.createElement(Button, { small: true, onClick: onStop }, t('settings.localStop')),
            local
              ? React.createElement(
                  Badge,
                  {
                    tone:
                      local.state === 'running'
                        ? 'success'
                        : local.state === 'error'
                          ? 'danger'
                          : 'neutral',
                  },
                  local.state,
                )
              : null,
            local
              ? React.createElement(
                  Badge,
                  { tone: 'neutral' },
                  `${t('settings.llmBridge')}: ${local.llmBridge.state}`,
                )
              : null,
          ),
          local?.url
            ? React.createElement(
                'div',
                { style: { fontSize: 11, color: colors.labelSecondary } },
                `${local.url} · pid ${local.pid ?? '—'}`,
              )
            : null,
          local?.lastError
            ? React.createElement(
                'div',
                { style: { fontSize: 11, color: colors.danger } },
                local.lastError,
              )
            : null,
          local && local.logs.length > 0
            ? React.createElement(
                'pre',
                {
                  style: {
                    margin: 0,
                    maxHeight: 120,
                    overflow: 'auto',
                    fontSize: 10,
                    color: colors.labelSecondary,
                    background: colors.bg,
                    borderRadius: 6,
                    padding: 6,
                  },
                },
                local.logs.slice(-8).join('\n'),
              )
            : null,
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 6 } },
      configured && !configured.online
        ? React.createElement(
            Button,
            { small: true, onClick: onStart },
            draft.mode === 'local' ? t('settings.localStart') : t('settings.connect'),
          )
        : null,
      configured && configured.online
        ? React.createElement(
            Button,
            { small: true, onClick: onStop },
            draft.mode === 'local' ? t('settings.localStop') : t('settings.disconnect'),
          )
        : null,
      React.createElement(
        'span',
        { style: { fontSize: 11, color: colors.labelSecondary, alignSelf: 'center' } },
        `#${index + 1}`,
      ),
    ),
  )
}

export function CoworkerSettings(props: {
  t: Translate
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}): React.ReactElement {
  const { t, useCoworker, actions } = props
  const state = useCoworker((snapshot) => snapshot)
  const [drafts, setDrafts] = React.useState<DraftCoworker[]>([])
  const [initialized, setInitialized] = React.useState(false)
  const [exposePresets, setExposePresets] = React.useState('')
  const [exposeSubagents, setExposeSubagents] = React.useState('')
  const [allowLocalAgents, setAllowLocalAgents] = React.useState(true)
  const [bridgeMode, setBridgeMode] = React.useState<'none' | 'followup' | 'notice'>('none')
  const [bridgeSession, setBridgeSession] = React.useState('')
  const [toastEnabled, setToastEnabled] = React.useState(true)
  const [browserEnabled, setBrowserEnabled] = React.useState(false)
  const [status, setStatus] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (initialized || !state.ready) return
    setDrafts(draftFromConfig(state.config, state.coworkers))
    const expose = record(state.config?.['exposeAgents'])
    const bridge = record(state.config?.['proactiveBridge'])
    const notifications = record(state.config?.['notifications'])
    setExposePresets(listText(expose['presets']))
    setExposeSubagents(listText(expose['subagents']))
    setAllowLocalAgents(bool(expose['allowLocalAgents'], true))
    const mode = text(bridge['mode'], 'none')
    setBridgeMode(mode === 'followup' || mode === 'notice' ? mode : 'none')
    setBridgeSession(text(bridge['sessionId']))
    setToastEnabled(bool(notifications['toast'], true))
    setBrowserEnabled(bool(notifications['browser'], false))
    setInitialized(true)
  }, [initialized, state.config, state.ready])

  const updateDraft = (index: number, draft: DraftCoworker): void => {
    setDrafts((items) => items.map((item, itemIndex) => (itemIndex === index ? draft : item)))
  }

  const addDraft = (): void => {
    const index = drafts.length + 1
    setDrafts((items) => [
      ...items,
      {
        id: `coworker-${index}`,
        displayName: `Coworker ${index}`,
        mode: 'direct',
        baseUrl: '',
        enabled: true,
        permissionsMode: 'user',
        approvalsReviewer: 'user',
        actorId: 'standard',
        autoStart: true,
        developmentMode: false,
        dataDir: '',
        token: '',
        adminToken: '',
      },
    ])
  }

  const save = async (): Promise<void> => {
    setStatus(null)
    const config = {
      ...(state.config ?? {}),
      coworkers: drafts.map((draft) => ({
        id: draft.id,
        displayName: draft.displayName,
        mode: draft.mode,
        baseUrl: draft.baseUrl,
        enabled: draft.enabled,
        permissionsMode: draft.permissionsMode,
        approvalsReviewer: draft.approvalsReviewer,
        actorId: draft.actorId,
        autoStart: draft.autoStart,
        developmentMode: draft.developmentMode,
        ...(draft.dataDir ? { dataDir: draft.dataDir } : {}),
        ...(draft.token ? { token: draft.token } : {}),
        ...(draft.adminToken ? { adminToken: draft.adminToken } : {}),
      })),
      exposeAgents: {
        presets: parseList(exposePresets),
        subagents: parseList(exposeSubagents),
        allowLocalAgents,
      },
      proactiveBridge: {
        mode: bridgeMode,
        ...(bridgeSession.trim() ? { sessionId: bridgeSession.trim() } : {}),
      },
      notifications: { toast: toastEnabled, browser: browserEnabled },
    }
    const ok = await actions.saveSettings(config)
    setStatus(ok ? 'saved' : 'failed')
  }

  const toggleBrowser = async (next: boolean): Promise<void> => {
    if (next && typeof Notification !== 'undefined') {
      const permission = await Notification.requestPermission()
      setBrowserEnabled(permission === 'granted')
      return
    }
    setBrowserEnabled(false)
  }

  return React.createElement(
    'div',
    {
      className: 'cw-scroll',
      style: {
        padding: 14,
        overflow: 'auto',
        color: colors.label,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        maxWidth: 920,
      },
    },
    React.createElement(
      'div',
      null,
      React.createElement('div', { style: { fontSize: 15, fontWeight: 600 } }, t('settings.title')),
      React.createElement(
        'div',
        { style: { fontSize: 12, color: colors.labelSecondary, marginTop: 2 } },
        t('settings.description'),
      ),
    ),
    React.createElement(ErrorBanner, {
      message: state.error,
      onRetry: () => void actions.loadBaseline(),
      retryLabel: t('common.retry'),
    }),
    state.settingsSaved
      ? React.createElement(
          'div',
          {
            style: {
              background: 'rgba(69,196,138,.12)',
              border: `1px solid ${colors.success}`,
              color: colors.success,
              borderRadius: 8,
              padding: '6px 10px',
              fontSize: 12,
            },
          },
          t('settings.saved'),
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      React.createElement('strong', { style: { fontSize: 13, flex: 1 } }, t('settings.remote')),
      React.createElement(Button, { small: true, onClick: addDraft }, `+ ${t('settings.add')}`),
    ),
    drafts.length === 0
      ? React.createElement(EmptyState, null, t('nav.empty'))
      : drafts.map((draft, index) =>
          React.createElement(CoworkerEditor, {
            key: `${draft.id}-${index}`,
            t,
            draft,
            index,
            configured: state.coworkers.find((coworker) => coworker.id === draft.id),
            onChange: (next) => updateDraft(index, next),
            onRemove: () =>
              setDrafts((items) => items.filter((_, itemIndex) => itemIndex !== index)),
            onStart: () => {
              if (draft.mode === 'local') void actions.startLocal(draft.id)
              else void actions.connectCoworker(draft.id)
            },
            onStop: () => {
              if (draft.mode === 'local') void actions.stopLocal(draft.id)
              else void actions.disconnectCoworker(draft.id)
            },
          }),
        ),
    React.createElement(
      'section',
      {
        style: {
          border: `1px solid ${colors.border}`,
          borderRadius: 10,
          padding: 10,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      React.createElement('strong', { style: { fontSize: 13 } }, t('settings.agentAccess')),
      React.createElement(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
        React.createElement(
          Field,
          {
            label: t('settings.presets'),
            hint: `${state.capabilities.presets.map((preset) => String(preset['id'])).join(', ') || '—'} · ${t('common.none')} = all`,
          },
          React.createElement('input', {
            value: exposePresets,
            placeholder: 'standard, cordis',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              setExposePresets(event.target.value),
            style: inputStyle,
          }),
        ),
        React.createElement(
          Field,
          {
            label: t('settings.subagents'),
            hint: state.capabilities.subagents.join(', ') || '—',
          },
          React.createElement('input', {
            value: exposeSubagents,
            placeholder: 'codex, claude-code',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              setExposeSubagents(event.target.value),
            style: inputStyle,
          }),
        ),
      ),
      React.createElement(
        Field,
        { label: t('settings.allow') },
        React.createElement(
          'select',
          {
            value: allowLocalAgents ? 'yes' : 'no',
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
              setAllowLocalAgents(event.target.value === 'yes'),
            style: inputStyle,
          },
          React.createElement('option', { value: 'yes' }, t('common.yes')),
          React.createElement('option', { value: 'no' }, t('common.no')),
        ),
      ),
    ),
    React.createElement(
      'section',
      {
        style: {
          border: `1px solid ${colors.border}`,
          borderRadius: 10,
          padding: 10,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      React.createElement('strong', { style: { fontSize: 13 } }, t('settings.proactiveBridge')),
      React.createElement(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
        React.createElement(
          Field,
          { label: t('settings.proactiveMode.none') },
          React.createElement(
            'select',
            {
              value: bridgeMode,
              onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
                setBridgeMode(event.target.value as 'none' | 'followup' | 'notice'),
              style: inputStyle,
            },
            React.createElement('option', { value: 'none' }, t('settings.proactiveMode.none')),
            React.createElement(
              'option',
              { value: 'followup' },
              t('settings.proactiveMode.followup'),
            ),
            React.createElement('option', { value: 'notice' }, t('settings.proactiveMode.notice')),
          ),
        ),
        React.createElement(
          Field,
          { label: t('settings.proactiveSession') },
          React.createElement('input', {
            value: bridgeSession,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              setBridgeSession(event.target.value),
            style: inputStyle,
          }),
        ),
      ),
    ),
    React.createElement(
      'section',
      {
        style: {
          border: `1px solid ${colors.border}`,
          borderRadius: 10,
          padding: 10,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      React.createElement('strong', { style: { fontSize: 13 } }, t('settings.notifications')),
      React.createElement(
        'div',
        {
          style: { display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 },
        },
        React.createElement(
          'label',
          { style: { display: 'flex', gap: 6, alignItems: 'center' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: toastEnabled,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              setToastEnabled(event.target.checked),
          }),
          t('settings.toastNotifications'),
        ),
        React.createElement(
          'label',
          { style: { display: 'flex', gap: 6, alignItems: 'center' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: browserEnabled,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
              void toggleBrowser(event.target.checked)
            },
          }),
          t('settings.browserNotifications'),
        ),
      ),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 8, alignItems: 'center' } },
      React.createElement(
        Button,
        { primary: true, onClick: () => void save() },
        t('settings.save'),
      ),
      React.createElement(
        Button,
        { onClick: () => void actions.loadBaseline() },
        t('common.refresh'),
      ),
      status === 'saved'
        ? React.createElement(Badge, { tone: 'success' }, t('settings.saved'))
        : null,
      status === 'failed'
        ? React.createElement(Badge, { tone: 'danger' }, t('common.error'))
        : null,
    ),
  )
}
