import type { PluginHostContext } from '@coworker/plugin-sdk'
import {
  WEB_API_SERVICE,
  WEB_CONFIG_SERVICE,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  formatChannelMetrics,
  useChannelHealth,
  usePluginI18n,
  useWebConfig,
  type WebConfigPatchPayload,
} from '@coworker/web-contracts'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import {
  ChannelStatusCard,
  Dialog,
  NoticeBanner,
  SettingsOverrideStrip,
  SettingsPage,
  StickyActionBar,
  useConfirm,
} from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  Switch,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import {
  CircleCheckBig,
  MessagesSquare,
  QrCode,
  RefreshCw,
  Save,
  Trash2,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styles from './weixin.module.css'

export const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'

const MANAGEMENT_PATH = '/api/admin/channels/weixin/management'
const PAIRING_POLL_MS = 900
const PAIRING_START_POLL_MS = 200
const WEIXIN_FIELDS = [
  'enabled',
  'max_download_mb',
  'max_upload_mb',
  'upload_timeout_seconds',
] as const

const FIELD_LABEL_KEYS: Record<string, string> = {
  enabled: 'action.enable',
  max_download_mb: 'field.max_download_mb.label',
  max_upload_mb: 'field.max_upload_mb.label',
  upload_timeout_seconds: 'field.upload_timeout_seconds.label',
}

interface PairingPresentation {
  readonly titleKey: string
  readonly detailKey: string
  readonly terminal?: boolean
  readonly failed?: boolean
}

const PAIRING_MAP: Record<string, PairingPresentation> = {
  scaned: { titleKey: 'pairing.scaned.title', detailKey: 'pairing.scaned.detail' },
  need_verifycode: {
    titleKey: 'pairing.need_verifycode.title',
    detailKey: 'pairing.need_verifycode.detail',
  },
  confirmed: {
    titleKey: 'pairing.confirmed.title',
    detailKey: 'pairing.confirmed.detail',
    terminal: true,
  },
  expired: {
    titleKey: 'pairing.expired.title',
    detailKey: 'pairing.expired.detail',
    terminal: true,
    failed: true,
  },
  verify_code_blocked: {
    titleKey: 'pairing.verify_code_blocked.title',
    detailKey: 'pairing.verify_code_blocked.detail',
    terminal: true,
    failed: true,
  },
  binded_redirect: {
    titleKey: 'pairing.binded_redirect.title',
    detailKey: 'pairing.binded_redirect.detail',
    terminal: true,
    failed: true,
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readSection(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const section = config.weixin
  return isRecord(section) ? section : {}
}

function pickDraft(section: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of WEIXIN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(section, key)) {
      out[key] = section[key]
    }
  }
  return out
}

function diffFields(
  baseline: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {}
  for (const key of WEIXIN_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(draft, key)) continue
    if (JSON.stringify(baseline[key]) !== JSON.stringify(draft[key])) {
      diff[key] = draft[key]
    }
  }
  return diff
}

function formatPatchMessage(
  result: unknown,
  t: (key: string, values?: Readonly<Record<string, string | number>>) => string,
): string {
  const rec = isRecord(result) ? result : {}
  const hot = Array.isArray(rec.applied_now) ? rec.applied_now.length : 0
  const restart = Array.isArray(rec.requires_restart) ? rec.requires_restart.length : 0
  if (hot && restart) return t('notice.saved_mixed', { hot, restart })
  if (hot) return t('notice.saved_hot', { count: hot })
  if (restart) return t('notice.saved_restart', { count: restart })
  return t('notice.no_changes')
}

