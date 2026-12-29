import { useState, useEffect, useId } from 'react'
import { RefreshCw, CloudUpload, ShieldCheck, TriangleAlert } from 'lucide-react'
import type { Json } from './settings/types'
import { t } from '../i18n/admin'
import { useLoad, api, Loading, Panel } from './primitives'
import { formatDateTime } from '../lib/dateTime'
import { NoticeBanner, CopyButton, CopyableField, useConfirm } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import {
  Button,
  SecretInput,
  SegmentedControl,
  SegmentedTabPanel,
  SegmentedTabs,
  DisclosureRow,
} from '@coworker/ui/primitives'
import { readAdminToken } from '../lib/adminToken'
import { sectionHref } from './adminNavigation'
import { useHubNavigate } from './pageChrome'
import { NET_RELAY_PLUGIN_ID, NET_TUNNEL_PLUGIN_ID, usePluginRuntime } from './pluginRuntime'

/** Degraded view shown while the owning plugin is disabled in the plugin host. */
function RelayPluginDisabledPanel({ displayName }: { displayName: string }) {
  const navigate = useHubNavigate()
  return (
    <Panel title={displayName} note={t('在“插件管理”页启用后即可回到这里配置。')}>
      <NoticeBanner tone="neutral">
        {t('{{name}}插件当前已停用，相关端点已下线；启用插件后此页面会自动恢复。', {
          name: displayName,
        })}
      </NoticeBanner>
      <div className="row-actions">
        <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
          {t('前往插件管理')}
        </Button>
      </div>
    </Panel>
  )
}

