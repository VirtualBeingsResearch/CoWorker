import type { PluginHostContext } from '@coworker/plugin-sdk'
import { WEB_API_SERVICE, WEB_FORMAT_SERVICE, usePluginI18n } from '@coworker/web-contracts'
import { CopyButton, NoticeBanner, SettingsPage, useConfirm } from '@coworker/ui/patterns'
import {
  Button,
  DisclosureRow,
  Field,
  Input,
  SecretInput,
  SegmentedControl,
  Tag,
} from '@coworker/ui/primitives'
import { CloudUpload, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styles from './tunnel.module.css'

export const NET_TUNNEL_PLUGIN_ID = 'builtin:net-tunnel'

type TunnelSnapshot = Record<string, unknown>

const PHASE_LABEL_KEYS: Record<string, string> = {
  stopped: 'status.phase.stopped',
  starting: 'status.phase.starting',
  running: 'status.phase.running',
  failed: 'status.phase.failed',
}

export function TunnelPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, NET_TUNNEL_PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const format = useMemo(() => ctx.services.require(WEB_FORMAT_SERVICE), [ctx])
  const requestConfirm = useConfirm()

  const [data, setData] = useState<TunnelSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [modeDraft, setModeDraft] = useState<'quick' | 'named' | null>(null)
  const [token, setToken] = useState('')
  const [publicUrlDraft, setPublicUrlDraft] = useState<string | null>(null)
  const [emailsDraft, setEmailsDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [qr, setQr] = useState('')
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const snap = await webApi.request<TunnelSnapshot>('/api/admin/tunnel', {
        ...(abortRef.current ? { signal: abortRef.current.signal } : {}),
      })
      if (!mountedRef.current) return
      setData(snap)
      setLoadError('')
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

  const snapshot = data ?? {}
  const url = String(snapshot.url ?? '')
  const mode = modeDraft ?? (snapshot.mode === 'quick' ? 'quick' : 'named')
  const publicUrl = publicUrlDraft ?? String(snapshot.public_url ?? '')
  const emails =
    emailsDraft ??
    (Array.isArray(snapshot.quick_allowed_emails) ? snapshot.quick_allowed_emails.join(', ') : '')

  useEffect(() => {
    if (!url) {
      setQr('')
      return
    }
    const controller = new AbortController()
    void webApi
      .request<{ data_url?: string }>('/api/admin/tunnel/qr?format=json', {
        signal: controller.signal,
      })
      .then((res) => {
        if (!controller.signal.aborted && typeof res.data_url === 'string') {
          setQr(res.data_url)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setQr('')
      })
    return () => {
      controller.abort()
    }
  }, [url, webApi])

  const runAction = async (name: string, operation: () => Promise<unknown>, successKey: string) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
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

  const fetchDesktopConfig = async (): Promise<string> => {
    const result = await webApi.request<{ communication_token?: unknown }>(
      '/api/admin/communication-token',
    )
    const communicationToken = String(result.communication_token ?? '')
    return `Base URL: ${url}\nBearer Token: ${communicationToken}`
  }

  const reportCopyError = (error: unknown) => {
    setNotice({
      kind: 'error',
      text:
        error instanceof Error && error.message && !/clipboard/i.test(error.message)
          ? error.message
          : t('notice.clipboard_error'),
    })
  }

  if (loading && !data) {
    return <div className={styles.loadingFallback}>{loadError || t('action.refreshing')}</div>
  }

  const prerequisites = (snapshot.prerequisites ?? {}) as Record<string, unknown>
  const tokenReady = prerequisites.communication_token === true
  const setupReady = prerequisites.setup_complete !== false
  const phase = String(snapshot.phase ?? 'stopped')
  const running = phase === 'running' || phase === 'starting'
  const connected = phase === 'running'
  const binary = (snapshot.binary ?? {}) as Record<string, unknown>
  const binaryFound = binary.found === true
  const configured = snapshot.configured === true || phase !== 'stopped'
  const tokenConfigured = snapshot.token_configured === true
  const savedPublicUrl = String(snapshot.public_url ?? '')
  const activeMode = String(snapshot.mode ?? mode)
  const health = (snapshot.health ?? {}) as Record<string, unknown>
  const badgeLabel = PHASE_LABEL_KEYS[phase] ? t(PHASE_LABEL_KEYS[phase]) : phase
  const badgeTone = connected
    ? 'success'
    : phase === 'failed'
      ? 'danger'
      : configured
        ? 'warning'
        : 'neutral'
  const headlineKey = !setupReady
    ? 'status.headline.setup_required'
    : !tokenReady
      ? 'status.headline.token_required'
      : connected
        ? 'status.headline.connected'
        : phase === 'starting' && Boolean(snapshot.error)
          ? 'status.headline.retrying'
          : phase === 'starting'
            ? 'status.headline.starting'
            : phase === 'failed'
              ? 'status.headline.failed'
              : configured
                ? 'status.headline.stopped'
                : 'status.headline.idle'
  const canSubmit = Boolean(
    !busy &&
    tokenReady &&
    setupReady &&
    binaryFound &&
    (mode === 'quick' ||
      ((token.trim() || tokenConfigured) && (publicUrl.trim() || savedPublicUrl))),
  )

  const connectForm = (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        const allowed = emails
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
        void runAction(
          'connect',
          () =>
            webApi.request('/api/admin/tunnel/connect', {
              method: 'POST',
              body: JSON.stringify({
                mode,
                token: mode === 'named' ? token.trim() : '',
                public_url: mode === 'named' ? publicUrl.trim().replace(/\/+$/, '') : '',
                allowed_emails: mode === 'quick' ? allowed : [],
              }),
            }),
          mode === 'named' ? 'notice.connected_named' : 'notice.connected_quick',
        )
      }}
    >
      <header className={styles.formHeader}>
        <div>
          <h3 className={styles.formTitle}>
            {t(connected ? 'form.title.edit' : 'form.title.choose')}
          </h3>
          <p className={styles.formNote}>{t('form.note')}</p>
        </div>
        <ShieldCheck size={22} className={styles.formIcon} />
      </header>
      <SegmentedControl
        className={styles.modeSwitch}
        label={t('form.mode.label')}
        value={mode}
        onChange={setModeDraft}
        options={[
          {
            value: 'named',
            label: t('form.mode.named.label'),
            description: t('form.mode.named.desc'),
          },
          {
            value: 'quick',
            label: t('form.mode.quick.label'),
            description: t('form.mode.quick.desc'),
          },
        ]}
      />
      {mode === 'quick' && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          <span>{t('form.quick.warning')}</span>
        </NoticeBanner>
      )}
      {mode === 'named' ? (
        <div className={styles.formGrid}>
          <Field
            label={t('form.token.label')}
            hint={tokenConfigured ? t('form.token.hint_saved') : t('form.token.hint_new')}
          >
            {(control) => (
              <SecretInput
                {...control}
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder={tokenConfigured ? t('form.token.placeholder_saved') : 'eyJ…'}
                showLabel={t('form.token.show')}
                hideLabel={t('form.token.hide')}
              />
            )}
          </Field>
          <Field label={t('form.public_url.label')} hint={t('form.public_url.hint')}>
            {(control) => (
              <Input
                {...control}
                type="url"
                value={publicUrl}
                onChange={(event) => setPublicUrlDraft(event.target.value)}
                placeholder="https://coworker.example.com"
              />
            )}
          </Field>
        </div>
      ) : (
        <Field label={t('form.emails.label')} hint={t('form.emails.hint')}>
          {(control) => (
            <Input
              {...control}
              value={emails}
              onChange={(event) => setEmailsDraft(event.target.value)}
              placeholder="you@example.com"
            />
          )}
        </Field>
      )}
      <footer className={styles.formFooter}>
        <Button type="submit" variant="primary" disabled={!canSubmit || running}>
          <CloudUpload size={15} />
          {t(
            busy === 'connect'
              ? 'action.connecting'
              : running
                ? 'action.reconnect'
                : 'action.connect',
          )}
        </Button>
        <small className={styles.formFootnote}>{t('form.footnote')}</small>
      </footer>
    </form>
  )

  const actions = (
    <div className={styles.actions}>
      <Button
        variant="outline"
        disabled={Boolean(busy) || !url}
        onClick={() =>
          void runAction(
            'test',
            () => webApi.request('/api/admin/tunnel/test', { method: 'POST' }),
            'notice.test_ok',
          )
        }
      >
        <ShieldCheck size={15} />
        {t('action.test')}
      </Button>
      {connected && activeMode === 'named' && (
        <CopyButton
          variant="outline"
          size="md"
          disabled={Boolean(busy)}
          value={fetchDesktopConfig}
          label={t('action.copy_desktop')}
          copyingLabel={t('action.copying')}
          copiedLabel={t('action.copied')}
          failedLabel={t('action.copy_failed')}
          onCopied={() =>
            setNotice({
              kind: 'success',
              text: t('notice.copied_toast', { label: t('label.desktop_config') }),
            })
          }
          onError={reportCopyError}
        />
      )}
      <Button
        variant="outline"
        disabled={Boolean(busy) || !configured}
        onClick={() =>
          void runAction(
            'reconnect',
            () => webApi.request('/api/admin/tunnel/reconnect', { method: 'POST' }),
            'notice.reconnected',
          )
        }
      >
        <RefreshCw size={15} />
        {t('action.reconnect')}
      </Button>
      <Button
        variant="danger"
        disabled={Boolean(busy) || !configured}
        onClick={() => {
          void requestConfirm({
            title: t('confirm.disconnect_title'),
            tone: 'danger',
            confirmLabel: t('action.disconnect'),
            onConfirm: async () => {
              await runAction(
                'disconnect',
                () => webApi.request('/api/admin/tunnel', { method: 'DELETE' }),
                'notice.disconnected',
              )
            },
          })
        }}
      >
        {t('action.disconnect')}
      </Button>
    </div>
  )

  return (
    <SettingsPage data-cw-plugin-panel={NET_TUNNEL_PLUGIN_ID}>
      <div className={styles.stack}>
        <section className={styles.panelCard}>
          <header className={styles.panelHeader}>
            <div className={styles.panelHeadingGroup}>
              <h2 className={styles.panelTitle}>{t('panel.title')}</h2>
              <p className={styles.panelNote}>{t('panel.note')}</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={loading || Boolean(busy)}
              onClick={() => void reload()}
            >
              <RefreshCw size={13} />
              {t(loading ? 'action.refreshing' : 'action.refresh')}
            </Button>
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
              <h3 className={styles.heroTitle}>{t(headlineKey)}</h3>
              <p className={styles.heroDetail}>
                {url ||
                  (phase === 'starting' && Boolean(snapshot.error)
                    ? t('status.headline.retrying')
                    : phase === 'starting'
                      ? t('status.detail.starting')
                      : savedPublicUrl || t('status.detail.idle'))}
              </p>
            </div>
            <Tag shape="pill" tone={badgeTone} dot>
              {badgeLabel}
            </Tag>
          </section>

          {Boolean(snapshot.error) && (
            <NoticeBanner tone="danger" role="alert">
              <TriangleAlert size={18} />
              <span>{String(snapshot.error)}</span>
            </NoticeBanner>
          )}
          {!binaryFound && (
            <NoticeBanner tone="warning" role="alert">
              <TriangleAlert size={18} />
              <span>{t('binary.missing')}</span>
            </NoticeBanner>
          )}
          {(!setupReady || !tokenReady) && (
            <NoticeBanner tone="warning" role="alert">
              <TriangleAlert size={18} />
              <span>{t(headlineKey)}</span>
              {!tokenReady && setupReady && (
                <a className={styles.linkButton} href="/admin?section=settings&group=api">
                  {t('action.configure_token')}
                </a>
              )}
            </NoticeBanner>
          )}

          {url ? (
            <div className={styles.live}>
              <div className={styles.credentials}>
                <article className={styles.credentialCard}>
                  <span className={styles.credentialLabel}>{t('live.url_label')}</span>
                  <div className={styles.credentialValueRow}>
                    <code className={styles.credentialCode}>{url}</code>
                    <CopyButton
                      variant="ghost"
                      size="sm"
                      value={url}
                      label={t('action.copy')}
                      copiedLabel={t('action.copied')}
                    />
                    <a className={styles.linkButton} href={url} target="_blank" rel="noreferrer">
                      {t('action.open_new_tab')}
                    </a>
                  </div>
                </article>
                {qr && (
                  <article className={styles.credentialCard}>
                    <span className={styles.credentialLabel}>{t('live.qr_label')}</span>
                    <div>
                      <img
                        className={styles.qrImage}
                        src={qr}
                        alt={t('live.qr_alt')}
                        width={180}
                        height={180}
                      />
                    </div>
                  </article>
                )}
              </div>
              <div className={styles.side}>
                {connected ? (
                  <div className={styles.facts}>
                    <span className={styles.factItem}>
                      {t('live.protocol')}{' '}
                      <b className={styles.factValue}>{String(snapshot.protocol ?? '')}</b>
                    </span>
                    <span className={styles.factItem}>
                      {t('live.last_probe')}{' '}
                      <b className={styles.factValue}>
                        {health.last_probe_at
                          ? format.dateTime(String(health.last_probe_at))
                          : t('live.no_probe')}
                      </b>
                    </span>
                    <span className={styles.factItem}>
                      {t('live.latency')}{' '}
                      <b className={styles.factValue}>
                        {health.latency_ms == null
                          ? '—'
                          : `${Math.round(Number(health.latency_ms))} ms`}
                      </b>
                    </span>
                  </div>
                ) : (
                  <NoticeBanner tone="warning" role="status">
                    <TriangleAlert size={16} />
                    <span>{t('status.reachability_pending')}</span>
                  </NoticeBanner>
                )}
                {actions}
              </div>
            </div>
          ) : (
            configured && actions
          )}

          {connected ? (
            <DisclosureRow
              className={styles.disclosureBox}
              summary={
                <span className={styles.disclosureSummary}>
                  <b className={styles.disclosureTitle}>{t('advanced.title')}</b>
                  <small className={styles.disclosureDetail}>{t('advanced.detail')}</small>
                </span>
              }
            >
              {connectForm}
            </DisclosureRow>
          ) : (
            connectForm
          )}

          <DisclosureRow
            className={styles.disclosureBox}
            summary={
              <span className={styles.disclosureSummary}>
                <b className={styles.disclosureTitle}>{t('matrix.title')}</b>
                <small className={styles.disclosureDetail}>{t('matrix.detail')}</small>
              </span>
            }
          >
            <div className={styles.matrixGrid}>
              <article className={styles.matrixCell}>
                <span className={styles.matrixLabel}>{t('matrix.admin.label')}</span>
                <b className={styles.matrixValue}>{t('matrix.admin.value')}</b>
              </article>
              <article className={styles.matrixCell}>
                <span className={styles.matrixLabel}>{t('matrix.chat.label')}</span>
                <b className={styles.matrixValue}>{t('matrix.chat.value')}</b>
              </article>
              <article className={styles.matrixCell}>
                <span className={styles.matrixLabel}>{t('matrix.desktop.label')}</span>
                <b className={styles.matrixValue}>{t('matrix.desktop.value')}</b>
              </article>
              <article className={styles.matrixCell}>
                <span className={styles.matrixLabel}>{t('matrix.files.label')}</span>
                <b className={styles.matrixValue}>{t('matrix.files.value')}</b>
              </article>
            </div>
            <small className={styles.matrixNote}>
              <ShieldCheck size={13} />
              {t('matrix.note')}
            </small>
            {binaryFound && (
              <small className={styles.matrixNote}>
                {t('binary.detected')} · {String(binary.version ?? '—')} ·{' '}
                {String(binary.path ?? '')}
              </small>
            )}
          </DisclosureRow>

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
      </div>
    </SettingsPage>
  )
}

export default TunnelPage