export function WeixinSummaryCard({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, WEIXIN_PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  const health = useChannelHealth(ctx, 'weixin')
  const snapshot = useWebConfig(ctx)
  if (health) {
    // Real runtime state (running manager health, connection metrics) from the
    // server snapshot + SSE stream — no more config-derived placeholder status.
    return (
      <ChannelStatusCard
        title={t('card.title')}
        health={health.state}
        healthLabel={ctx.services
          .require(WEB_I18N_SERVICE)
          .t('common', `channel_health_${health.state}`)}
        summary={health.summary ?? health.error}
        detail={formatChannelMetrics(health)}
        testId="weixin"
      />
    )
  }
  const section = readSection(snapshot.config)
  const enabled = section.enabled === true
  return (
    <article className={styles.summaryCard} data-cw-channel-card="weixin">
      <header className={styles.summaryHeader}>
        <b className={styles.summaryTitle}>{t('card.title')}</b>
        <Tag shape="pill" tone={enabled ? 'warning' : 'neutral'} dot>
          {t(enabled ? 'card.status.pending' : 'card.status.disabled')}
        </Tag>
      </header>
      <small className={styles.summaryHint}>
        {t(enabled ? 'card.hint.enabled' : 'card.hint.disabled')}
      </small>
    </article>
  )
}

export function WeixinBootstrapStep({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, WEIXIN_PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  return (
    <div className={styles.bootstrapCard} data-cw-bootstrap-step="weixin">
      <p className={styles.bootstrapBody}>{t('bootstrap.body')}</p>
    </div>
  )
}

export function WeixinSettingsPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, WEIXIN_PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  const configSnapshot = useWebConfig(ctx)
  const webConfig = useMemo(() => ctx.services.require(WEB_CONFIG_SERVICE), [ctx])
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const router = useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx])
  const notify = useToast()
  const confirmRequest = useConfirm()
  const { guards: guardComposition } = useCompositionGuard()

  const serverSection = useMemo(() => readSection(configSnapshot.config), [configSnapshot.config])
  const serverJson = useMemo(() => JSON.stringify(serverSection), [serverSection])
  const [draft, setDraft] = useState<Record<string, unknown>>(() => pickDraft(serverSection))
  const [syncedJson, setSyncedJson] = useState(serverJson)
  const [clearOverridePaths, setClearOverridePaths] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const [connections, setConnections] = useState<Record<string, unknown>[]>([])
  const [qrImage, setQrImage] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [loginStatus, setLoginStatus] = useState('')
  const [loginError, setLoginError] = useState('')
  const [managementError, setManagementError] = useState('')
  const [verifyCode, setVerifyCode] = useState('')
  const [starting, setStarting] = useState(false)
  const [pairingOpen, setPairingOpen] = useState(false)

  const pollTimerRef = useRef<number | null>(null)
  const pairingOpenRef = useRef(false)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

  const fieldDiff = useMemo(() => diffFields(serverSection, draft), [serverSection, draft])
  const isDirty = Object.keys(fieldDiff).length > 0 || clearOverridePaths.size > 0
  const isDirtyRef = useRef(isDirty)
  useEffect(() => {
    isDirtyRef.current = isDirty
  }, [isDirty])

  useEffect(() => {
    if (!configSnapshot.loaded) void webConfig.refresh()
  }, [configSnapshot.loaded, webConfig])

  useEffect(() => {
    if (serverJson === syncedJson || isDirtyRef.current) return
    setDraft(pickDraft(serverSection))
    setSyncedJson(serverJson)
  }, [serverSection, serverJson, syncedJson])

  useEffect(() => {
    const dispose = router.registerDirtyGuard('weixin', () => isDirtyRef.current)
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      void dispose()
    }
  }, [router])

  const loadConnections = useCallback(async () => {
    try {
      const result = await webApi.request<{ connections?: unknown }>(MANAGEMENT_PATH, {
        ...(abortRef.current ? { signal: abortRef.current.signal } : {}),
      })
      if (!mountedRef.current) return
      setConnections(
        Array.isArray(result.connections) ? (result.connections as Record<string, unknown>[]) : [],
      )
      setManagementError('')
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof DOMException && error.name === 'AbortError') return
      setManagementError(error instanceof Error ? error.message : tRef.current('error.load_status'))
    }
  }, [webApi])

  const readPairing = useCallback(async () => {
    if (!mountedRef.current || !pairingOpenRef.current) return
    try {
      const result = await webApi.request<{ pairing?: Record<string, unknown> }>(MANAGEMENT_PATH, {
        ...(abortRef.current ? { signal: abortRef.current.signal } : {}),
      })
      if (!mountedRef.current || !pairingOpenRef.current) return
      const session = result.pairing
      if (!session) return
      const status = typeof session.status === 'string' ? session.status : 'wait'
      setSessionId(typeof session.session_id === 'string' ? session.session_id : '')
      setLoginStatus(status)
      const presentation = PAIRING_MAP[status]
      if (presentation?.failed) setQrImage('')
      else if (typeof session.qrcode_data_url === 'string' && session.qrcode_data_url) {
        setQrImage(session.qrcode_data_url)
      }
      if (status === 'confirmed') {
        setQrImage('')
        setVerifyCode('')
        await loadConnections()
        if (mountedRef.current && pairingOpenRef.current) {
          pairingOpenRef.current = false
          setPairingOpen(false)
          notify({ message: tRef.current('pairing.connected_toast') })
        }
        return
      }
      if (!presentation?.terminal && mountedRef.current && pairingOpenRef.current) {
        pollTimerRef.current = window.setTimeout(() => void readPairing(), PAIRING_POLL_MS)
      }
    } catch (error) {
      if (!mountedRef.current || !pairingOpenRef.current) return
      if (error instanceof DOMException && error.name === 'AbortError') return
      setLoginError(error instanceof Error ? error.message : tRef.current('error.load_status'))
    }
  }, [loadConnections, notify, webApi])

  // Clear polling timers and abort in-flight requests cleanly on unmount/disable.
  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    abortRef.current = controller
    void loadConnections()
    return () => {
      mountedRef.current = false
      pairingOpenRef.current = false
      controller.abort()
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [loadConnections])

  const change = (key: string, nextValue: unknown) => {
    setDraft((current) => ({ ...current, [key]: nextValue }))
    setNotice(null)
  }

  const handleDiscard = () => {
    setDraft(pickDraft(serverSection))
    setClearOverridePaths(new Set())
    setNotice(null)
  }

  const saveConfig = async (): Promise<boolean> => {
    if (saving) return false
    if (!isDirty) return true
    const payload: WebConfigPatchPayload = {
      changes: Object.keys(fieldDiff).length > 0 ? { weixin: fieldDiff } : {},
      ...(clearOverridePaths.size > 0 ? { clear_overrides: [...clearOverridePaths] } : {}),
    }
    setSaving(true)
    setNotice(null)
    try {
      const result = webConfig.patch
        ? await webConfig.patch(payload)
        : await (async () => {
            const res = await webApi.request('/api/admin/config', {
              method: 'PATCH',
              body: JSON.stringify(payload),
            })
            await webConfig.refresh()
            return res
          })()
      const freshSection = readSection(webConfig.getSnapshot().config)
      setDraft(pickDraft(freshSection))
      setSyncedJson(JSON.stringify(freshSection))
      setClearOverridePaths(new Set())
      setNotice({ kind: 'success', text: formatPatchMessage(result, t) })
      return true
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('error.save_failed'),
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  const startLogin = async () => {
    if (!draft.enabled) return
    setStarting(true)
    setLoginError('')
    setVerifyCode('')
    try {
      if (isDirty && !(await saveConfig())) return
      if (!mountedRef.current) return
      pairingOpenRef.current = true
      setPairingOpen(true)
      setLoginStatus('wait')
      const result = await webApi.request<Record<string, unknown>>(
        `${MANAGEMENT_PATH}/start_pairing`,
        {
          method: 'POST',
          body: '{}',
          ...(abortRef.current ? { signal: abortRef.current.signal } : {}),
        },
      )
      if (!mountedRef.current || !pairingOpenRef.current) return
      setQrImage(typeof result.qrcode_data_url === 'string' ? result.qrcode_data_url : '')
      setSessionId(typeof result.session_id === 'string' ? result.session_id : '')
      setLoginStatus(typeof result.status === 'string' ? result.status : 'wait')
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = window.setTimeout(() => void readPairing(), PAIRING_START_POLL_MS)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      if (mountedRef.current && pairingOpenRef.current) {
        setLoginError(error instanceof Error ? error.message : t('error.start_pairing'))
      }
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  const submitVerifyCode = async () => {
    if (!verifyCode.trim()) return
    try {
      await webApi.request(`${MANAGEMENT_PATH}/verify_pairing`, {
        method: 'POST',
        body: JSON.stringify({ session_id: sessionId, verify_code: verifyCode.trim() }),
      })
      void readPairing()
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : t('error.load_status'))
    }
  }

  const updateConnection = async (botInstanceId: string, patch: Record<string, unknown>) => {
    try {
      setManagementError('')
      await webApi.request(`${MANAGEMENT_PATH}/update_connection`, {
        method: 'POST',
        body: JSON.stringify({ bot_instance_id: botInstanceId, ...patch }),
      })
      await loadConnections()
    } catch (error) {
      setManagementError(error instanceof Error ? error.message : t('error.update_connection'))
    }
  }

  const removeConnection = (connection: Record<string, unknown>) => {
    const id = String(connection.bot_instance_id ?? '')
    const name = String(connection.display_name || id)
    void (async () => {
      const ok = await confirmRequest({
        title: t('confirm.remove', { name }),
        tone: 'danger',
        confirmLabel: t('action.remove'),
      })
      if (!ok) return
      try {
        setManagementError('')
        await webApi.request(`${MANAGEMENT_PATH}/remove_connection`, {
          method: 'POST',
          body: JSON.stringify({ bot_instance_id: id, confirm: true }),
        })
        await loadConnections()
      } catch (error) {
        setManagementError(error instanceof Error ? error.message : t('error.remove_connection'))
      }
    })()
  }

  const closePairing = () => {
    pairingOpenRef.current = false
    setPairingOpen(false)
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
    setLoginStatus('')
    setQrImage('')
    setLoginError('')
    setVerifyCode('')
  }

  const overrideItems = useMemo(
    () =>
      (configSnapshot.overriddenFields ?? [])
        .filter((dotPath) => dotPath.startsWith('weixin.'))
        .map((dotPath) => {
          const key = dotPath.slice('weixin.'.length)
          return {
            path: dotPath,
            label: FIELD_LABEL_KEYS[key] ? t(FIELD_LABEL_KEYS[key]!) : key,
            pending: clearOverridePaths.has(dotPath),
          }
        }),
    [configSnapshot.overriddenFields, clearOverridePaths, t],
  )

  const toggleOverride = (dotPath: string) => {
    setClearOverridePaths((current) => {
      const next = new Set(current)
      if (next.has(dotPath)) next.delete(dotPath)
      else next.add(dotPath)
      return next
    })
    setNotice(null)
  }

  const presentation = PAIRING_MAP[loginStatus] ?? {
    titleKey: 'pairing.default.title',
    detailKey: 'pairing.default.detail',
  }
  const enabled = draft.enabled === true
  const overviewClass = [
    styles.overview,
    enabled ? (connections.length ? '' : styles.overviewWarning) : styles.overviewDisabled,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <SettingsPage data-cw-plugin-panel={WEIXIN_PLUGIN_ID}>
      {configSnapshot.pendingRestart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          {t('warning.pending_restart')}
        </NoticeBanner>
      )}
      <section className={styles.panelCard}>
        <header className={styles.panelHeader}>
          <h2 className={styles.panelTitle}>{t('panel.title')}</h2>
          <p className={styles.panelNote}>{t('panel.note')}</p>
        </header>
        {overrideItems.length > 0 && (
          <SettingsOverrideStrip
            items={overrideItems}
            title={t('override.title', { count: overrideItems.length })}
            restoreAllLabel={t('override.restore_all')}
            undoAllLabel={t('override.undo_all')}
            restoreItemLabel={(label) => t('override.restore_item', { label })}
            pendingItemLabel={(label) => t('override.pending_item', { label })}
            onToggle={toggleOverride}
            onToggleAll={() => {
              const allPending = overrideItems.every((item) => item.pending)
              setClearOverridePaths((current) => {
                const next = new Set(current)
                for (const item of overrideItems) {
                  if (allPending) next.delete(item.path)
                  else next.add(item.path)
                }
                return next
              })
              setNotice(null)
            }}
          />
        )}
        <div className={styles.settings}>
          <section className={overviewClass}>
            <div className={styles.overviewMeta}>
              <MessagesSquare size={20} />
              <b className={styles.overviewTitle}>
                {enabled
                  ? connections.length
                    ? t('overview.connected', { count: connections.length })
                    : t('overview.waiting')
                  : t('overview.disabled')}
              </b>
            </div>
            <Switch checked={enabled} onChange={(event) => change('enabled', event.target.checked)}>
              {t('action.enable')}
            </Switch>
            <Button
              variant="primary"
              size="sm"
              disabled={starting || saving || !enabled}
              onClick={() => void startLogin()}
            >
              <QrCode size={15} />
              {t(
                starting || saving
                  ? 'action.preparing'
                  : !enabled
                    ? 'action.enable_first'
                    : connections.length
                      ? 'action.add_connection'
                      : 'action.scan',
              )}
            </Button>
          </section>

          {pairingOpen && (
            <Dialog
              size="sm"
              title={t('action.scan')}
              closeLabel={t('action.close')}
              onDismiss={closePairing}
            >
              <div
                className={[
                  styles.pairing,
                  loginStatus === 'confirmed'
                    ? styles.pairingConfirmed
                    : presentation.failed || loginError
                      ? styles.pairingFailed
                      : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div
                  className={[
                    styles.qrStage,
                    loginStatus === 'confirmed'
                      ? styles.qrStageConfirmed
                      : presentation.failed || loginError
                        ? styles.qrStageFailed
                        : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {qrImage ? (
                    <img className={styles.qrImage} src={qrImage} alt={t('pairing.qr_alt')} />
                  ) : loginStatus === 'confirmed' ? (
                    <CircleCheckBig size={31} />
                  ) : (
                    <TriangleAlert size={28} />
                  )}
                </div>
                <div className={styles.pairingCopy}>
                  <span className={styles.pairingEyebrow}>{t('pairing.status_label')}</span>
                  <h3 className={styles.pairingHeading}>{t(presentation.titleKey)}</h3>
                  <p className={styles.pairingDetail}>{loginError || t(presentation.detailKey)}</p>
                  {loginStatus === 'need_verifycode' && (
                    <div className={styles.verifyRow}>
                      <Input
                        autoFocus
                        value={verifyCode}
                        onChange={(event) => setVerifyCode(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !guardComposition(event.nativeEvent)) {
                            void submitVerifyCode()
                          }
                        }}
                        placeholder={t('pairing.verify_placeholder')}
                      />
                      <Button variant="primary" size="sm" onClick={() => void submitVerifyCode()}>
                        {t('action.continue')}
                      </Button>
                    </div>
                  )}
                  {loginStatus !== 'confirmed' && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!enabled || starting || saving}
                      onClick={() => void startLogin()}
                    >
                      <RefreshCw size={13} />
                      {t(qrImage ? 'action.refresh_qr' : 'action.regen_qr')}
                    </Button>
                  )}
                </div>
              </div>
            </Dialog>
          )}

          {managementError && (
            <NoticeBanner tone="danger" role="alert">
              {managementError}
            </NoticeBanner>
          )}

          <section className={styles.limits}>
            <Field label={t('field.max_download_mb.label')} hint={t('field.max_download_mb.hint')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  aria-label={t('field.max_download_mb.label')}
                  value={Number(draft.max_download_mb ?? 200)}
                  onChange={(event) => change('max_download_mb', Number(event.target.value))}
                />
              )}
            </Field>
            <Field label={t('field.max_upload_mb.label')} hint={t('field.max_upload_mb.hint')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  aria-label={t('field.max_upload_mb.label')}
                  value={Number(draft.max_upload_mb ?? 200)}
                  onChange={(event) => change('max_upload_mb', Number(event.target.value))}
                />
              )}
            </Field>
            <Field
              label={t('field.upload_timeout_seconds.label')}
              hint={t('field.upload_timeout_seconds.hint')}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={3600}
                  step={1}
                  aria-label={t('field.upload_timeout_seconds.label')}
                  value={Number(draft.upload_timeout_seconds ?? 300)}
                  onChange={(event) => change('upload_timeout_seconds', Number(event.target.value))}
                />
              )}
            </Field>
          </section>

          <div className={styles.accountList}>
            {connections.length ? (
              connections.map((connection) => {
                const id = String(connection.bot_instance_id ?? '')
                const displayName = String(connection.display_name ?? '')
                const weixinUserId =
                  typeof connection.weixin_user_id === 'string' ? connection.weixin_user_id : ''
                return (
                  <article className={styles.accountCard} key={id}>
                    <div className={styles.accountMark}>
                      <UserRound size={18} />
                    </div>
                    <div className={styles.accountCopy}>
                      <Input
                        aria-label={t('field.display_name.label')}
                        defaultValue={displayName}
                        onBlur={(event) => {
                          if (event.target.value !== displayName) {
                            void updateConnection(id, { display_name: event.target.value })
                          }
                        }}
                        placeholder={t('field.display_name.placeholder')}
                      />
                      <code className={styles.accountId}>{id}</code>
                      <small className={styles.accountMeta}>
                        {weixinUserId
                          ? t('account.weixin_user_id', { id: weixinUserId })
                          : t('account.weixin_user_missing')}
                      </small>
                    </div>
                    <Switch
                      checked={connection.enabled !== false}
                      onChange={(event) =>
                        void updateConnection(id, { enabled: event.target.checked })
                      }
                    >
                      {t(connection.enabled !== false ? 'account.online' : 'account.disabled')}
                    </Switch>
                    <IconButton
                      size="sm"
                      variant="ghost"
                      aria-label={t('action.remove_connection')}
                      title={t('action.remove_connection')}
                      onClick={() => removeConnection(connection)}
                    >
                      <Trash2 size={15} />
                    </IconButton>
                  </article>
                )
              })
            ) : (
              <EmptyState className={styles.emptyState} message={t('account.empty')} />
            )}
          </div>
        </div>
        {configSnapshot.overridePath && (
          <p className={styles.sourceNote}>
            {t('notice.config_meta', { env: '.env', override: configSnapshot.overridePath })}
          </p>
        )}
      </section>

      {notice && (
        <NoticeBanner
          tone={notice.kind === 'error' ? 'danger' : 'success'}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </NoticeBanner>
      )}

      <StickyActionBar
        className={`${styles.saveBar} settings-save-bar`}
        sticky
        status={
          <span className={`${styles.saveState}${isDirty ? ` ${styles.saveStateDirty}` : ''}`}>
            {t(isDirty ? 'notice.dirty' : 'notice.synced')}
          </span>
        }
        save={{
          disabled: saving || !isDirty,
          onClick: () => void saveConfig(),
          children: (
            <>
              <Save size={15} />
              {t(saving ? 'action.saving' : 'action.save_apply')}
            </>
          ),
        }}
        cancel={{
          disabled: saving || !isDirty,
          onClick: handleDiscard,
          children: t('action.cancel'),
        }}
      />
    </SettingsPage>
  )
}

export default WeixinSettingsPage