function RelayPanels() {
  const request = useConfirm()
  const relay = useLoad<Json>(() => api('/api/admin/relay'), [])
  const reloadRelay = relay.reload
  const [relayUrl, setRelayUrl] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [communicationToken, setCommunicationToken] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  useEffect(() => {
    const timer = window.setInterval(() => void reloadRelay(), 10_000)
    return () => window.clearInterval(timer)
  }, [reloadRelay])
  useEffect(() => {
    if (relay.data && !relay.data.instance_id) {
      setShowToken(false)
      setCommunicationToken('')
    }
  }, [relay.data])
  const action = async (
    name: string,
    operation: () => Promise<unknown>,
    success: string,
    afterSuccess?: () => void,
  ) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
      afterSuccess?.()
      setNotice({ kind: 'success', text: t(success) })
      await relay.reload()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setNotice({ kind: 'success', text: t('{{label}}已复制', { label: t(label) }) })
    } catch {
      setNotice({ kind: 'error', text: t('无法访问剪贴板，请手动复制。') })
    }
  }
  const loadToken = async () => {
    const result = await api<Json>('/api/admin/relay/token')
    const token = String(result.communication_token || '')
    setCommunicationToken(token)
    return token
  }
  const fetchDesktopConfig = async () => {
    const token = communicationToken || (await loadToken())
    return `Base URL: ${String(relay.data?.public_base_url || '')}\nBearer Token: ${token}`
  }
  const reportCopyError = (error: unknown) => {
    setNotice({
      kind: 'error',
      text:
        error instanceof Error && error.message && !/clipboard/i.test(error.message)
          ? error.message
          : t('无法访问剪贴板，请手动复制。'),
    })
  }
  if (relay.loading && !relay.data) return <Loading error={relay.error} />
  const data = relay.data || {}
  const configured = Boolean(data.instance_id)
  const connected = data.status === 'connected'
  const connecting = data.status === 'connecting'
  const tokenCompatible = data.communication_token_compatible !== false
  const statusTitle = connected
    ? '已安全连接'
    : connecting
      ? '正在建立安全连接'
      : configured
        ? '连接已中断'
        : '尚未配对'
  const statusBadge = connected
    ? '已连接'
    : connecting
      ? '连接中'
      : configured
        ? '已断开'
        : '未配置'
  const statusDetail = connected
    ? '新版 Desktop 可以使用下方配置连接这台 Coworker。'
    : connecting
      ? '正在认证 Relay 并建立加密出站隧道。'
      : configured
        ? '内置 Relay Client 会自动重连；你也可以查看错误或手动重连。'
        : '准备 Relay 地址和 10 分钟内有效的一次性配对码即可开始。'
  return (
    <>
      <Panel
        title="配对与连接"
        note="通过自托管中继（Relay）让新版 Desktop 从公网安全连接这台 Coworker。"
        action={
          configured ? (
            <button
              className="ghost mini"
              disabled={relay.loading || Boolean(busy)}
              onClick={() => void relay.reload()}
            >
              <RefreshCw size={13} />
              {t(relay.loading ? '正在刷新…' : '刷新状态')}
            </button>
          ) : undefined
        }
      >
        <section
          className={`relay-hero ${connected ? 'connected' : configured ? 'waiting' : 'idle'}`}
        >
          <div className="relay-signal">
            <CloudUpload size={26} />
            <i />
          </div>
          <div>
            <span>{t('远程访问状态')}</span>
            <h3>{t(statusTitle)}</h3>
            <p>{t(statusDetail)}</p>
          </div>
          <b
            className={`relay-status-badge ${connected ? 'ok' : connecting ? 'pending' : configured ? 'error' : ''}`}
          >
            {t(statusBadge)}
          </b>
        </section>
        {!configured ? (
          <>
            <ol className="relay-steps" aria-label={t('连接步骤')}>
              <li>
                <span>1</span>
                <div>
                  <b>{t('部署 Relay')}</b>
                  <small>{t('在公网主机初始化并启动 coworker-relay。')}</small>
                </div>
              </li>
              <li>
                <span>2</span>
                <div>
                  <b>{t('创建配对码')}</b>
                  <small>
                    <code>coworker-relay instance create --name home</code>
                  </small>
                </div>
              </li>
              <li>
                <span>3</span>
                <div>
                  <b>{t('连接 Coworker')}</b>
                  <small>{t('在下方粘贴 Relay 地址和一次性配对码。')}</small>
                </div>
              </li>
            </ol>
            <form
              className="relay-enroll"
              onSubmit={(event) => {
                event.preventDefault()
                void action(
                  'connect',
                  () =>
                    api('/api/admin/relay/connect', {
                      method: 'POST',
                      body: JSON.stringify({
                        relay_url: relayUrl.trim().replace(/\/+$/, ''),
                        pairing_code: pairingCode.trim(),
                      }),
                    }),
                  'Relay 配对成功',
                  () => {
                    setRelayUrl('')
                    setPairingCode('')
                  },
                )
              }}
            >
              <header>
                <div>
                  <h3>{t('连接此 Coworker')}</h3>
                  <p>{t('配对只需完成一次；之后 Coworker 会自动维护出站连接。')}</p>
                </div>
                <ShieldCheck size={22} />
              </header>
              <label>
                <span>{t('Relay 地址')}</span>
                <input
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
                <small>{t('示例：http://203.0.113.10:8443；不要填写 /i/... 实例路径。')}</small>
              </label>
              <label>
                <span>{t('一次性配对码')}</span>
                <input
                  required
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="pair_…"
                  value={pairingCode}
                  onChange={(event) => setPairingCode(event.target.value)}
                />
                <small>
                  {t('在 Relay 主机运行 instance create 后获得，10 分钟内仅可使用一次。')}
                </small>
              </label>
              {data.communication_token_compatible === false && (
                <NoticeBanner tone="danger" role="alert">
                  <TriangleAlert size={18} />
                  <span>
                    {t(
                      '当前通信 Token 不符合 Relay 的高熵格式。请先轮换；现有直连 Desktop 随后也必须更新 Token。',
                    )}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    disabled={Boolean(busy)}
                    onClick={() => {
                      void request({
                        title: t('轮换通信 Token？现有 Desktop 必须改用新 Token 后才能重新连接。'),
                        tone: 'danger',
                        confirmLabel: t('轮换为 Relay 通信 Token'),
                        onConfirm: async () => {
                          await action(
                            'rotate-token',
                            () => api('/api/admin/relay/rotate-token', { method: 'POST' }),
                            '通信 Token 已轮换，请更新 Desktop 配置',
                          )
                        },
                      })
                    }}
                  >
                    {t('轮换为 Relay 通信 Token')}
                  </button>
                </NoticeBanner>
              )}
              <footer>
                <button
                  className="primary"
                  disabled={
                    Boolean(busy) || !tokenCompatible || !relayUrl.trim() || !pairingCode.trim()
                  }
                >
                  <CloudUpload size={15} />
                  {t(busy === 'connect' ? '正在配对并连接…' : '配对并连接')}
                </button>
                <small>{t('不会开放 Coworker 的内网端口。')}</small>
              </footer>
            </form>
          </>
        ) : (
          <>
            <section className="relay-desktop-config">
              <header>
                <div>
                  <span>{t('下一步')}</span>
                  <h3>{t('在新版 Desktop 中连接')}</h3>
                  <p>
                    {t(
                      '只需填写 Base URL 和 Token；Desktop 会自动识别 Relay 并强制使用端到端加密。',
                    )}
                  </p>
                </div>
                <CopyButton
                  variant="primary"
                  size="md"
                  className="primary"
                  disabled={Boolean(busy) || !data.public_base_url}
                  value={fetchDesktopConfig}
                  label={t('复制完整配置')}
                  copyingLabel={t('正在准备配置…')}
                  copiedLabel={t('已复制')}
                  failedLabel={t('复制失败')}
                  onCopied={() =>
                    setNotice({
                      kind: 'success',
                      text: t('{{label}}已复制', { label: t('Desktop 配置') }),
                    })
                  }
                  onError={reportCopyError}
                />
              </header>
              <div className="relay-credentials">
                <CopyableField
                  label={t('Base URL')}
                  value={String(data.public_base_url || '')}
                  copyLabel={t('复制到剪贴板')}
                  onCopy={(value) => void copy(value, 'Base URL')}
                />
                <article>
                  <span>{t('Bearer Token')}</span>
                  <div>
                    <code className={showToken ? '' : 'masked'}>
                      {showToken ? communicationToken : '••••••••••••••••••••••••'}
                    </code>
                    <span className="relay-inline-actions">
                      <button
                        className="ghost mini"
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
                                text: error instanceof Error ? error.message : t('操作失败'),
                              }),
                            )
                            .finally(() => setBusy(''))
                        }}
                      >
                        {t(showToken ? '隐藏' : '显示')}
                      </button>
                      <CopyButton
                        variant="outline"
                        size="sm"
                        className="ghost mini"
                        disabled={busy === 'token'}
                        value={() =>
                          communicationToken ? Promise.resolve(communicationToken) : loadToken()
                        }
                        label={t('复制到剪贴板')}
                        copiedLabel={t('已复制')}
                        failedLabel={t('复制失败')}
                        onCopied={() =>
                          setNotice({
                            kind: 'success',
                            text: t('{{label}}已复制', { label: t('Bearer Token') }),
                          })
                        }
                        onError={reportCopyError}
                      />
                    </span>
                  </div>
                </article>
              </div>
              <small className="relay-secret-note">
                <ShieldCheck size={13} />
                {t('完整配置包含通信 Token，请只粘贴到你信任的 Desktop。')}
              </small>
            </section>
            {data.last_error && (
              <NoticeBanner tone="danger" role="alert">
                {String(data.last_error)}
              </NoticeBanner>
            )}
            {data.auth_key_synced === false && (
              <NoticeBanner tone="danger" role="alert">
                <TriangleAlert size={18} />
                {t('入口认证公钥尚未同步；Relay 不会接受新的 Desktop 连接。请先尝试重新连接。')}
              </NoticeBanner>
            )}
          </>
        )}
        {notice && (
          <NoticeBanner
            tone={noticeTone(notice.kind)}
            role={notice.kind === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </NoticeBanner>
        )}
        {relay.error && (
          <NoticeBanner tone="danger" role="alert">
            <span>{relay.error}</span>
            <button className="ghost mini" onClick={() => void relay.reload()}>
              {t('重试')}
            </button>
          </NoticeBanner>
        )}
      </Panel>
      {configured && (
        <Panel title="连接健康与维护" note="日常无需操作；连接中断时 Coworker 会自动重试。">
          <div className="relay-health-grid">
            <article>
              <span>{t('Relay 地址')}</span>
              <code>{String(data.relay_url || '')}</code>
            </article>
            <article>
              <span>{t('实例 ID')}</span>
              <code>{String(data.instance_id || '')}</code>
            </article>
            <article>
              <span>{t('端到端协议')}</span>
              <b>{data.e2ee ? `E2EE v${String(data.protocol_version || 1)}` : t('未启用')}</b>
              <small>{t('认证 epoch {{epoch}}', { epoch: Number(data.auth_epoch || 0) })}</small>
            </article>
            <article>
              <span>{t('活动 Desktop 会话')}</span>
              <b>{Number(data.active_sessions || 0)}</b>
            </article>
            <article>
              <span>{t('最后心跳')}</span>
              <b>{data.last_heartbeat ? formatDateTime(String(data.last_heartbeat)) : t('尚无')}</b>
            </article>
            <article>
              <span>{t('隧道延迟')}</span>
              <b>{data.latency_ms == null ? '—' : `${Math.round(Number(data.latency_ms))} ms`}</b>
            </article>
          </div>
          <div className="relay-maintenance-actions">
            <button
              className="ghost"
              disabled={Boolean(busy) || !connected}
              onClick={() =>
                void action(
                  'test',
                  () => api('/api/admin/relay/test', { method: 'POST' }),
                  'Relay 端到端连接测试成功',
                )
              }
            >
              <ShieldCheck size={15} />
              {t(busy === 'test' ? '正在测试…' : '测试端到端连接')}
            </button>
            <button
              className="ghost"
              disabled={Boolean(busy)}
              onClick={() =>
                void action(
                  'reconnect',
                  () => api('/api/admin/relay/reconnect', { method: 'POST' }),
                  '已请求重新连接',
                )
              }
            >
              <RefreshCw size={15} />
              {t(busy === 'reconnect' ? '正在重新连接…' : '重新连接')}
            </button>
          </div>
          <DisclosureRow
            className="relay-sensitive-actions"
            summary={
              <>
                <TriangleAlert size={15} />
                <span>
                  <b>{t('凭据与连接管理')}</b>
                  <small>{t('这些操作会让现有 Desktop 断开或需要重新配置。')}</small>
                </span>
              </>
            }
          >
            <div>
              <button
                className="danger-outline"
                disabled={Boolean(busy)}
                onClick={() => {
                  void request({
                    title: t('轮换通信 Token？现有 Desktop 必须改用新 Token 后才能重新连接。'),
                    tone: 'danger',
                    confirmLabel: t('轮换通信 Token'),
                    onConfirm: async () => {
                      await action(
                        'rotate-token',
                        () => api('/api/admin/relay/rotate-token', { method: 'POST' }),
                        '通信 Token 已轮换，请更新 Desktop 配置',
                      )
                    },
                  })
                }}
              >
                {t(busy === 'rotate-token' ? '正在轮换…' : '轮换通信 Token')}
              </button>
              <button
                className="danger-solid"
                disabled={Boolean(busy)}
                onClick={() => {
                  void request({
                    title: t(
                      '断开 Relay 并删除本地实例密钥？Relay 上的实例仍需使用 coworker-relay 撤销。',
                    ),
                    tone: 'danger',
                    confirmLabel: t('断开并删除本地凭据'),
                    onConfirm: async () => {
                      await action(
                        'disconnect',
                        () => api('/api/admin/relay', { method: 'DELETE' }),
                        'Relay 已断开',
                      )
                    },
                  })
                }}
              >
                {t(busy === 'disconnect' ? '正在断开…' : '断开并删除本地凭据')}
              </button>
            </div>
          </DisclosureRow>
        </Panel>
      )}
    </>
  )
}

