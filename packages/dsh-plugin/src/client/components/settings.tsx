import * as React from 'react'
import type { CoworkerStore } from '../store.js'
import type {
  CoworkerUiState,
  CoworkerView,
  DshConversationSummary,
  DshModelsCatalog,
  NodeAnalyticsView,
} from '../types.js'
import { AttentionPanel } from './attention.js'
import { PeerNetworkSettings } from './peerSettings.js'
import {
  isLoopbackHostname,
  isPlaintextHttp,
  localAdminUrl,
  needsPlaintextConsent,
  parseAbsoluteUrl,
  parseRelayUrl,
  validateBaseUrl,
} from '../address.js'
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconInspectOutlineRegular,
  IconListPenOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconSendOutlineRegular,
  IconShieldOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconStopFillRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  Badge,
  Button,
  CheckboxControl,
  CollapsibleSection,
  EmptyState,
  ErrorBanner,
  Field,
  GuideIcon,
  IconButton,
  Select,
  StatusDot,
  SwitchRow,
  TextInput,
  colors,
  copyText,
} from './ui.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

interface DraftCoworker {
  /** Stable React/action key; never persisted and unaffected by id edits. */
  key: string
  id: string
  displayName: string
  mode: 'direct' | 'relay' | 'local'
  baseUrl: string
  enabled: boolean
  permissionsMode: 'user' | 'deny' | 'delegate'
  approvalsReviewer: 'user' | 'coworker' | 'none'
  actorId: string
  agentPreset: string
  actorCustom: boolean
  exposedActors: string[]
  autoStart: boolean
  developmentMode: boolean
  dataDir: string
  localPort: string
  /** `<provider>/<model>` DSH model for a local child; empty follows DSH. */
  localModel: string
  /** True while Relay mode was inferred from the pasted URL. */
  autoRelayMode: boolean
  token: string
  adminToken: string
  dirty: boolean
}

type BusyAction = 'start' | 'stop' | 'connect' | 'disconnect' | 'diagnose' | 'copy' | 'save'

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

type BridgeTargetMode = 'coworker' | 'latest' | 'new' | 'fixed'

function bridgeTargetModeOf(bridge: Record<string, unknown>, sessionId: string): BridgeTargetMode {
  const value = text(bridge['targetMode'])
  if (value === 'coworker' || value === 'latest' || value === 'new' || value === 'fixed') {
    return value
  }
  return sessionId ? 'fixed' : 'coworker'
}

function validLocalPort(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) return null
  const port = Number(trimmed)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null
}

const DSH_DEFAULT_MODEL = '__dsh_default__'
const CUSTOM_MODEL = '__custom__'

/** Split `<provider>/<model>`; empty, malformed, and `dsh-default` mean default. */
function splitLocalModel(value: string): { provider: string; model: string } | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed === 'dsh-default') return null
  const slash = trimmed.indexOf('/')
  if (slash <= 0) return null
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
}

/** A savable model override needs both a provider and a model segment. */
function validLocalModel(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed === 'dsh-default') return false
  const slash = trimmed.indexOf('/')
  return slash > 0 && slash < trimmed.length - 1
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

function presetIdsOf(presets: readonly Record<string, unknown>[]): string[] {
  return presets.map((preset) => String(preset['id'] ?? '')).filter(Boolean)
}

function exposedActorsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return ['main', 'sprites']
  const items = value.map(String).filter(Boolean)
  return items.length > 0 ? items : ['main', 'sprites']
}

function sanitizeDraftId(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 64)
    .replace(/[.-]+$/, '')
}

function formatCacheBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return `${Math.trunc(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function rawEntry(
  entry: Record<string, unknown>,
  presets: readonly string[],
  index: number,
): DraftCoworker {
  const id = text(entry['id'], 'coworker')
  const modeRaw = text(entry['mode'], 'direct')
  const agentPreset = text(entry['agentPreset'] ?? entry['agent_preset'], 'standard')
  return {
    key: `saved-${index}-${id}`,
    id,
    displayName: text(entry['displayName'] ?? entry['display_name'], id),
    mode: modeRaw === 'relay' || modeRaw === 'local' ? modeRaw : 'direct',
    baseUrl: text(entry['baseUrl'] ?? entry['base_url']),
    enabled: bool(entry['enabled'], true),
    permissionsMode:
      text(entry['permissionsMode']) === 'deny' || text(entry['permissionsMode']) === 'delegate'
        ? (text(entry['permissionsMode']) as DraftCoworker['permissionsMode'])
        : 'user',
    approvalsReviewer:
      text(entry['approvalsReviewer']) === 'coworker' || text(entry['approvalsReviewer']) === 'none'
        ? (text(entry['approvalsReviewer']) as DraftCoworker['approvalsReviewer'])
        : 'user',
    actorId: text(entry['actorId'] ?? entry['actor_id'], 'standard'),
    agentPreset,
    actorCustom: !presets.includes(agentPreset),
    exposedActors: exposedActorsOf(entry['exposedActors'] ?? entry['exposed_actors']),
    autoStart: bool(entry['autoStart'] ?? entry['auto_start'], true),
    developmentMode: bool(entry['developmentMode'] ?? entry['development_mode'], false),
    dataDir: text(entry['dataDir'] ?? entry['data_dir']),
    localPort:
      entry['localPort'] !== undefined && entry['localPort'] !== null
        ? String(entry['localPort'])
        : text(entry['local_port']),
    localModel: text(entry['localModel'] ?? entry['local_model']),
    autoRelayMode: false,
    token: '',
    adminToken: '',
    dirty: false,
  }
}

function draftFromConfig(
  config: Record<string, unknown> | null,
  coworkers: CoworkerView[],
  presets: readonly Record<string, unknown>[],
): DraftCoworker[] {
  const presetIds = presetIdsOf(presets)
  const rawCoworkers = Array.isArray(config?.['coworkers'])
    ? (config?.['coworkers'] as unknown[])
    : []
  if (rawCoworkers.length === 0) {
    return coworkers.map((coworker, index) => ({
      key: `saved-${index}-${coworker.id}`,
      id: coworker.id,
      displayName: coworker.displayName,
      mode: coworker.mode,
      baseUrl: coworker.baseUrl,
      enabled: coworker.enabled,
      permissionsMode: coworker.permissionsMode,
      approvalsReviewer: coworker.approvalsReviewer,
      actorId: coworker.actorId,
      agentPreset: 'standard',
      actorCustom: !presetIds.includes('standard'),
      exposedActors: ['main', 'sprites'],
      autoStart: true,
      developmentMode: false,
      dataDir: coworker.local?.dataDir ?? '',
      localPort: '',
      localModel: '',
      autoRelayMode: false,
      token: '',
      adminToken: '',
      dirty: false,
    }))
  }
  return rawCoworkers.map((raw, index) => rawEntry(record(raw), presetIds, index))
}

function newDraft(
  mode: DraftCoworker['mode'],
  index: number,
  t: Translate,
  presets: readonly string[],
): DraftCoworker {
  return {
    key: `new-${mode}-${index}-${Math.random().toString(36).slice(2, 8)}`,
    id: mode === 'local' ? `local-${index}` : `coworker-${index}`,
    displayName: t(mode === 'local' ? 'settings.defaultLocalName' : 'settings.defaultRemoteName', {
      count: index,
    }),
    mode,
    baseUrl: '',
    enabled: true,
    permissionsMode: 'user',
    approvalsReviewer: 'user',
    actorId: 'standard',
    agentPreset: 'standard',
    actorCustom: !presets.includes('standard'),
    exposedActors: ['main', 'sprites'],
    autoStart: true,
    developmentMode: false,
    dataDir: '',
    localPort: '',
    localModel: '',
    autoRelayMode: false,
    token: '',
    adminToken: '',
    dirty: true,
  }
}

function effectiveId(draft: DraftCoworker, index: number): string {
  const sanitized = sanitizeDraftId(draft.id)
  return sanitized || (draft.mode === 'local' ? `local-${index + 1}` : `coworker-${index + 1}`)
}

function urlErrorForDraft(draft: DraftCoworker, t: Translate): string | null {
  if (draft.mode === 'local') return null
  if (!draft.baseUrl.trim()) return t('settings.urlError.required')
  const issue = validateBaseUrl(draft.baseUrl, draft.developmentMode)
  return issue ? t(`settings.urlError.${issue}`) : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function actionRow(...children: React.ReactNode[]): React.ReactElement {
  return React.createElement(
    'div',
    { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
    ...children,
  )
}

function Hint(props: {
  children?: React.ReactNode
  tone?: 'normal' | 'warning'
}): React.ReactElement {
  return React.createElement(
    'div',
    {
      style: {
        fontSize: 12,
        lineHeight: '18px',
        color: props.tone === 'warning' ? colors.warning : colors.labelSecondary,
      },
    },
    props.children,
  )
}

function CoworkerEditor(props: {
  t: Translate
  draft: DraftCoworker
  index: number
  configured: CoworkerView | undefined
  presets: readonly Record<string, unknown>[]
  dshModels: DshModelsCatalog
  modelsLoading: boolean
  busy: BusyAction | undefined
  cardError: string | undefined
  diagnosis: string | undefined
  copiedAdmin: boolean
  copiedComm: boolean
  locked: boolean
  onChange: (draft: DraftCoworker) => void
  onRemove: () => void
  onStart: () => void
  onStop: () => void
  onDiagnose: () => void
  onCopyAdmin: () => void
  onCopyComm: () => void
  onRefreshModels: () => void
}): React.ReactElement {
  const {
    t,
    draft,
    index,
    configured,
    presets,
    dshModels,
    modelsLoading,
    busy,
    cardError,
    diagnosis,
    copiedAdmin,
    copiedComm,
    locked,
    onChange,
    onRemove,
    onStart,
    onStop,
    onDiagnose,
    onCopyAdmin,
    onCopyComm,
    onRefreshModels,
  } = props
  const update = (patch: Partial<DraftCoworker>): void =>
    onChange({ ...draft, ...patch, dirty: true })
  const local = configured?.local ?? null
  const running = local?.state === 'running' || local?.state === 'starting'
  const online = configured?.online === true
  const busyStart = busy === 'start'
  const busyStop = busy === 'stop'
  const busyConnect = busy === 'connect'
  const busyDisconnect = busy === 'disconnect'
  const presetIds = presetIdsOf(presets)
  const relay = parseRelayUrl(draft.baseUrl)
  const parsedUrl = parseAbsoluteUrl(draft.baseUrl)
  const plainHttp = isPlaintextHttp(draft.baseUrl)
  const loopbackHttp = plainHttp && parsedUrl ? isLoopbackHostname(parsedUrl.hostname) : false
  const highlightHttp = plainHttp && !loopbackHttp
  const needsConsent = needsPlaintextConsent(draft.baseUrl) && !draft.developmentMode
  const adminUrl = localAdminUrl(local?.url)
  const urlError = urlErrorForDraft(draft, t)
  const hasError = Boolean(cardError) || configured?.status === 'error'
  const parsedLocalModel = splitLocalModel(draft.localModel)
  const selectedProvider = parsedLocalModel
    ? (dshModels.providers.find((provider) => provider.id === parsedLocalModel.provider) ?? null)
    : null
  const providerSelectValue = !parsedLocalModel
    ? DSH_DEFAULT_MODEL
    : selectedProvider
      ? selectedProvider.id
      : CUSTOM_MODEL
  const providerModels = selectedProvider?.models ?? []
  const currentModelId = parsedLocalModel?.model ?? ''
  const modelOptions = [
    ...providerModels.map((model) => ({
      value: model.id,
      label: model.name === model.id ? model.id : `${model.name} (${model.id})`,
    })),
    ...(currentModelId && !providerModels.some((model) => model.id === currentModelId)
      ? [{ value: currentModelId, label: currentModelId }]
      : []),
  ]
  const defaultModelLabel = dshModels.defaultModel
    ? `${dshModels.defaultModel.provider} / ${dshModels.defaultModel.model}`
    : t('settings.localModel.defaultUnknown')

  // A provider picked before its models were listed keeps the first model once
  // the catalog arrives, instead of saving an incomplete `provider/` value.
  React.useEffect(() => {
    if (draft.mode !== 'local' || !parsedLocalModel || parsedLocalModel.model) return
    const provider = dshModels.providers.find((item) => item.id === parsedLocalModel.provider)
    const first = provider?.models[0]?.id
    if (!first) return
    update({ localModel: `${provider!.id}/${first}` })
  }, [draft.mode, draft.localModel, dshModels])

  return React.createElement(
    'section',
    {
      className: 'cw-card',
      style: {
        ...(hasError ? { border: `0.5px solid ${colors.danger}` } : {}),
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
    },
    React.createElement(
      'fieldset',
      {
        disabled: locked,
        style: {
          border: 0,
          padding: 0,
          margin: 0,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        React.createElement(StatusDot, {
          status: local?.state ?? configured?.status ?? 'offline',
        }),
        React.createElement(
          'strong',
          { style: { fontSize: 16, fontWeight: 500, flex: 1 } },
          draft.displayName || draft.id || `#${index + 1}`,
        ),
        draft.dirty ? React.createElement(Badge, { tone: 'warning' }, t('settings.unsaved')) : null,
        online ? React.createElement(Badge, { tone: 'success' }, t('status.online')) : null,
        configured?.tokenConfigured
          ? React.createElement(Badge, null, t('settings.tokenConfigured'))
          : null,
        React.createElement(
          Button,
          {
            small: true,
            danger: true,
            icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
            onClick: onRemove,
            title: `${t('settings.remove')} ${draft.displayName || draft.id}`,
          },
          t('settings.remove'),
        ),
      ),
      cardError
        ? React.createElement(
            'div',
            {
              role: 'alert',
              style: {
                fontSize: 12,
                color: colors.danger,
                background: 'var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08))',
                border: `1px solid ${colors.danger}`,
                borderRadius: 8,
                padding: '5px 8px',
              },
            },
            cardError,
          )
        : null,
      React.createElement(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
        React.createElement(
          Field,
          { label: t('settings.name') },
          React.createElement(TextInput, {
            value: draft.displayName,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
              update({ displayName: event.target.value }),
          }),
        ),
        React.createElement(
          Field,
          { label: t('settings.connectionMode') },
          React.createElement(Select, {
            value: draft.mode,
            ariaLabel: t('settings.connectionMode'),
            onChange: (value) =>
              update({
                mode: value as DraftCoworker['mode'],
                autoRelayMode: false,
              }),
            options: [
              { value: 'direct', label: t('settings.mode.direct') },
              { value: 'relay', label: t('settings.mode.relay') },
              { value: 'local', label: t('settings.mode.local') },
            ],
          }),
        ),
      ),
      draft.mode !== 'local'
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              Field,
              { label: t('settings.baseUrl') },
              React.createElement(TextInput, {
                value: draft.baseUrl,
                placeholder: t('settings.baseUrlPlaceholder'),
                invalid: Boolean(urlError),
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                  const value = event.target.value
                  const next: Partial<DraftCoworker> = { baseUrl: value }
                  if (parseRelayUrl(value)) {
                    if (draft.mode !== 'relay') {
                      next.mode = 'relay'
                      next.autoRelayMode = true
                    }
                  } else if (draft.autoRelayMode && draft.mode === 'relay') {
                    next.mode = 'direct'
                    next.autoRelayMode = false
                  }
                  update(next)
                },
              }),
            ),
            relay
              ? React.createElement(Badge, { tone: 'brand' }, t('settings.relayDetected'))
              : null,
            urlError ? React.createElement(Hint, { tone: 'warning' }, urlError) : null,
            React.createElement(Hint, null, t('settings.connectionModeHint')),
            needsConsent
              ? React.createElement(
                  'div',
                  {
                    role: 'alert',
                    style: {
                      border: `1px solid ${colors.warning}`,
                      background: 'var(--dsw-alias-state-warn-tertiary, rgba(217, 119, 6, 0.08))',
                      borderRadius: 8,
                      padding: '6px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    },
                  },
                  React.createElement(Hint, { tone: 'warning' }, t('settings.httpConsentHint')),
                  React.createElement(CheckboxControl, {
                    checked: draft.developmentMode,
                    onChange: (next) => update({ developmentMode: next }),
                    label: t('settings.httpAllowed'),
                  }),
                )
              : React.createElement(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                      ...(highlightHttp
                        ? {
                            border: `1px solid ${colors.warning}`,
                            background:
                              'var(--dsw-alias-state-warn-tertiary, rgba(217, 119, 6, 0.08))',
                            borderRadius: 8,
                            padding: '6px 8px',
                          }
                        : {}),
                    },
                  },
                  highlightHttp && draft.developmentMode
                    ? React.createElement(
                        Hint,
                        { tone: 'warning' },
                        t('settings.httpConsentGranted'),
                      )
                    : plainHttp
                      ? React.createElement(Hint, null, t('settings.httpHint'))
                      : null,
                  React.createElement(CheckboxControl, {
                    checked: draft.developmentMode,
                    onChange: (next) => update({ developmentMode: next }),
                    label: t('settings.httpAllowed'),
                  }),
                ),
            React.createElement(
              Field,
              {
                label: t('settings.token'),
                hint:
                  draft.mode === 'relay'
                    ? `${t('settings.mode.relay')} · ${t('settings.tokenPlaceholder')}`
                    : t('settings.tokenPlaceholder'),
              },
              React.createElement(TextInput, {
                type: 'password',
                value: draft.token,
                placeholder: configured?.tokenConfigured ? '••••••••' : '',
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  update({ token: event.target.value }),
              }),
            ),
            actionRow(
              !online
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      icon: React.createElement(IconPlayOutlineRegular, { size: 14 }),
                      disabled: busy !== undefined,
                      onClick: onStart,
                    },
                    busyConnect ? t('settings.connecting') : t('settings.connect'),
                  )
                : null,
              online
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      icon: React.createElement(IconStopFillRegular, { size: 14 }),
                      disabled: busy !== undefined,
                      onClick: onStop,
                    },
                    busyDisconnect ? t('settings.disconnecting') : t('settings.disconnect'),
                  )
                : null,
              React.createElement(
                Button,
                {
                  small: true,
                  icon: React.createElement(IconInspectOutlineRegular, { size: 14 }),
                  disabled: busy !== undefined,
                  onClick: onDiagnose,
                },
                busy === 'diagnose' ? t('settings.diagnosing') : t('settings.diagnose'),
              ),
              configured?.tokenConfigured
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      disabled: busy !== undefined,
                      onClick: onCopyComm,
                      icon: copiedComm
                        ? React.createElement(IconCheckOutlineRegular, { size: 14 })
                        : React.createElement(IconCopyOutlineRegular, { size: 14 }),
                    },
                    copiedComm
                      ? t('settings.copied')
                      : busy === 'copy'
                        ? t('settings.copying')
                        : t('settings.copyCommunicationToken'),
                  )
                : null,
              configured?.adminTokenConfigured
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      disabled: busy !== undefined,
                      onClick: onCopyAdmin,
                      icon: copiedAdmin
                        ? React.createElement(IconCheckOutlineRegular, { size: 14 })
                        : React.createElement(IconCopyOutlineRegular, { size: 14 }),
                    },
                    copiedAdmin
                      ? t('settings.copied')
                      : busy === 'copy'
                        ? t('settings.copying')
                        : t('settings.copyAdminToken'),
                  )
                : null,
              configured?.detail
                ? React.createElement(
                    'span',
                    {
                      style: {
                        fontSize: 11,
                        color:
                          configured.status === 'error' ? colors.danger : colors.labelSecondary,
                      },
                    },
                    configured.detail,
                  )
                : null,
            ),
            React.createElement(Hint, null, t('settings.startHint')),
          )
        : React.createElement(
            React.Fragment,
            null,
            React.createElement(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: 8,
                  alignItems: 'start',
                },
              },
              React.createElement(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: 6,
                    minWidth: 0,
                  },
                },
                React.createElement(
                  'div',
                  { style: { flex: 1, minWidth: 0 } },
                  React.createElement(
                    Field,
                    { label: t('settings.localModel.provider') },
                    React.createElement(Select, {
                      value: providerSelectValue,
                      ariaLabel: t('settings.localModel.provider'),
                      onChange: (value) => {
                        if (value === DSH_DEFAULT_MODEL) {
                          update({ localModel: '' })
                          return
                        }
                        if (value === CUSTOM_MODEL) {
                          const keepCustom = parsedLocalModel !== null && selectedProvider === null
                          update({ localModel: keepCustom ? draft.localModel : '' })
                          return
                        }
                        const provider = dshModels.providers.find((item) => item.id === value)
                        const first = provider?.models[0]?.id
                        update({ localModel: first ? `${value}/${first}` : `${value}/` })
                      },
                      options: [
                        {
                          value: DSH_DEFAULT_MODEL,
                          label: t('settings.localModel.followDefault'),
                        },
                        ...dshModels.providers.map((provider) => ({
                          value: provider.id,
                          label:
                            provider.name === provider.id
                              ? provider.id
                              : `${provider.name} (${provider.id})`,
                        })),
                        { value: CUSTOM_MODEL, label: t('settings.localModel.custom') },
                      ],
                    }),
                  ),
                ),
                React.createElement(
                  IconButton,
                  {
                    title: t('settings.localModel.refresh'),
                    disabled: locked || modelsLoading,
                    onClick: onRefreshModels,
                  },
                  React.createElement(IconRefreshOutlineRegular, { size: 14 }),
                ),
              ),
              providerSelectValue === DSH_DEFAULT_MODEL
                ? React.createElement(
                    Field,
                    { label: t('settings.localModel.model') },
                    React.createElement(
                      Hint,
                      null,
                      `${t('settings.localModel.defaultResolved')}: ${defaultModelLabel}`,
                    ),
                  )
                : providerSelectValue === CUSTOM_MODEL
                  ? React.createElement(
                      Field,
                      { label: t('settings.localModel.model') },
                      React.createElement(TextInput, {
                        value: draft.localModel,
                        placeholder: 'provider/model',
                        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                          update({ localModel: event.target.value }),
                      }),
                    )
                  : React.createElement(
                      Field,
                      {
                        label: t('settings.localModel.model'),
                        ...(modelOptions.length === 0
                          ? { hint: t('settings.localModel.noModels') }
                          : {}),
                      },
                      modelOptions.length > 0
                        ? React.createElement(Select, {
                            value: currentModelId || (modelOptions[0]?.value ?? ''),
                            ariaLabel: t('settings.localModel.model'),
                            onChange: (value) =>
                              update({
                                localModel: `${parsedLocalModel?.provider ?? providerSelectValue}/${value}`,
                              }),
                            options: modelOptions,
                          })
                        : React.createElement(TextInput, {
                            value: currentModelId,
                            placeholder: 'model',
                            onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                              update({
                                localModel: `${parsedLocalModel?.provider ?? providerSelectValue}/${event.target.value}`,
                              }),
                          }),
                    ),
            ),
            actionRow(
              !running
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      icon: React.createElement(IconPlayOutlineRegular, { size: 14 }),
                      disabled: busy !== undefined,
                      onClick: onStart,
                    },
                    busyStart ? t('settings.starting') : t('settings.localStart'),
                  )
                : null,
              running
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      icon: React.createElement(IconStopFillRegular, { size: 14 }),
                      disabled: busy !== undefined,
                      onClick: onStop,
                    },
                    busyStop ? t('settings.stopping') : t('settings.localStop'),
                  )
                : null,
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
                    t(`status.${local.state}`),
                  )
                : null,
              local
                ? React.createElement(
                    Badge,
                    { tone: 'neutral' },
                    `${t('settings.llmBridge')}: ${t(`status.${local.llmBridge.state}`)}`,
                  )
                : null,
              running && adminUrl
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      icon: React.createElement(IconRightUpOutlineRegular, { size: 14 }),
                      onClick: () => {
                        window.open(adminUrl, '_blank', 'noopener,noreferrer')
                      },
                    },
                    t('settings.openAdmin'),
                  )
                : null,
              running
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      disabled: busy !== undefined,
                      onClick: onCopyAdmin,
                      icon: copiedAdmin
                        ? React.createElement(IconCheckOutlineRegular, { size: 14 })
                        : React.createElement(IconCopyOutlineRegular, { size: 14 }),
                    },
                    copiedAdmin
                      ? t('settings.copied')
                      : busy === 'copy'
                        ? t('settings.copying')
                        : t('settings.copyAdminToken'),
                  )
                : null,
              running
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      disabled: busy !== undefined,
                      onClick: onCopyComm,
                      icon: copiedComm
                        ? React.createElement(IconCheckOutlineRegular, { size: 14 })
                        : React.createElement(IconCopyOutlineRegular, { size: 14 }),
                    },
                    copiedComm
                      ? t('settings.copied')
                      : busy === 'copy'
                        ? t('settings.copying')
                        : t('settings.copyCommunicationToken'),
                  )
                : null,
            ),
            local?.url
              ? React.createElement(
                  'div',
                  { style: { fontSize: 11, color: colors.labelSecondary } },
                  `${local.url} · pid ${local.pid ?? '—'} · ${t('settings.llmBridgeHint')}`,
                )
              : null,
            local?.lastError
              ? React.createElement(
                  'div',
                  { style: { fontSize: 11, color: colors.danger } },
                  local.lastError,
                )
              : configured?.status === 'error' && configured.detail
                ? React.createElement(
                    'div',
                    { style: { fontSize: 11, color: colors.danger } },
                    configured.detail,
                  )
                : null,
            React.createElement(Hint, null, t('settings.startHint')),
            React.createElement(
              CollapsibleSection,
              {
                variant: 'row',
                title: t('settings.logs'),
                icon: React.createElement(IconListPenOutlineRegular, { size: 16 }),
              },
              local && local.logs.length > 0
                ? React.createElement(
                    'pre',
                    {
                      style: {
                        margin: '6px 0 0',
                        maxHeight: 140,
                        overflow: 'auto',
                        fontSize: 10,
                        color: colors.labelSecondary,
                        background: colors.bg,
                        borderRadius: 6,
                        padding: 6,
                      },
                    },
                    local.logs.slice(-20).join('\n'),
                  )
                : React.createElement('div', { style: { marginTop: 4 } }, t('settings.noLogs')),
            ),
          ),
      React.createElement(
        CollapsibleSection,
        {
          title: t('settings.advanced'),
          description: t('settings.advancedHint'),
          icon: React.createElement(IconSlidersTwoOutlineRegular, { size: 16 }),
          plain: true,
        },
        React.createElement(SwitchRow, {
          label: t('settings.enabled'),
          checked: draft.enabled,
          onChange: (next) => update({ enabled: next }),
          bordered: false,
        }),
        React.createElement(
          'div',
          {
            style: {
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 8,
            },
          },
          React.createElement(
            Field,
            { label: t('settings.id'), hint: t('settings.idHint') },
            React.createElement(TextInput, {
              value: draft.id,
              disabled: Boolean(configured),
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                update({ id: sanitizeDraftId(event.target.value) }),
            }),
          ),
          React.createElement(
            Field,
            { label: t('settings.permissionsMode'), hint: t('settings.permissionsModeHint') },
            React.createElement(Select, {
              value: draft.permissionsMode,
              ariaLabel: t('settings.permissionsMode'),
              onChange: (value) =>
                update({
                  permissionsMode: value as DraftCoworker['permissionsMode'],
                }),
              options: [
                { value: 'user', label: t('settings.allow') },
                { value: 'deny', label: t('settings.deny') },
                { value: 'delegate', label: t('settings.delegate') },
              ],
            }),
          ),
          React.createElement(
            Field,
            { label: t('settings.approvalsReviewer') },
            React.createElement(Select, {
              value: draft.approvalsReviewer,
              ariaLabel: t('settings.approvalsReviewer'),
              onChange: (value) =>
                update({
                  approvalsReviewer: value as DraftCoworker['approvalsReviewer'],
                }),
              options: [
                { value: 'user', label: t('settings.user') },
                { value: 'coworker', label: t('settings.coworker') },
                { value: 'none', label: t('settings.none') },
              ],
            }),
          ),
          React.createElement(
            Field,
            { label: t('settings.adminToken'), hint: t('settings.adminTokenHint') },
            React.createElement(TextInput, {
              type: 'password',
              value: draft.adminToken,
              placeholder: configured?.adminTokenConfigured ? '••••••••' : '',
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                update({ adminToken: event.target.value }),
            }),
          ),
          React.createElement(
            Field,
            { label: t('settings.agentPreset'), hint: t('settings.agentPresetHint') },
            React.createElement(Select, {
              value: draft.actorCustom ? '__custom__' : draft.agentPreset,
              ariaLabel: t('settings.agentPreset'),
              onChange: (value) =>
                value === '__custom__'
                  ? update({ actorCustom: true })
                  : update({ agentPreset: value, actorCustom: false }),
              options: [
                ...presetIds.map((id) => {
                  const preset = presets.find((item) => String(item['id']) === id)
                  const name = text(preset?.['name'], id)
                  return {
                    value: id,
                    label: name === id ? id : `${name} (${id})`,
                  }
                }),
                { value: '__custom__', label: t('settings.agentPresetCustom') },
              ],
            }),
          ),
          draft.actorCustom
            ? React.createElement(
                Field,
                { label: t('settings.agentPreset') },
                React.createElement(TextInput, {
                  value: draft.agentPreset,
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    update({
                      agentPreset: event.target.value.replace(/[^A-Za-z0-9._:-]/g, ''),
                      actorCustom: true,
                    }),
                }),
              )
            : null,
          draft.mode === 'local'
            ? React.createElement(
                Field,
                { label: t('settings.localDataDir'), hint: t('settings.localDataDirHint') },
                React.createElement(TextInput, {
                  value: draft.dataDir,
                  placeholder: '<DSH_HOME>/coworker/<id>',
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    update({ dataDir: event.target.value }),
                }),
              )
            : null,
          draft.mode === 'local'
            ? React.createElement(
                Field,
                { label: t('settings.localPort'), hint: t('settings.localPortHint') },
                React.createElement(TextInput, {
                  value: draft.localPort,
                  inputMode: 'numeric',
                  placeholder: t('settings.localPortPlaceholder'),
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    update({ localPort: event.target.value.replace(/[^\d]/g, '') }),
                }),
              )
            : null,
        ),
        draft.mode === 'local'
          ? React.createElement(SwitchRow, {
              label: t('settings.autoStart'),
              description: t('settings.autoStartHint'),
              checked: draft.autoStart,
              onChange: (next) => update({ autoStart: next }),
              bordered: false,
            })
          : null,
      ),
      diagnosis
        ? React.createElement(
            'pre',
            {
              style: {
                margin: 0,
                maxHeight: 160,
                overflow: 'auto',
                fontSize: 10,
                color: colors.labelSecondary,
                background: colors.bg,
                borderRadius: 6,
                padding: 6,
              },
            },
            diagnosis,
          )
        : null,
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
  const [bridgeTargetMode, setBridgeTargetMode] = React.useState<BridgeTargetMode>('coworker')
  const [bridgeSession, setBridgeSession] = React.useState('')
  const [sessionManual, setSessionManual] = React.useState(false)
  const [conversations, setConversations] = React.useState<DshConversationSummary[]>([])
  const [conversationError, setConversationError] = React.useState<string | null>(null)
  const [toastEnabled, setToastEnabled] = React.useState(true)
  const [browserEnabled, setBrowserEnabled] = React.useState(false)
  const [userName, setUserName] = React.useState('')
  const [userNameSaved, setUserNameSaved] = React.useState(false)
  const [userNameSaving, setUserNameSaving] = React.useState(false)
  const [guideBusy, setGuideBusy] = React.useState(false)
  const [guideNotice, setGuideNotice] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<string | null>(null)
  const [dirty, setDirty] = React.useState(false)
  const [busy, setBusy] = React.useState<Record<string, BusyAction>>({})
  const [cardErrors, setCardErrors] = React.useState<Record<string, string>>({})
  const [diagnoses, setDiagnoses] = React.useState<Record<string, string>>({})
  const [copiedAdmin, setCopiedAdmin] = React.useState<Record<string, boolean>>({})
  const [copiedComm, setCopiedComm] = React.useState<Record<string, boolean>>({})
  const [pageError, setPageError] = React.useState<string | null>(null)
  const [modelsLoading, setModelsLoading] = React.useState(false)
  const [nodeAnalytics, setNodeAnalytics] = React.useState<NodeAnalyticsView | null>(null)
  const [nodeAnalyticsLoading, setNodeAnalyticsLoading] = React.useState(false)
  const [cacheBusy, setCacheBusy] = React.useState(false)
  const [cacheError, setCacheError] = React.useState<string | null>(null)
  const saveRun = React.useRef<Promise<boolean> | null>(null)
  const saving = busy['__save__'] === 'save'
  const busyAny = Object.keys(busy).length > 0

  const seedFromSnapshot = (snap: CoworkerUiState): void => {
    setDrafts(draftFromConfig(snap.config, snap.coworkers, snap.capabilities.presets))
    const expose = record(snap.config?.['exposeAgents'])
    const bridge = record(snap.config?.['proactiveBridge'])
    const notifications = record(snap.config?.['notifications'])
    setExposePresets(listText(expose['presets']))
    setExposeSubagents(listText(expose['subagents']))
    setAllowLocalAgents(bool(expose['allowLocalAgents'], true))
    const mode = text(bridge['mode'], 'none')
    const session = text(bridge['sessionId'])
    setBridgeMode(mode === 'followup' || mode === 'notice' ? mode : 'none')
    setBridgeTargetMode(bridgeTargetModeOf(bridge, session))
    setBridgeSession(session)
    setSessionManual(false)
    setConversations([])
    setConversationError(null)
    setToastEnabled(bool(notifications['toast'], true))
    setBrowserEnabled(bool(notifications['browser'], false))
    setUserName(snap.userProfile.name)
    setUserNameSaved(false)
    setUserNameSaving(false)
    setDirty(false)
    setStatus(null)
    setPageError(null)
    setBusy({})
    setCardErrors({})
    setDiagnoses({})
    setCopiedAdmin({})
    setCopiedComm({})
    actions.clearSettingsSaved()
  }

  React.useEffect(() => {
    if (initialized || !state.ready) return
    seedFromSnapshot(state)
    setInitialized(true)
  }, [initialized, state.config, state.ready])

  const loadConversations = React.useCallback(async (): Promise<void> => {
    setConversationError(null)
    try {
      setConversations(await actions.listConversations(50))
    } catch (error) {
      setConversationError(errorMessage(error))
    }
  }, [actions])

  const refreshModels = React.useCallback(async (): Promise<void> => {
    setModelsLoading(true)
    try {
      await actions.refreshDshModels()
    } catch (error) {
      setPageError(
        t('settings.localModel.loadFailed', {
          message: errorMessage(error),
        }),
      )
    } finally {
      setModelsLoading(false)
    }
  }, [actions, t])

  React.useEffect(() => {
    if (!initialized || state.dshModels.providers.length > 0) return
    void refreshModels()
    // Reload once after the first snapshot when the Host did not inline models.
  }, [initialized, state.dshModels.providers.length])

  React.useEffect(() => {
    if (!initialized || bridgeMode === 'none') return
    void loadConversations()
  }, [bridgeMode, initialized, loadConversations])

  const loadNodeAnalytics = React.useCallback(async (): Promise<void> => {
    const coworkerId = state.activeCoworkerId ?? state.coworkers[0]?.id ?? ''
    if (!coworkerId) {
      setNodeAnalytics(null)
      return
    }
    setNodeAnalyticsLoading(true)
    try {
      setNodeAnalytics(await actions.loadNodeAnalytics(coworkerId))
    } catch {
      setNodeAnalytics(null)
    } finally {
      setNodeAnalyticsLoading(false)
    }
  }, [actions, state.activeCoworkerId, state.coworkers])

  React.useEffect(() => {
    if (!initialized) return
    void loadNodeAnalytics()
  }, [initialized, loadNodeAnalytics])

  const pruneLocalCache = async (): Promise<void> => {
    if (cacheBusy) return
    setCacheBusy(true)
    setCacheError(null)
    try {
      await actions.pruneCache()
      await actions.refreshCacheStats()
    } catch (error) {
      setCacheError(errorMessage(error))
    } finally {
      setCacheBusy(false)
    }
  }

  const saveUserName = async (): Promise<void> => {
    if (userNameSaving) return
    setUserNameSaving(true)
    setPageError(null)
    try {
      await actions.setUserProfileName(userName, true)
      setUserNameSaved(true)
      setTimeout(() => setUserNameSaved(false), 2_000)
    } catch (error) {
      setPageError(t('settings.actionFailed', { message: errorMessage(error) }))
    } finally {
      setUserNameSaving(false)
    }
  }

  const restartGuideFromSettings = async (): Promise<void> => {
    if (guideBusy) return
    setGuideBusy(true)
    setPageError(null)
    try {
      await actions.restartGuide()
      setGuideNotice(t('settings.guide.restarted'))
    } catch (error) {
      setPageError(t('settings.actionFailed', { message: errorMessage(error) }))
    } finally {
      setGuideBusy(false)
    }
  }

  const toggleChecklistFromSettings = async (dismissed: boolean): Promise<void> => {
    if (guideBusy) return
    setGuideBusy(true)
    setPageError(null)
    try {
      await actions.setChecklistDismissed(dismissed)
      setGuideNotice(
        dismissed ? t('settings.guide.checklistSkipped') : t('settings.guide.checklistRestored'),
      )
    } catch (error) {
      setPageError(t('settings.actionFailed', { message: errorMessage(error) }))
    } finally {
      setGuideBusy(false)
    }
  }

  const markDirty = (): void => {
    setDirty(true)
    setStatus(null)
    setPageError(null)
    actions.clearSettingsSaved()
  }

  const updateDraft = (index: number, draft: DraftCoworker): void => {
    setDrafts((items) => items.map((item, itemIndex) => (itemIndex === index ? draft : item)))
    markDirty()
    setCardErrors((errors) => ({ ...errors, [draft.key]: '' }))
  }

  const addDraft = (mode: DraftCoworker['mode']): void => {
    const prefix = mode === 'local' ? 'local' : 'coworker'
    let index = 1
    while (drafts.some((draft) => draft.id === `${prefix}-${index}`)) index += 1
    setDrafts((items) => [
      ...items,
      newDraft(mode, index, t, presetIdsOf(state.capabilities.presets)),
    ])
    markDirty()
  }

  const removeDraft = (index: number): void => {
    const draft = drafts[index]
    if (draft) {
      const configured = state.coworkers.some(
        (coworker) => coworker.id === effectiveId(draft, index),
      )
      if (
        configured &&
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm(t('settings.removeConfirm', { name: draft.displayName || draft.id }))
      ) {
        return
      }
    }
    setDrafts((items) => items.filter((_, itemIndex) => itemIndex !== index))
    markDirty()
  }

  const buildConfig = (items: DraftCoworker[] = drafts): Record<string, unknown> => ({
    ...(state.config ?? {}),
    coworkers: items.map((draft, index) => ({
      id: effectiveId(draft, index),
      displayName: draft.displayName.trim() || effectiveId(draft, index),
      mode: draft.mode,
      baseUrl: draft.mode === 'local' ? '' : draft.baseUrl.trim(),
      enabled: draft.enabled,
      permissionsMode: draft.permissionsMode,
      approvalsReviewer: draft.approvalsReviewer,
      actorId: draft.actorId || 'standard',
      agentPreset: draft.agentPreset || 'standard',
      exposedActors: draft.exposedActors,
      autoStart: draft.autoStart,
      developmentMode: draft.developmentMode,
      ...(draft.dataDir.trim() ? { dataDir: draft.dataDir.trim() } : {}),
      ...(draft.mode === 'local' && validLocalPort(draft.localPort) !== null
        ? { localPort: validLocalPort(draft.localPort) }
        : {}),
      ...(draft.mode === 'local' && validLocalModel(draft.localModel)
        ? { localModel: draft.localModel.trim() }
        : {}),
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
      targetMode: bridgeTargetMode,
      ...(bridgeTargetMode === 'fixed' && bridgeSession.trim()
        ? { sessionId: bridgeSession.trim() }
        : {}),
    },
    notifications: { toast: toastEnabled, browser: browserEnabled },
  })

  const applyValidation = (): boolean => {
    const next: Record<string, string> = {}
    const seen = new Set<string>()
    drafts.forEach((draft, index) => {
      const id = effectiveId(draft, index)
      if (seen.has(id)) {
        next[draft.key] = t('settings.idDuplicate')
        return
      }
      seen.add(id)
      const issue = urlErrorForDraft(draft, t)
      if (issue) {
        next[draft.key] = issue
        return
      }
      if (
        draft.mode === 'local' &&
        draft.localPort.trim() !== '' &&
        validLocalPort(draft.localPort) === null
      ) {
        next[draft.key] = t('settings.localPortError')
      }
    })
    setCardErrors(next)
    const first = Object.values(next)[0]
    if (first) setPageError(first)
    return Object.keys(next).length === 0
  }

  const afterSave = (): void => {
    setDirty(false)
    setDrafts((items) =>
      items.map((item, index) => ({
        ...item,
        id: effectiveId(item, index),
        dirty: false,
        token: '',
        adminToken: '',
      })),
    )
  }

  const save = (): Promise<boolean> => {
    if (saveRun.current) return saveRun.current
    const run = (async (): Promise<boolean> => {
      setStatus(null)
      if (!applyValidation()) {
        setStatus('failed')
        return false
      }
      setBusyAction('__save__', 'save')
      const prepared = drafts.map((draft, index) => ({ ...draft, id: effectiveId(draft, index) }))
      setDrafts(prepared)
      try {
        const ok = await actions.saveSettings(buildConfig(prepared))
        setStatus(ok ? 'saved' : 'failed')
        if (ok) {
          afterSave()
          setPageError(null)
          return true
        }
        setPageError(actions.getSnapshot().error ?? t('settings.saveFailed'))
        return false
      } finally {
        setBusyAction('__save__', null)
      }
    })()
    saveRun.current = run.finally(() => {
      saveRun.current = null
    })
    return saveRun.current
  }

  const refresh = async (): Promise<void> => {
    if (
      dirty &&
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm(t('settings.refreshDiscard'))
    ) {
      return
    }
    setPageError(null)
    await actions.loadBaseline()
    const snap = actions.getSnapshot()
    if (!snap.ready) {
      setPageError(snap.error ?? t('settings.saveFailed'))
      return
    }
    seedFromSnapshot(snap)
    setInitialized(true)
  }

  const setBusyAction = (key: string, action: BusyAction | null): void => {
    setBusy((current) => {
      const next = { ...current }
      if (action) next[key] = action
      else delete next[key]
      return next
    })
  }

  const setCardError = (key: string, message: string): void => {
    setCardErrors((errors) => ({ ...errors, [key]: message }))
  }

  const failAction = (key: string, error: unknown): void => {
    const message = t('settings.actionFailed', { message: errorMessage(error) })
    setCardError(key, message)
    setPageError(message)
  }

  const targetOf = (draft: DraftCoworker): string => {
    const index = drafts.findIndex((item) => item.key === draft.key)
    return effectiveId(draft, index < 0 ? 0 : index)
  }

  const start = async (draft: DraftCoworker): Promise<void> => {
    const issue = urlErrorForDraft(draft, t)
    if (issue) {
      setCardError(draft.key, issue)
      return
    }
    setBusyAction(draft.key, draft.mode === 'local' ? 'start' : 'connect')
    setCardError(draft.key, '')
    setPageError(null)
    try {
      const id = targetOf(draft)
      const configured = state.coworkers.some((coworker) => coworker.id === id)
      if (!configured || dirty || draft.dirty) {
        const saved = await save()
        if (!saved) throw new Error(t('settings.saveFailed'))
      }
      if (draft.mode === 'local') await actions.startLocal(id)
      else await actions.connectCoworker(id)
    } catch (error) {
      failAction(draft.key, error)
    } finally {
      setBusyAction(draft.key, null)
    }
  }

  const stop = async (draft: DraftCoworker): Promise<void> => {
    setBusyAction(draft.key, draft.mode === 'local' ? 'stop' : 'disconnect')
    setCardError(draft.key, '')
    setPageError(null)
    try {
      const id = targetOf(draft)
      if (draft.mode === 'local') await actions.stopLocal(id)
      else await actions.disconnectCoworker(id)
    } catch (error) {
      failAction(draft.key, error)
    } finally {
      setBusyAction(draft.key, null)
    }
  }

  const diagnose = async (draft: DraftCoworker): Promise<void> => {
    setBusyAction(draft.key, 'diagnose')
    setCardError(draft.key, '')
    setPageError(null)
    try {
      const result = await actions.diagnoseCoworker(targetOf(draft))
      setDiagnoses((current) => ({
        ...current,
        [draft.key]: JSON.stringify(result, null, 2),
      }))
    } catch (error) {
      failAction(draft.key, error)
    } finally {
      setBusyAction(draft.key, null)
    }
  }

  const copyCredential = async (
    draft: DraftCoworker,
    kind: 'admin' | 'communication',
  ): Promise<void> => {
    setBusyAction(draft.key, 'copy')
    setCardError(draft.key, '')
    setPageError(null)
    try {
      const credentials = await actions.coworkerCredentials(targetOf(draft))
      const token = kind === 'admin' ? credentials.adminToken : credentials.communicationToken
      if (!token) {
        throw new Error(
          t(
            kind === 'admin'
              ? 'settings.adminTokenUnavailable'
              : 'settings.communicationTokenUnavailable',
          ),
        )
      }
      if (!(await copyText(token))) {
        throw new Error(t('settings.clipboardUnavailable'))
      }
      const setCopied = kind === 'admin' ? setCopiedAdmin : setCopiedComm
      setCopied((current) => ({ ...current, [draft.key]: true }))
      setTimeout(() => setCopied((current) => ({ ...current, [draft.key]: false })), 2_000)
    } catch (error) {
      failAction(draft.key, error)
    } finally {
      setBusyAction(draft.key, null)
    }
  }

  const toggleBrowser = async (next: boolean): Promise<void> => {
    if (next && typeof Notification !== 'undefined') {
      const permission = await Notification.requestPermission()
      setBrowserEnabled(permission === 'granted')
      markDirty()
      return
    }
    setBrowserEnabled(false)
    markDirty()
  }

  const sessionMatches = conversations.some(
    (conversation) => conversation.conversation_id === bridgeSession,
  )
  const sessionSelectValue = sessionMatches && !sessionManual ? bridgeSession : '__manual__'
  const showSessionInput = sessionManual || !sessionMatches
  const attentionCoworker =
    state.coworkers.find((coworker) => coworker.id === state.activeCoworkerId) ?? null
  const attentionDetail = state.activeCoworkerId
    ? (state.details[state.activeCoworkerId] ?? null)
    : null

  return React.createElement(
    'div',
    {
      className: 'cw-scroll',
      style: {
        padding: '18px 24px 28px',
        overflow: 'auto',
        color: colors.label,
        fontFamily: 'var(--dsw-font-family)',
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        maxWidth: 920,
        boxSizing: 'border-box',
        width: '100%',
        margin: '0 auto',
      },
    },
    React.createElement(
      'div',
      null,
      React.createElement(
        'div',
        { style: { fontSize: 16, fontWeight: 500, lineHeight: '24px' } },
        t('settings.title'),
      ),
      React.createElement(
        'div',
        {
          style: {
            fontSize: 12,
            lineHeight: '18px',
            color: colors.labelSecondary,
            marginTop: 2,
          },
        },
        t('settings.description'),
      ),
    ),
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: {
          display: 'flex',
          alignItems: 'flex-end',
          gap: 10,
          flexWrap: 'wrap',
        },
      },
      React.createElement(
        'div',
        { style: { flex: '1 1 220px', minWidth: 0 } },
        React.createElement(
          'div',
          { style: { fontSize: 14, fontWeight: 500, lineHeight: '20px' } },
          t('settings.userProfile'),
        ),
        React.createElement(
          'div',
          {
            style: {
              fontSize: 12,
              lineHeight: '18px',
              color: colors.labelSecondary,
              marginTop: 2,
            },
          },
          t('settings.userNameHint'),
        ),
      ),
      React.createElement(
        'div',
        { style: { flex: '0 1 260px', minWidth: 180 } },
        React.createElement(
          Field,
          { label: t('settings.userName') },
          React.createElement(TextInput, {
            value: userName,
            placeholder: t('settings.userNamePlaceholder'),
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
              setUserName(event.target.value)
              setUserNameSaved(false)
            },
            onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void saveUserName()
              }
            },
          }),
        ),
      ),
      React.createElement(
        Button,
        {
          small: true,
          primary: true,
          disabled: userNameSaving,
          onClick: () => void saveUserName(),
        },
        userNameSaving ? t('settings.saving') : t('settings.save'),
      ),
      userNameSaved
        ? React.createElement(Badge, { tone: 'success' }, t('settings.userNameSaved'))
        : null,
    ),
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        },
      },
      React.createElement(
        'div',
        { style: { flex: '1 1 240px', minWidth: 0 } },
        React.createElement(
          'div',
          {
            style: {
              fontSize: 14,
              fontWeight: 500,
              lineHeight: '20px',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            },
          },
          React.createElement(GuideIcon, { size: 15 }),
          t('settings.guide.title'),
        ),
        React.createElement(
          'div',
          {
            style: {
              fontSize: 12,
              lineHeight: '18px',
              color: colors.labelSecondary,
              marginTop: 2,
            },
          },
          t('settings.guide.desc'),
        ),
      ),
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        React.createElement(
          Button,
          {
            small: true,
            variant: 'outline',
            icon: React.createElement(GuideIcon, { size: 14 }),
            disabled: guideBusy,
            onClick: () => {
              actions.setView('guide')
              setGuideNotice(t('settings.guide.opened'))
            },
          },
          t('settings.guide.open'),
        ),
        React.createElement(
          Button,
          {
            small: true,
            primary: true,
            icon: React.createElement(IconRefreshOutlineRegular, { size: 14 }),
            disabled: guideBusy,
            onClick: () => void restartGuideFromSettings(),
          },
          t('settings.guide.restart'),
        ),
        React.createElement(
          Button,
          {
            small: true,
            variant: 'ghost',
            disabled: guideBusy,
            onClick: () =>
              void toggleChecklistFromSettings(state.userProfile.checklistDismissed !== true),
          },
          state.userProfile.checklistDismissed === true
            ? t('guide.checklist.restore')
            : t('guide.checklist.skip'),
        ),
        guideNotice ? React.createElement(Badge, { tone: 'success' }, guideNotice) : null,
      ),
    ),
    React.createElement(ErrorBanner, {
      message: pageError ?? state.error,
      onRetry: () => {
        setPageError(null)
        void actions.loadBaseline()
      },
      retryLabel: t('common.retry'),
    }),
    state.settingsSaved
      ? React.createElement(
          'div',
          {
            style: {
              background: 'var(--dsw-alias-state-success-tertiary, rgba(45, 164, 78, 0.1))',
              border: `0.5px solid ${colors.success}`,
              color: colors.success,
              borderRadius: 8,
              padding: '6px 10px',
              fontSize: 12,
            },
          },
          `${t('settings.saved')} ${t('settings.savedHint')}`,
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      React.createElement(
        'strong',
        { style: { fontSize: 16, fontWeight: 500, flex: 1 } },
        t('settings.list'),
      ),
      dirty ? React.createElement(Badge, { tone: 'warning' }, t('settings.unsaved')) : null,
      React.createElement(
        Button,
        {
          small: true,
          primary: true,
          icon: React.createElement(IconPlusOutlineRegular, { size: 14 }),
          disabled: !initialized || saving,
          onClick: () => addDraft('direct'),
        },
        t('settings.addRemote'),
      ),
      React.createElement(
        Button,
        {
          small: true,
          icon: React.createElement(IconPlusOutlineRegular, { size: 14 }),
          disabled: !initialized || saving,
          onClick: () => addDraft('local'),
        },
        t('settings.addLocal'),
      ),
    ),
    !initialized
      ? React.createElement(EmptyState, null, t('common.loading'))
      : drafts.length === 0
        ? React.createElement(EmptyState, null, t('settings.empty'))
        : drafts.map((draft, index) =>
            React.createElement(CoworkerEditor, {
              key: draft.key,
              t,
              draft,
              index,
              configured: state.coworkers.find(
                (coworker) => coworker.id === effectiveId(draft, index),
              ),
              presets: state.capabilities.presets,
              dshModels: state.dshModels,
              modelsLoading,
              busy: busy[draft.key],
              cardError: cardErrors[draft.key] || undefined,
              diagnosis: diagnoses[draft.key],
              copiedAdmin: copiedAdmin[draft.key] === true,
              copiedComm: copiedComm[draft.key] === true,
              locked: saving || busy[draft.key] !== undefined,
              onChange: (next) => updateDraft(index, next),
              onRemove: () => removeDraft(index),
              onStart: () => void start(draft),
              onStop: () => void stop(draft),
              onDiagnose: () => void diagnose(draft),
              onCopyAdmin: () => void copyCredential(draft, 'admin'),
              onCopyComm: () => void copyCredential(draft, 'communication'),
              onRefreshModels: () => void refreshModels(),
            }),
          ),
    React.createElement(PeerNetworkSettings, { t, state, actions }),
    React.createElement(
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
        { style: { fontSize: 16, fontWeight: 500 } },
        t('settings.agentAccess'),
      ),
      React.createElement(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
        React.createElement(
          Field,
          {
            label: t('settings.presets'),
            hint: `${state.capabilities.presets.map((preset) => String(preset['id'])).join(', ') || '—'} · ${t('common.none')} = all`,
          },
          React.createElement(TextInput, {
            value: exposePresets,
            placeholder: 'standard, cordis',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
              setExposePresets(event.target.value)
              markDirty()
            },
          }),
        ),
        React.createElement(
          Field,
          {
            label: t('settings.subagents'),
            hint: state.capabilities.subagents.join(', ') || '—',
          },
          React.createElement(TextInput, {
            value: exposeSubagents,
            placeholder: 'codex, claude-code',
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
              setExposeSubagents(event.target.value)
              markDirty()
            },
          }),
        ),
      ),
      React.createElement(SwitchRow, {
        label: t('settings.allow'),
        checked: allowLocalAgents,
        onChange: (next) => {
          setAllowLocalAgents(next)
          markDirty()
        },
        bordered: false,
      }),
    ),
    React.createElement(
      CollapsibleSection,
      {
        title: t('settings.proactiveBridge'),
        description: t('settings.proactiveBridgeHint'),
        icon: React.createElement(IconSendOutlineRegular, { size: 16 }),
      },
      React.createElement(
        Field,
        { label: t('settings.proactiveMode') },
        React.createElement(Select, {
          value: bridgeMode,
          ariaLabel: t('settings.proactiveMode'),
          onChange: (value) => {
            setBridgeMode(value as 'none' | 'followup' | 'notice')
            markDirty()
          },
          options: [
            { value: 'none', label: t('settings.proactiveMode.none') },
            { value: 'notice', label: t('settings.proactiveMode.notice') },
            { value: 'followup', label: t('settings.proactiveMode.followup') },
          ],
        }),
      ),
      bridgeMode === 'none'
        ? null
        : React.createElement(
            React.Fragment,
            null,
            React.createElement(
              Field,
              {
                label: t('settings.proactiveTargetMode'),
                hint: t('settings.proactiveTargetModeHint'),
              },
              React.createElement(Select, {
                value: bridgeTargetMode,
                ariaLabel: t('settings.proactiveTargetMode'),
                onChange: (value) => {
                  setBridgeTargetMode(value as BridgeTargetMode)
                  markDirty()
                },
                options: [
                  {
                    value: 'coworker',
                    label: t('settings.proactiveTargetMode.coworker'),
                  },
                  { value: 'latest', label: t('settings.proactiveTargetMode.latest') },
                  { value: 'new', label: t('settings.proactiveTargetMode.new') },
                  { value: 'fixed', label: t('settings.proactiveTargetMode.fixed') },
                ],
              }),
            ),
            bridgeTargetMode === 'fixed'
              ? React.createElement(
                  Field,
                  {
                    label: t('settings.proactiveSession'),
                    hint: t('settings.proactiveSessionHint'),
                  },
                  React.createElement(Select, {
                    value: sessionSelectValue,
                    ariaLabel: t('settings.proactiveSession'),
                    onChange: (value) => {
                      if (value === '__manual__') {
                        setSessionManual(true)
                        setBridgeSession('')
                        markDirty()
                        return
                      }
                      setSessionManual(false)
                      setBridgeSession(value)
                      markDirty()
                    },
                    options: [
                      ...conversations.map((conversation) => ({
                        value: conversation.conversation_id,
                        label: `${conversation.title}${
                          conversation.live === true ? ` · ${t('status.online')}` : ''
                        }`,
                      })),
                      { value: '__manual__', label: t('settings.proactiveSessionManual') },
                    ],
                  }),
                  showSessionInput
                    ? React.createElement(TextInput, {
                        value: bridgeSession,
                        placeholder: t('settings.proactiveSessionPlaceholder'),
                        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                          setSessionManual(true)
                          setBridgeSession(event.target.value)
                          markDirty()
                        },
                      })
                    : null,
                  conversationError
                    ? React.createElement(
                        Hint,
                        { tone: 'warning' },
                        `${t('settings.proactiveSessionLoadFailed')}: ${conversationError}`,
                      )
                    : null,
                  React.createElement(
                    Button,
                    {
                      small: true,
                      icon: React.createElement(IconRefreshOutlineRegular, { size: 14 }),
                      onClick: () => void loadConversations(),
                    },
                    t('settings.proactiveSessionRefresh'),
                  ),
                )
              : null,
          ),
    ),
    React.createElement(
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
        { style: { fontSize: 16, fontWeight: 500 } },
        t('settings.notifications'),
      ),
      React.createElement(SwitchRow, {
        label: t('settings.toastNotifications'),
        checked: toastEnabled,
        onChange: (next) => {
          setToastEnabled(next)
          markDirty()
        },
        bordered: false,
      }),
      React.createElement(SwitchRow, {
        label: t('settings.browserNotifications'),
        checked: browserEnabled,
        onChange: (next) => {
          void toggleBrowser(next)
        },
        bordered: false,
      }),
    ),
    React.createElement(
      CollapsibleSection,
      {
        variant: 'row',
        title: t('settings.nodeCache'),
        description: t('settings.nodeCacheHint'),
        icon: React.createElement(IconInspectOutlineRegular, { size: 16 }),
      },
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 12,
            lineHeight: 1.55,
            color: colors.labelSecondary,
          },
        },
        nodeAnalyticsLoading
          ? React.createElement('div', null, t('common.loading'))
          : nodeAnalytics
            ? React.createElement(
                React.Fragment,
                null,
                React.createElement(
                  'div',
                  { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
                  React.createElement(
                    'span',
                    null,
                    `${t('settings.nodeTokens')}: ${(nodeAnalytics.token_usage?.prompt_tokens ?? 0) + (nodeAnalytics.token_usage?.completion_tokens ?? 0)}`,
                  ),
                  React.createElement(
                    'span',
                    null,
                    `${t('settings.nodeCalls')}: ${nodeAnalytics.token_usage?.call_count ?? 0}`,
                  ),
                  React.createElement(
                    'span',
                    null,
                    `${t('settings.nodeWindow')}: ${nodeAnalytics.days ?? 14}`,
                  ),
                ),
                nodeAnalytics.by_owner && nodeAnalytics.by_owner.length > 0
                  ? React.createElement(
                      'div',
                      null,
                      React.createElement(
                        'div',
                        { style: { fontWeight: 600, color: colors.label } },
                        t('settings.nodeByOwner'),
                      ),
                      nodeAnalytics.by_owner
                        .slice(0, 5)
                        .map((entry) =>
                          React.createElement(
                            'div',
                            { key: entry.owner_id },
                            `${entry.owner_id} · ${entry.prompt_tokens + entry.completion_tokens} tokens · ${entry.call_count}`,
                          ),
                        ),
                    )
                  : null,
                nodeAnalytics.by_channel && nodeAnalytics.by_channel.length > 0
                  ? React.createElement(
                      'div',
                      null,
                      React.createElement(
                        'div',
                        { style: { fontWeight: 600, color: colors.label } },
                        t('settings.nodeByChannel'),
                      ),
                      nodeAnalytics.by_channel
                        .slice(0, 5)
                        .map((entry) =>
                          React.createElement(
                            'div',
                            { key: entry.channel_key },
                            `${entry.channel_key} · ${entry.prompt_tokens + entry.completion_tokens} tokens`,
                          ),
                        ),
                    )
                  : null,
                nodeAnalytics.attention_routes && nodeAnalytics.attention_routes.length > 0
                  ? React.createElement(
                      'div',
                      null,
                      React.createElement(
                        'div',
                        { style: { fontWeight: 600, color: colors.label } },
                        t('settings.nodeAttentionRoutes'),
                      ),
                      nodeAnalytics.attention_routes
                        .slice(0, 5)
                        .map((entry) =>
                          React.createElement(
                            'div',
                            { key: entry.route },
                            `${entry.route} · ${entry.count}`,
                          ),
                        ),
                    )
                  : null,
              )
            : React.createElement('div', null, t('settings.nodeAnalyticsUnavailable')),
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              paddingTop: 8,
              borderTop: `0.5px solid ${colors.border}`,
            },
          },
          React.createElement(
            'div',
            { style: { fontWeight: 600, color: colors.label } },
            t('settings.localCache'),
          ),
          React.createElement(
            'div',
            null,
            t('settings.cacheStats', {
              count: state.cacheStats.fileCount,
              size: formatCacheBytes(state.cacheStats.totalBytes),
            }),
          ),
          React.createElement(
            Button,
            {
              small: true,
              disabled: cacheBusy,
              icon: React.createElement(IconTrashOutlineRegular, { size: 13 }),
              onClick: () => void pruneLocalCache(),
            },
            cacheBusy ? t('settings.saving') : t('settings.pruneCache'),
          ),
          cacheError
            ? React.createElement(
                'div',
                { role: 'alert', style: { color: colors.danger } },
                cacheError,
              )
            : null,
        ),
      ),
    ),
    React.createElement(
      CollapsibleSection,
      {
        title: t('settings.attentionSection'),
        description: t('settings.attentionHint'),
        icon: React.createElement(IconShieldOutlineRegular, { size: 16 }),
      },
      state.coworkers.length > 1
        ? React.createElement(
            Field,
            { label: t('settings.attentionTeammate') },
            React.createElement(Select, {
              value: state.activeCoworkerId ?? '',
              ariaLabel: t('settings.attentionTeammate'),
              onChange: (value) => actions.selectCoworker(value),
              options: state.coworkers.map((coworker) => ({
                value: coworker.id,
                label: coworker.displayName,
              })),
            }),
          )
        : null,
      attentionCoworker
        ? React.createElement(AttentionPanel, {
            t,
            coworker: attentionCoworker,
            detail: attentionDetail,
            actions,
          })
        : React.createElement(EmptyState, null, t('settings.attentionEmpty')),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      React.createElement(
        Button,
        {
          primary: true,
          icon: React.createElement(IconCheckOutlineRegular, { size: 14 }),
          disabled: saving,
          onClick: () => void save(),
        },
        saving ? t('settings.saving') : t('settings.save'),
      ),
      React.createElement(
        Button,
        {
          icon: React.createElement(IconRefreshOutlineRegular, { size: 14 }),
          disabled: busyAny,
          onClick: () => void refresh(),
        },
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
