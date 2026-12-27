import {
  CircleCheckBig,
  MessagesSquare,
  QrCode,
  RefreshCw,
  Trash2,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { NoticeBanner, Dialog, useConfirm } from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  Switch,
  useToast,
} from '@coworker/ui/primitives'
import { useCallback, useEffect, useRef, useState } from 'react'

import { t } from '../../../i18n/admin'
import type { Json, SettingsPanelProps } from '../types'

type PairingPresentation = {
  title: string
  detail: string
  terminal?: boolean
  failed?: boolean
}

const MANAGEMENT_PATH = '/api/admin/channels/weixin/management'
const PAIRING_POLL_MS = 900
const PAIRING_START_POLL_MS = 200
const DEFAULT_PAIRING_PRESENTATION: PairingPresentation = {
  title: '使用微信扫描二维码',
  detail: '扫码会新增一个独立 ClawBot 实例；二维码由谁查看不会改变连接归属。',
}
const PAIRING_PRESENTATIONS: Record<string, PairingPresentation> = {
  scaned: {
    title: '已扫码，请在手机上确认',
    detail: '二维码已被识别，连接会在手机确认后自动建立。',
  },
  need_verifycode: {
    title: '输入手机显示的数字',
    detail: '完成验证后会继续建立 ClawBot 连接。',
  },
  confirmed: {
    title: '微信连接已建立',
    detail: '新的 ClawBot 实例已经加入连接列表。',
    terminal: true,
  },
  expired: {
    title: '二维码已过期',
    detail: '重新生成二维码后再使用微信扫描。',
    terminal: true,
    failed: true,
  },
  verify_code_blocked: {
    title: '验证次数暂时受限',
    detail: '请稍后重新生成二维码并再次连接。',
    terminal: true,
    failed: true,
  },
  binded_redirect: {
    title: '这个微信账号已经绑定其他 Bot',
    detail: 'iLink 只允许一个微信账号绑定一个 Bot 实例。',
    terminal: true,
    failed: true,
  },
}

function pairingPresentation(status: string) {
  const presentation = PAIRING_PRESENTATIONS[status] || DEFAULT_PAIRING_PRESENTATION
  return {
    ...presentation,
    title: t(presentation.title),
    detail: t(presentation.detail),
  }
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : t(fallback)
}