export function RelayAccess() {
  const [selectedTab, setSelectedTab] = useState<'relay' | 'tunnel' | null>(null)
  const tabsId = useId()
  const { isPluginActive, managed: pluginsManaged, loaded: pluginsLoaded } = usePluginRuntime()
  const relayEnabled = isPluginActive(NET_RELAY_PLUGIN_ID)
  const tunnelEnabled = isPluginActive(NET_TUNNEL_PLUGIN_ID)
  const tab: 'relay' | 'tunnel' =
    selectedTab ?? (pluginsLoaded && !relayEnabled && tunnelEnabled ? 'tunnel' : 'relay')
  const relayView = !pluginsManaged ? (
    <RelayPanels />
  ) : !pluginsLoaded ? (
    <Loading error="" />
  ) : relayEnabled ? (
    <RelayPanels />
  ) : (
    <RelayPluginDisabledPanel displayName={t('自托管中继（Relay）')} />
  )
  const tunnelView = !pluginsManaged ? (
    <TunnelAccess />
  ) : !pluginsLoaded ? (
    <Loading error="" />
  ) : tunnelEnabled ? (
    <TunnelAccess />
  ) : (
    <RelayPluginDisabledPanel displayName={t('公网访问（Cloudflare Tunnel）')} />
  )
  return (
    <div className="page-stack relay-access">
      <SegmentedTabs
        tabsId={tabsId}
        className="remote-access-tabs"
        label={t('远程访问方式')}
        value={tab}
        onChange={setSelectedTab}
        activation="manual"
        options={[
          { value: 'relay', label: t('自托管中继（Relay）') },
          { value: 'tunnel', label: t('公网访问（Cloudflare Tunnel）') },
        ]}
      />
      <SegmentedTabPanel
        tabsId={tabsId}
        value="relay"
        active={tab === 'relay'}
        className="page-stack"
        focusable
      >
        {relayView}
      </SegmentedTabPanel>
      <SegmentedTabPanel tabsId={tabsId} value="tunnel" active={tab === 'tunnel'} focusable>
        {tunnelView}
      </SegmentedTabPanel>
    </div>
  )
}

