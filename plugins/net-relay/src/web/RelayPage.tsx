import type { PluginHostContext } from '@coworker/plugin-sdk'
import { WEB_API_SERVICE, WEB_FORMAT_SERVICE, usePluginI18n } from '@coworker/web-contracts'
import {
  CopyButton,
  CopyableField,
  NoticeBanner,
  SettingsPage,
  useConfirm,
} from '@coworker/ui/patterns'
import { Button, DisclosureRow, Field, Input, Tag } from '@coworker/ui/primitives'
import { CloudUpload, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styles from './relay.module.css'

export const NET_RELAY_PLUGIN_ID = 'builtin:net-relay'

type RelaySnapshot = Record<string, unknown>

export function RelayPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, NET_RELAY_PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const format = useMemo(() => ctx.services.require(WEB_FORMAT_SERVICE), [ctx])
  const requestConfirm = useConfirm()

  const [data, setData] = useState<RelaySnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [relayUrl, setRelayUrl] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [communicationToken, setCommunicationToken] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const snap = await webApi.request<RelaySnapshot>('/api/admin/relay', {
        ...(abortRef.current ? { signal: abortRef.current.signal } : {}),
      })
      if (!mountedRef.current) return
      setData(snap)
      setLoadError('')
      if (!snap.instance_id) {
        setShowToken(false)
        setCommunicationToken('')
      }
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof DOMException && error.name === 'AbortError') return
      setLoadError(error instanceof Error ? error.message : tRef.current('notice.action_failed'))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [webApi])

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    abortRef.current = controller
    void reload()
    const timer = window.setInterval(() => void reload(), 10_000)
    return () => {
      mountedRef.current = false
      controller.abort()
      window.clearInterval(timer)
    }
  }, [reload])

  const runAction = async (
    name: string,
    operation: () => Promise<unknown>,
    successKey: string,
    afterSuccess?: () => void,
  ) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
      afterSuccess?.()
      setNotice({ kind: 'success', text: t(successKey) })
      await reload()
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('notice.action_failed'),
      })
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }

  const copyText = async (value: string, labelKey: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setNotice({ kind: 'success', text: t('desktop.copied_toast', { label: t(labelKey) }) })
    } catch {
      setNotice({ kind: 'error', text: t('desktop.clipboard_error') })
    }
  }

  const loadToken = async (): Promise<string> => {
    const result = await webApi.request<{ communication_token?: unknown }>('/api/admin/relay/token')
    const token = String(result.communication_token ?? '')
    setCommunicationToken(token)
    return token
  }

  const fetchDesktopConfig = async (): Promise<string> => {
    const token = communicationToken || (await loadToken())
    return `Base URL: ${String(data?.public_base_url ?? '')}\nBearer Token: ${token}`
  }

  const reportCopyError = (error: unknown) => {
    setNotice({
      kind: 'error',
      text:
        error instanceof Error && error.message && !/clipboard/i.test(error.message)
          ? error.message
          : t('desktop.clipboard_error'),
    })
  }

  if (loading && !data) {
    return <div className={styles.loadingFallback}>{loadError || t('action.refreshing')}</div>
  }

  const snapshot = data ?? {}
  const configured = Boolean(snapshot.instance_id)
  const connected = snapshot.status === 'connected'
  const connecting = snapshot.status === 'connecting'
  const tokenCompatible = snapshot.communication_token_compatible !== false

  const statusTitleKey = connected
    ? 'status.connected.title'
    : connecting
      ? 'status.connecting.title'
      : configured
        ? 'status.disconnected.title'
        : 'status.idle.title'
  const statusBadgeKey = connected
    ? 'status.connected.badge'
    : connecting
      ? 'status.connecting.badge'
      : configured
        ? 'status.disconnected.badge'
        : 'status.idle.badge'
  const statusDetailKey = connected
    ? 'status.connected.detail'
    : connecting
      ? 'status.connecting.detail'
      : configured
        ? 'status.disconnected.detail'
        : 'status.idle.detail'
  const badgeTone = connected
    ? 'success'
    : connecting
      ? 'warning'
      : configured
        ? 'danger'
        : 'neutral'

  return (
    <SettingsPage data-cw-plugin-panel={NET_RELAY_PLUGIN_ID}>
      <div className={styles.stack}>
        <section className={styles.panelCard}>
          <header className={styles.panelHeader}>
            <div className={styles.panelHeadingGroup}>
              <h2 className={styles.panelTitle}>{t('panel.title')}</h2>
              <p className={styles.panelNote}>{t('panel.note')}</p>
            </div>
            {configured && (
              <Button
                variant="outline"
                size="sm"
                disabled={loading || Boolean(busy)}
                onClick={() => void reload()}
              >
                <RefreshCw size={13} />
                {t(loading ? 'action.refreshing' : 'action.refresh')}
              </Button>
            )}
          </header>

          <section className={styles.hero}>
            <div className={styles.signal}>
              <CloudUpload size={22} />
              <i
                className={`${styles.signalDot}${connected ? ` ${styles.signalDotConnected}` : ''}`}
              />
            </div>
            <div>
              <span className={styles.heroEyebrow}>{t('status.eyebrow')}</span>
              <h3 className={styles.heroTitle}>{t(statusTitleKey)}</h3>
              <p className={styles.heroDetail}>{t(statusDetailKey)}</p>
            </div>
            <Tag shape="pill" tone={badgeTone} dot>
              {t(statusBadgeKey)}
            </Tag>
          </section>

          {!configured ? (
            <>
              <ol className={styles.steps} aria-label={t('steps.label')}>
                <li className={styles.stepItem}>
                  <span className={styles.stepIndex}>1</span>
                  <div>
                    <b className={styles.stepTitle}>{t('step.1.title')}</b>
                    <small className={styles.stepDetail}>{t('step.1.detail')}</small>
                  </div>
                </li>
                <li className={styles.stepItem}>
                  <span className={styles.stepIndex}>2</span>
                  <div>
                    <b className={styles.stepTitle}>{t('step.2.title')}</b>
                    <small className={styles.stepDetail}>
                      <code className={styles.stepCode}>
                        coworker-relay instance create --name home
                      </code>
                    </small>
                  </div>
                </li>
                <li className={styles.stepItem}>
                  <span className={styles.stepIndex}>3</span>
                  <div>
                    <b className={styles.stepTitle}>{t('step.3.title')}</b>
                    <small className={styles.stepDetail}>{t('step.3.detail')}</small>
                  </div>
                </li>
              </ol>

              <form
                className={styles.enrollForm}
                onSubmit={(event) => {
                  event.preventDefault()
                  void runAction(
                    'connect',
                    () =>
                      webApi.request('/api/admin/relay/connect', {
                        method: 'POST',
                        body: JSON.stringify({
                          relay_url: relayUrl.trim().replace(/\/+$/, ''),
                          pairing_code: pairingCode.trim(),
                        }),
                      }),
                    'notice.paired',
                    () => {
                      setRelayUrl('')
                      setPairingCode('')
                    },
                  )
                }}
              >
                <header className={styles.enrollHeader}>
                  <div>
                    <h3 className={styles.enrollTitle}>{t('enroll.title')}</h3>
                    <p className={styles.enrollDetail}>{t('enroll.detail')}</p>
                  </div>
                  <ShieldCheck size={22} className={styles.enrollIcon} />
                </header>
                <Field label={t('enroll.url.label')} hint={t('enroll.url.hint')} required>
                  {(control) => (
                    <Input
                      {...control}
                      type="url"
                      required
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="http://203.0.113.10:8443"
                      value={relayUrl}
                      onBlur={() => setRelayUrl((value) => value.trim().replace(/\/+$/, ''))}
                      onChange={(event) => setRelayUrl(event.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('enroll.code.label')} hint={t('enroll.code.hint')} required>
                  {(control) => (
                    <Input
                      {...control}
                      required
                      autoComplete="one-time-code"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="pair_…"
                      value={pairingCode}
                      onChange={(event) => setPairingCode(event.target.value)}
                    />
                  )}
                </Field>
                {!tokenCompatible && (
                  <NoticeBanner tone="danger" role="alert">
                    <TriangleAlert size={18} />
                    <span>{t('enroll.token_incompatible')}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        void requestConfirm({
                          title: t('enroll.rotate_confirm'),
                          tone: 'danger',
                          confirmLabel: t('enroll.rotate_label'),
                          onConfirm: async () => {
                            await runAction(
                              'rotate-token',
                              () =>
                                webApi.request('/api/admin/relay/rotate-token', { method: 'POST' }),
                              'notice.token_rotated',
                            )
                          },
                        })
                      }}
                    >
                      {t('enroll.rotate_label')}
                    </Button>
                  </NoticeBanner>
                )}
                <footer className={styles.enrollFooter}>
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={
                      Boolean(busy) || !tokenCompatible || !relayUrl.trim() || !pairingCode.trim()
                    }
                  >
                    <CloudUpload size={15} />
                    {t(busy === 'connect' ? 'enroll.submitting' : 'enroll.submit')}
                  </Button>
                  <small className={styles.enrollFootnote}>{t('enroll.footnote')}</small>
                </footer>
              </form>
            </>
          ) : (
            <>
              <section className={styles.desktopConfig}>
                <header className={styles.desktopHeader}>
                  <div>
                    <span className={styles.desktopEyebrow}>{t('desktop.eyebrow')}</span>
                    <h3 className={styles.desktopTitle}>{t('desktop.title')}</h3>
                    <p className={styles.desktopDetail}>{t('desktop.detail')}</p>
                  </div>
                  <CopyButton
                    variant="primary"
                    size="md"
                    disabled={Boolean(busy) || !snapshot.public_base_url}
                    value={fetchDesktopConfig}
                    label={t('desktop.copy_all')}
                    copyingLabel={t('desktop.copying')}
                    copiedLabel={t('desktop.copied')}
                    failedLabel={t('desktop.copy_failed')}
                    onCopied={() =>
                      setNotice({
                        kind: 'success',
                        text: t('desktop.copied_toast', { label: t('label.desktop_config') }),
                      })
                    }
                    onError={reportCopyError}
                  />
                </header>
                <div className={styles.credentials}>
                  <CopyableField
                    label={t('label.base_url')}
                    value={String(snapshot.public_base_url ?? '')}
                    copyLabel={t('action.copy')}
                    onCopy={(value) => void copyText(value, 'label.base_url')}
                  />
                  <article className={styles.credentialCard}>
                    <span className={styles.credentialLabel}>{t('label.bearer_token')}</span>
                    <div className={styles.credentialValueRow}>
                      <code
                        className={`${styles.credentialCode}${showToken ? '' : ` ${styles.credentialMasked}`}`}
                      >
                        {showToken ? communicationToken : '••••••••••••••••••••••••'}
                      </code>
                      <span className={styles.inlineActions}>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy === 'token'}
                          onClick={() => {
                            if (showToken) {
                              setShowToken(false)
                              setCommunicationToken('')
                              return
                            }
                            setBusy('token')
                            void loadToken()
                              .then(() => setShowToken(true))
                              .catch((error) =>
                                setNotice({
                                  kind: 'error',
                                  text:
                                    error instanceof Error
                                      ? error.message
                                      : t('notice.action_failed'),
                                }),
                              )
                              .finally(() => {
                                if (mountedRef.current) setBusy('')
                              })
                          }}
                        >
                          {t(showToken ? 'action.hide' : 'action.show')}
                        </Button>
                        <CopyButton
                          variant="outline"
                          size="sm"
                          disabled={busy === 'token'}
                          value={() =>
                            communicationToken ? Promise.resolve(communicationToken) : loadToken()
                          }
                          label={t('action.copy')}
                          copiedLabel={t('desktop.copied')}
                          failedLabel={t('desktop.copy_failed')}
                          onCopied={() =>
                            setNotice({
                              kind: 'success',
                              text: t('desktop.copied_toast', { label: t('label.bearer_token') }),
                            })
                          }
                          onError={reportCopyError}
                        />
                      </span>
                    </div>
                  </article>
                </div>
                <small className={styles.secretNote}>
                  <ShieldCheck size={13} />
                  {t('desktop.secret_note')}
                </small>
              </section>
              {Boolean(snapshot.last_error) && (
                <NoticeBanner tone="danger" role="alert">
                  {String(snapshot.last_error)}
                </NoticeBanner>
              )}
              {snapshot.auth_key_synced === false && (
                <NoticeBanner tone="danger" role="alert">
                  <TriangleAlert size={18} />
                  {t('desktop.auth_unsynced')}
                </NoticeBanner>
              )}
            </>
          )}

          {notice && (
            <NoticeBanner
              tone={notice.kind === 'error' ? 'danger' : 'success'}
              role={notice.kind === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </NoticeBanner>
          )}
          {loadError && (
            <NoticeBanner tone="danger" role="alert">
              <span>{loadError}</span>
              <Button size="sm" variant="outline" onClick={() => void reload()}>
                {t('action.retry')}
              </Button>
            </NoticeBanner>
          )}
        </section>

        {configured && (
          <section className={styles.panelCard}>
            <header className={styles.panelHeader}>
              <div className={styles.panelHeadingGroup}>
                <h2 className={styles.panelTitle}>{t('health.title')}</h2>
                <p className={styles.panelNote}>{t('health.note')}</p>
              </div>
            </header>
            <div className={styles.healthGrid}>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.relay_url')}</span>
                <code className={styles.healthCode}>{String(snapshot.relay_url ?? '')}</code>
              </article>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.instance_id')}</span>
                <code className={styles.healthCode}>{String(snapshot.instance_id ?? '')}</code>
              </article>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.e2ee')}</span>
                <b className={styles.healthValue}>
                  {snapshot.e2ee
                    ? `E2EE v${String(snapshot.protocol_version ?? 1)}`
                    : t('health.e2ee_disabled')}
                </b>
                <small className={styles.healthSub}>
                  {t('health.auth_epoch', { epoch: Number(snapshot.auth_epoch ?? 0) })}
                </small>
              </article>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.active_sessions')}</span>
                <b className={styles.healthValue}>{Number(snapshot.active_sessions ?? 0)}</b>
              </article>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.last_heartbeat')}</span>
                <b className={styles.healthValue}>
                  {snapshot.last_heartbeat
                    ? format.dateTime(String(snapshot.last_heartbeat))
                    : t('health.no_heartbeat')}
                </b>
              </article>
              <article className={styles.healthCell}>
                <span className={styles.healthLabel}>{t('health.latency')}</span>
                <b className={styles.healthValue}>
                  {snapshot.latency_ms == null
                    ? '—'
                    : `${Math.round(Number(snapshot.latency_ms))} ms`}
                </b>
              </article>
            </div>
            <div className={styles.maintenanceActions}>
              <Button
                variant="outline"
                disabled={Boolean(busy) || !connected}
                onClick={() =>
                  void runAction(
                    'test',
                    () => webApi.request('/api/admin/relay/test', { method: 'POST' }),
                    'notice.test_ok',
                  )
                }
              >
                <ShieldCheck size={15} />
                {t(busy === 'test' ? 'action.testing' : 'action.test')}
              </Button>
              <Button
                variant="outline"
                disabled={Boolean(busy)}
                onClick={() =>
                  void runAction(
                    'reconnect',
                    () => webApi.request('/api/admin/relay/reconnect', { method: 'POST' }),
                    'notice.reconnected',
                  )
                }
              >
                <RefreshCw size={15} />
                {t(busy === 'reconnect' ? 'action.reconnecting' : 'action.reconnect')}
              </Button>
            </div>
            <DisclosureRow
              className={styles.sensitiveBox}
              summary={
                <span className={styles.sensitiveSummary}>
                  <TriangleAlert size={15} className={styles.sensitiveIcon} />
                  <span>
                    <b className={styles.sensitiveTitle}>{t('sensitive.title')}</b>
                    <small className={styles.sensitiveDetail}>{t('sensitive.detail')}</small>
                  </span>
                </span>
              }
            >
              <div className={styles.sensitiveActions}>
                <Button
                  variant="outline"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    void requestConfirm({
                      title: t('enroll.rotate_confirm'),
                      tone: 'danger',
                      confirmLabel: t('action.rotate'),
                      onConfirm: async () => {
                        await runAction(
                          'rotate-token',
                          () => webApi.request('/api/admin/relay/rotate-token', { method: 'POST' }),
                          'notice.token_rotated',
                        )
                      },
                    })
                  }}
                >
                  {t(busy === 'rotate-token' ? 'action.rotating' : 'action.rotate')}
                </Button>
                <Button
                  variant="danger"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    void requestConfirm({
                      title: t('sensitive.disconnect_confirm'),
                      tone: 'danger',
                      confirmLabel: t('action.disconnect'),
                      onConfirm: async () => {
                        await runAction(
                          'disconnect',
                          () => webApi.request('/api/admin/relay', { method: 'DELETE' }),
                          'notice.disconnected',
                        )
                      },
                    })
                  }}
                >
                  {t(busy === 'disconnect' ? 'action.disconnecting' : 'action.disconnect')}
                </Button>
              </div>
            </DisclosureRow>
          </section>
        )}
      </div>
    </SettingsPage>
  )
}

export default RelayPage