export function WeixinSettingsPanel({
  value,
  change,
  apply,
  dirty,
  saving,
  request,
}: SettingsPanelProps) {
  const [connections, setConnections] = useState<Json[]>([])
  const [qrImage, setQrImage] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [loginStatus, setLoginStatus] = useState('')
  const [loginError, setLoginError] = useState('')
  const [managementError, setManagementError] = useState('')
  const { guards: guardComposition } = useCompositionGuard()
  const [verifyCode, setVerifyCode] = useState('')
  const [starting, setStarting] = useState(false)
  const [pairingOpen, setPairingOpen] = useState(false)
  const notify = useToast()
  const pollTimerRef = useRef<number | null>(null)
  const pairingOpenRef = useRef(false)
  const mountedRef = useRef(true)

  const loadConnections = useCallback(async () => {
    try {
      const result = await request<Json>(MANAGEMENT_PATH)
      if (mountedRef.current) {
        setConnections(Array.isArray(result.connections) ? result.connections : [])
        setManagementError('')
      }
    } catch (error) {
      if (mountedRef.current) {
        setManagementError(errorMessage(error, '微信连接状态读取失败'))
      }
    }
  }, [request])

  const readPairing = useCallback(async () => {
    if (!mountedRef.current || !pairingOpenRef.current) return
    try {
      const result = await request<Json>(MANAGEMENT_PATH)
      if (!mountedRef.current || !pairingOpenRef.current) return
      const session = result.pairing
      if (!session) return
      setSessionId(session.session_id || '')
      setLoginStatus(session.status || 'wait')
      const presentation = pairingPresentation(session.status)
      if (presentation.failed) setQrImage('')
      else if (session.qrcode_data_url) setQrImage(session.qrcode_data_url)
      if (session.status === 'confirmed') {
        setQrImage('')
        setVerifyCode('')
        await loadConnections()
        if (mountedRef.current && pairingOpenRef.current) {
          pairingOpenRef.current = false
          setPairingOpen(false)
          notify({ message: t('微信连接成功') })
        }
        return
      }
      if (!presentation.terminal && mountedRef.current && pairingOpenRef.current) {
        pollTimerRef.current = window.setTimeout(() => void readPairing(), PAIRING_POLL_MS)
      }
    } catch (error) {
      if (mountedRef.current && pairingOpenRef.current) {
        setLoginError(errorMessage(error, '微信连接状态读取失败'))
      }
    }
  }, [loadConnections, notify, request])

  useEffect(() => {
    mountedRef.current = true
    void loadConnections()
    return () => {
      mountedRef.current = false
      pairingOpenRef.current = false
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current)
    }
  }, [loadConnections])

  const startLogin = async () => {
    if (!value.enabled) return
    setStarting(true)
    setLoginError('')
    setVerifyCode('')
    try {
      if (dirty && !(await apply())) return
      if (!mountedRef.current) return
      pairingOpenRef.current = true
      setPairingOpen(true)
      setLoginStatus('wait')
      const result = await request<Json>(`${MANAGEMENT_PATH}/start_pairing`, {
        method: 'POST',
        body: '{}',
      })
      if (!mountedRef.current || !pairingOpenRef.current) return
      setQrImage(result.qrcode_data_url || '')
      setSessionId(result.session_id || '')
      setLoginStatus(result.status || 'wait')
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = window.setTimeout(() => void readPairing(), PAIRING_START_POLL_MS)
    } catch (error) {
      if (mountedRef.current && pairingOpenRef.current) {
        setLoginError(errorMessage(error, '无法生成微信连接二维码'))
      }
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  const submitVerifyCode = async () => {
    if (!verifyCode.trim()) return
    try {
      await request<Json>(`${MANAGEMENT_PATH}/verify_pairing`, {
        method: 'POST',
        body: JSON.stringify({
          session_id: sessionId,
          verify_code: verifyCode.trim(),
        }),
      })
      void readPairing()
    } catch (error) {
      setLoginError(errorMessage(error, '微信连接状态读取失败'))
    }
  }

  const updateConnection = async (botInstanceId: string, patch: Json) => {
    try {
      setManagementError('')
      await request<Json>(`${MANAGEMENT_PATH}/update_connection`, {
        method: 'POST',
        body: JSON.stringify({ bot_instance_id: botInstanceId, ...patch }),
      })
      await loadConnections()
    } catch (error) {
      setManagementError(errorMessage(error, '微信连接更新失败'))
    }
  }

  const confirmRequest = useConfirm()
  const removeConnection = (connection: Json) => {
    const name = connection.display_name || connection.bot_instance_id
    void (async () => {
      const ok = await confirmRequest({
        title: t('移除 ClawBot 连接“{{name}}”？该连接将停止收发，但微信侧授权不会被远程注销。', {
          name,
        }),
        tone: 'danger',
        confirmLabel: t('移除'),
      })
      if (!ok) return
      try {
        setManagementError('')
        await request<Json>(`${MANAGEMENT_PATH}/remove_connection`, {
          method: 'POST',
          body: JSON.stringify({
            bot_instance_id: connection.bot_instance_id,
            confirm: true,
          }),
        })
        await loadConnections()
      } catch (error) {
        setManagementError(errorMessage(error, '微信连接移除失败'))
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

  const presentation = pairingPresentation(loginStatus)
  return (
    <div className="weixin-settings">
      <section
        className={
          'weixin-overview ' +
          (value.enabled ? (connections.length ? 'ready' : 'warning') : 'disabled')
        }
      >
        <div>
          <MessagesSquare size={20} />
          <span>
            <b>
              {value.enabled
                ? connections.length
                  ? t('{{count}} 个连接已接入', { count: connections.length })
                  : t('等待添加首个连接')
                : t('微信 Claw 已停用')}
            </b>
          </span>
        </div>
        <Switch
          checked={!!value.enabled}
          onChange={(event) => change('enabled', event.target.checked)}
        >
          {t('启用微信 Claw')}
        </Switch>
        <Button
          variant="primary"
          size="sm"
          disabled={starting || saving || !value.enabled}
          onClick={() => void startLogin()}
        >
          <QrCode size={15} />
          {t(
            starting || saving
              ? '正在准备连接…'
              : !value.enabled
                ? '启用后扫码连接'
                : connections.length
                  ? '添加 ClawBot 连接'
                  : '扫码连接微信',
          )}
        </Button>
      </section>
      {pairingOpen && (
        <Dialog size="sm" title={t('扫码连接微信')} closeLabel={t('关闭')} onDismiss={closePairing}>
          <div
            className={
              'weixin-pairing ' +
              (loginStatus === 'confirmed'
                ? 'confirmed'
                : presentation.failed || loginError
                  ? 'failed'
                  : '')
            }
          >
            <div className="weixin-qr-stage">
              {qrImage ? (
                <img src={qrImage} alt={t('微信 Claw 连接二维码')} />
              ) : loginStatus === 'confirmed' ? (
                <CircleCheckBig size={31} />
              ) : (
                <TriangleAlert size={28} />
              )}
            </div>
            <div className="weixin-pairing-copy">
              <span>{t('连接状态')}</span>
              <h3>{presentation.title}</h3>
              <p>{loginError || presentation.detail}</p>
              {loginStatus === 'need_verifycode' && (
                <div className="weixin-verify">
                  <Input
                    autoFocus
                    value={verifyCode}
                    onChange={(event) => setVerifyCode(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !guardComposition(event.nativeEvent))
                        void submitVerifyCode()
                    }}
                    placeholder={t('手机上显示的数字')}
                  />
                  <Button variant="primary" size="sm" onClick={() => void submitVerifyCode()}>
                    {t('继续连接')}
                  </Button>
                </div>
              )}
              {loginStatus !== 'confirmed' && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!value.enabled || starting || saving}
                  onClick={() => void startLogin()}
                >
                  <RefreshCw size={13} />
                  {t(qrImage ? '刷新二维码' : '重新生成二维码')}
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
      <section className="weixin-limits">
        <Field
          label={t('下载上限（MB）')}
          hint={t(
            '入站图片、文件和视频单个附件的下载上限；超过时跳过下载并在消息中标注大小与上限，范围 1–10000。',
          )}
        >
          {(control) => (
            <Input
              {...control}
              type="number"
              min={1}
              max={10000}
              step={1}
              aria-label={t('下载上限（MB）')}
              value={value.max_download_mb ?? 200}
              onChange={(event) => change('max_download_mb', Number(event.target.value))}
            />
          )}
        </Field>
        <Field
          label={t('上传上限（MB）')}
          hint={t('出站图片、视频和普通文件单个附件的上传上限；超过时拒绝发送，范围 1–10000。')}
        >
          {(control) => (
            <Input
              {...control}
              type="number"
              min={1}
              max={10000}
              step={1}
              aria-label={t('上传上限（MB）')}
              value={value.max_upload_mb ?? 200}
              onChange={(event) => change('max_upload_mb', Number(event.target.value))}
            />
          )}
        </Field>
        <Field
          label={t('上传超时（秒）')}
          hint={t('单个附件每次 CDN 上传的等待上限；传输失败最多重试 3 次，范围 1–3600。')}
        >
          {(control) => (
            <Input
              {...control}
              type="number"
              min={1}
              max={3600}
              step={1}
              aria-label={t('上传超时（秒）')}
              value={value.upload_timeout_seconds ?? 300}
              onChange={(event) => change('upload_timeout_seconds', Number(event.target.value))}
            />
          )}
        </Field>
      </section>
      <div className="weixin-account-list">
        {connections.length ? (
          connections.map((connection: Json) => (
            <article key={connection.bot_instance_id}>
              <div className="weixin-account-mark">
                <UserRound size={18} />
              </div>
              <div className="weixin-account-copy">
                <Input
                  aria-label={t('连接名称')}
                  defaultValue={connection.display_name || ''}
                  onBlur={(event) => {
                    if (event.target.value !== (connection.display_name || ''))
                      void updateConnection(connection.bot_instance_id, {
                        display_name: event.target.value,
                      })
                  }}
                  placeholder={t('给这个 ClawBot 连接命名')}
                />
                <code>{connection.bot_instance_id}</code>
                <small>
                  {connection.weixin_user_id
                    ? t('登录微信 ID：{{id}}', { id: connection.weixin_user_id })
                    : t('微信账号标识未返回')}
                </small>
              </div>
              <Switch
                checked={connection.enabled !== false}
                onChange={(event) =>
                  void updateConnection(connection.bot_instance_id, {
                    enabled: event.target.checked,
                  })
                }
              >
                {t(connection.enabled !== false ? '在线' : '停用')}
              </Switch>
              <IconButton
                size="sm"
                variant="ghost"
                className="danger-icon"
                aria-label={t('移除连接')}
                onClick={() => void removeConnection(connection)}
                title={t('移除连接')}
              >
                <Trash2 size={15} />
              </IconButton>
            </article>
          ))
        ) : (
          <EmptyState
            className="provider-empty"
            message={t('还没有 ClawBot 连接。点击“扫码连接微信”添加第一个连接。')}
          />
        )}
      </div>
    </div>
  )
}