const TUNNEL_PHASE_LABELS: Record<string, string> = {
  stopped: '未启用',
  starting: '启动中',
  running: '已连接',
  failed: '失败',
}

function TunnelAccess() {
  const request = useConfirm()
  const tunnel = useLoad<Json>(() => api('/api/admin/tunnel'), [])
  const reloadTunnel = tunnel.reload
  const [modeDraft, setMode] = useState<'quick' | 'named' | null>(null)
  const [token, setToken] = useState('')
  const [publicUrlDraft, setPublicUrl] = useState<string | null>(null)
  const [emailsDraft, setEmails] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [qr, setQr] = useState('')
  useEffect(() => {
    const timer = window.setInterval(() => void reloadTunnel(), 10_000)
    return () => window.clearInterval(timer)
  }, [reloadTunnel])
  const data = tunnel.data || {}
  const url = String(data.url || '')
  const mode = modeDraft ?? (data.mode === 'quick' ? 'quick' : 'named')
  const publicUrl = publicUrlDraft ?? String(data.public_url || '')
  const emails =
    emailsDraft ??
    (Array.isArray(data.quick_allowed_emails) ? data.quick_allowed_emails.join(', ') : '')
  useEffect(() => {
    let cancelled = false
    let objectUrl = ''
    if (!url) {
      setQr('')
      return
    }
    void fetch('/api/admin/tunnel/qr.png', {
      headers: { Authorization: `Bearer ${readAdminToken()}` },
    })
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => {
        if (cancelled || !blob) return
        objectUrl = URL.createObjectURL(blob)
        setQr(objectUrl)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url])
  const action = async (name: string, operation: () => Promise<unknown>, success: string) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
      setNotice({ kind: 'success', text: t(success) })
      await tunnel.reload()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  const fetchDesktopConfig = async () => {
    const result = await api<Json>('/api/admin/communication-token')
    const communicationToken = String(result.communication_token || '')
    return `Base URL: ${url}\nBearer Token: ${communicationToken}`
  }
  const prerequisites = (data.prerequisites || {}) as Json
  const tokenReady = prerequisites.communication_token === true
  const setupReady = prerequisites.setup_complete !== false
  const phase = String(data.phase || 'stopped')
  const running = phase === 'running' || phase === 'starting'
  const connected = phase === 'running'
  const binary = (data.binary || {}) as Json
  const binaryFound = binary.found === true
  const configured = data.configured === true || phase !== 'stopped'
  const tokenConfigured = data.token_configured === true
  const savedPublicUrl = String(data.public_url || '')
  const activeMode = String(data.mode || mode)
  const health = (data.health || {}) as Json
  const badge = TUNNEL_PHASE_LABELS[phase] || phase
  const headline = !setupReady
    ? '启用隧道前必须完成初始化。'
    : !tokenReady
      ? '请先显式设置 API__COMMUNICATION_TOKEN。'
      : connected
        ? '隧道已连接'
        : phase === 'starting' && Boolean(data.error)
          ? '连接失败，正在重试'
          : phase === 'starting'
            ? '正在建立连接'
            : phase === 'failed'
              ? '隧道连接失败'
              : configured
                ? '隧道已停止'
                : '还没有启用隧道'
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
      className="relay-enroll tunnel-form"
      onSubmit={(event) => {
        event.preventDefault()
        const allowed = emails
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
        void action(
          'connect',
          () =>
            api('/api/admin/tunnel/connect', {
              method: 'POST',
              body: JSON.stringify({
                mode,
                token: mode === 'named' ? token.trim() : '',
                public_url: mode === 'named' ? publicUrl.trim().replace(/\/+$/, '') : '',
                allowed_emails: mode === 'quick' ? allowed : [],
              }),
            }),
          mode === 'named' ? '隧道已连接' : '临时隧道已启动',
        )
      }}
    >
      <header>
        <div>
          <h3>{t(connected ? '修改隧道配置' : '选择隧道模式')}</h3>
          <p>{t('named 使用固定域名；quick 无需账号，但地址每次启动都会变化。')}</p>
        </div>
        <ShieldCheck size={22} />
      </header>
      <SegmentedControl
        className="tunnel-mode-switch"
        label={t('隧道模式')}
        value={mode}
        onChange={setMode}
        options={[
          {
            value: 'named',
            label: t('配置的隧道（named）'),
            description: t('固定域名，聊天、日志和 Desktop 可用'),
          },
          {
            value: 'quick',
            label: t('临时（quick）'),
            description: t('无需账号，仅建议排障时使用'),
          },
        ]}
      />
      {mode === 'quick' && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          <span>
            {t('临时隧道只适合临时使用：不支持聊天、运行日志和 Desktop，地址每次启动都会变化。')}
          </span>
        </NoticeBanner>
      )}
      {mode === 'named' ? (
        <div className="tunnel-form-grid">
          <label>
            <span>{t('隧道令牌')}</span>
            <SecretInput
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={tokenConfigured ? t('已保存；留空沿用') : 'eyJ…'}
              showLabel={t('显示隧道令牌')}
              hideLabel={t('隐藏隧道令牌')}
            />
            <small>
              {tokenConfigured
                ? t('已保存令牌；留空则继续使用。')
                : t('Cloudflare Zero Trust 面板生成的隧道令牌，只保存在本机配置中。')}
            </small>
          </label>
          <label>
            <span>{t('公网地址')}</span>
            <input
              type="url"
              value={publicUrl}
              onChange={(event) => setPublicUrl(event.target.value)}
              placeholder="https://coworker.example.com"
            />
            <small>{t('与 Cloudflare 控制台里的 Public Hostname 保持一致。')}</small>
          </label>
        </div>
      ) : (
        <label>
          <span>{t('邮箱白名单（可选，逗号分隔）')}</span>
          <input
            value={emails}
            onChange={(event) => setEmails(event.target.value)}
            placeholder="you@example.com"
          />
          <small>{t('留空表示任何拿到链接的人都能打开登录页；建议配置邮箱验证。')}</small>
        </label>
      )}
      <footer>
        <button className="primary" disabled={!canSubmit || running}>
          <CloudUpload size={15} />
          {t(busy === 'connect' ? '正在连接…' : running ? '重新连接' : '连接隧道')}
        </button>
        <small>{t('不会开放 Coworker 的内网端口。')}</small>
      </footer>
    </form>
  )
  const actions = (
    <div className="relay-maintenance-actions">
      <button
        className="ghost"
        disabled={Boolean(busy) || !url}
        onClick={() =>
          void action(
            'test',
            () => api('/api/admin/tunnel/test', { method: 'POST' }),
            '隧道连接测试成功',
          )
        }
      >
        <ShieldCheck size={15} />
        {t('测试连接')}
      </button>
      {connected && activeMode === 'named' && (
        <CopyButton
          variant="outline"
          size="md"
          className="ghost"
          disabled={Boolean(busy)}
          value={fetchDesktopConfig}
          label={t('复制 Desktop 配置')}
          copyingLabel={t('正在准备配置…')}
          copiedLabel={t('已复制')}
          failedLabel={t('复制失败')}
          onCopied={() =>
            setNotice({
              kind: 'success',
              text: t('{{label}}已复制', { label: t('Desktop 配置') }),
            })
          }
          onError={(error) =>
            setNotice({
              kind: 'error',
              text:
                error instanceof Error && error.message && !/clipboard/i.test(error.message)
                  ? error.message
                  : t('无法访问剪贴板，请手动复制。'),
            })
          }
        />
      )}
      <button
        className="ghost"
        disabled={Boolean(busy) || !configured}
        onClick={() =>
          void action(
            'reconnect',
            () => api('/api/admin/tunnel/reconnect', { method: 'POST' }),
            '已请求重新连接',
          )
        }
      >
        <RefreshCw size={15} />
        {t('重新连接')}
      </button>
      <button
        className="danger-outline"
        disabled={Boolean(busy) || !configured}
        onClick={() => {
          void request({
            title: t('断开隧道？'),
            tone: 'danger',
            confirmLabel: t('断开隧道'),
            onConfirm: async () => {
              await action(
                'disconnect',
                () => api('/api/admin/tunnel', { method: 'DELETE' }),
                '隧道已断开',
              )
            },
          })
        }}
      >
        {t('断开隧道')}
      </button>
    </div>
  )
  return (
    <Panel
      title="公网访问（Cloudflare Tunnel）"
      note="通过 cloudflared 出站隧道，让手机或外部客户端访问这台 Coworker。"
      action={
        <button
          className="ghost mini"
          disabled={tunnel.loading || Boolean(busy)}
          onClick={() => void tunnel.reload()}
        >
          <RefreshCw size={13} />
          {t(tunnel.loading ? '正在刷新…' : '刷新状态')}
        </button>
      }
    >
      <section
        className={`relay-hero ${connected ? 'connected' : configured ? 'waiting' : 'idle'}`}
      >
        <div className="relay-signal">
          <CloudUpload size={26} />
          <i />
        </div>
        <div>
          <span>{t('隧道状态')}</span>
          <h3>{t(headline)}</h3>
          <p>
            {url ||
              (phase === 'starting' && Boolean(data.error)
                ? t('连接失败，正在重试')
                : phase === 'starting'
                  ? t('正在向 Cloudflare 建立连接，通常只需几秒。')
                  : savedPublicUrl || t('通过 cloudflared 出站隧道访问；不会开放入站端口。'))}
          </p>
        </div>
        <b
          className={`relay-status-badge ${connected ? 'ok' : phase === 'failed' ? 'error' : configured ? 'pending' : ''}`}
        >
          {t(badge)}
        </b>
      </section>
      {Boolean(data.error) && (
        <NoticeBanner tone="danger" role="alert">
          <TriangleAlert size={18} />
          <span>{String(data.error)}</span>
        </NoticeBanner>
      )}
      {!binaryFound && (
        <NoticeBanner tone="warning" role="alert">
          <TriangleAlert size={18} />
          <span>
            {t(
              '未检测到 cloudflared。容器镜像已内置；源码安装请使用 winget、brew 或 Cloudflare 官方软件源安装后重试。',
            )}
          </span>
        </NoticeBanner>
      )}
      {(!setupReady || !tokenReady) && (
        <NoticeBanner tone="warning" role="alert">
          <TriangleAlert size={18} />
          <span>{t(headline)}</span>
          {!tokenReady && setupReady && (
            <a className="ghost mini" href="/admin#settings">
              {t('去配置令牌')}
            </a>
          )}
        </NoticeBanner>
      )}
      {url ? (
        <div className="tunnel-live">
          <div className="relay-credentials">
            <article>
              <span>{t('隧道地址')}</span>
              <div>
                <code>{url}</code>
                <CopyButton
                  variant="ghost"
                  value={url}
                  label={t('复制到剪贴板')}
                  copiedLabel={t('已复制')}
                />
                <a className="ghost mini" href={url} target="_blank" rel="noreferrer">
                  {t('在新标签打开')}
                </a>
              </div>
            </article>
            {qr && (
              <article>
                <span>{t('扫码打开')}</span>
                <div>
                  <img
                    className="tunnel-qr"
                    src={qr}
                    alt={t('隧道二维码')}
                    width={180}
                    height={180}
                  />
                </div>
              </article>
            )}
          </div>
          <div className="tunnel-side">
            {connected ? (
              <div className="tunnel-facts">
                <span>
                  {t('协议')} <b>{String(data.protocol || '')}</b>
                </span>
                <span>
                  {t('上次探测')}{' '}
                  <b>
                    {health.last_probe_at
                      ? formatDateTime(String(health.last_probe_at))
                      : t('尚无')}
                  </b>
                </span>
                <span>
                  {t('延迟')}{' '}
                  <b>
                    {health.latency_ms == null
                      ? '—'
                      : `${Math.round(Number(health.latency_ms))} ms`}
                  </b>
                </span>
              </div>
            ) : (
              <NoticeBanner tone="warning" role="status">
                <TriangleAlert size={16} />
                <span>{t('已获取隧道地址，正在确认公网可达性…')}</span>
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
          className="tunnel-advanced"
          summary={
            <>
              <span>
                <b>{t('修改配置并重新连接')}</b>
                <small>{t('重新连接会复用已保存的令牌与地址。')}</small>
              </span>
            </>
          }
        >
          {connectForm}
        </DisclosureRow>
      ) : (
        connectForm
      )}
      <DisclosureRow
        className="tunnel-matrix"
        summary={
          <>
            <span>
              <b>{t('能力与限制')}</b>
              <small>{t('两种模式的可用范围不同；quick 模式只适合临时使用。')}</small>
            </span>
          </>
        }
      >
        <div className="relay-health-grid">
          <article>
            <span>{t('管理端')}</span>
            <b>{t('两种模式都可用')}</b>
          </article>
          <article>
            <span>{t('聊天与运行日志')}</span>
            <b>{t('仅 named')}</b>
          </article>
          <article>
            <span>{t('Desktop 直连')}</span>
            <b>{t('仅 named，且不要启用 Access')}</b>
          </article>
          <article>
            <span>{t('大文件与长任务')}</span>
            <b>{t('不建议经隧道执行')}</b>
          </article>
        </div>
        <small className="relay-secret-note">
          <ShieldCheck size={13} />
          {t('Cloudflare 在边缘能看到明文；需要端到端加密时请使用 Relay。')}
        </small>
        {binaryFound && (
          <small className="relay-secret-note">
            {t('已检测到 cloudflared')} · {String(binary.version || '—')} ·{' '}
            {String(binary.path || '')}
          </small>
        )}
      </DisclosureRow>
      {notice && (
        <NoticeBanner
          tone={noticeTone(notice.kind)}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </NoticeBanner>
      )}
      {tunnel.error && (
        <NoticeBanner tone="danger" role="alert">
          <span>{tunnel.error}</span>
          <button className="ghost mini" onClick={() => void tunnel.reload()}>
            {t('重试')}
          </button>
        </NoticeBanner>
      )}
    </Panel>
  )
}
