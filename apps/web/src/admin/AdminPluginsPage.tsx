import { useMemo, useState } from 'react'
import { Power, RefreshCw, RotateCcw, ShieldAlert } from 'lucide-react'
import { ConfirmDialog, NoticeBanner, SettingsRow } from '@coworker/ui/patterns'
import { Button, EmptyState, Tag, type TagTone } from '@coworker/ui/primitives'
import { formatDateTime } from '../lib/dateTime'
import { t, useAdminI18n } from '../i18n/admin'
import { usePageChrome } from './pageChrome'
import {
  usePluginRuntime,
  type PluginLifecycleState,
  type PluginStatusItem,
  type PluginsResponse,
} from './pluginRuntime'
import { api, Loading, Panel, useLoad } from './primitives'

function stateBadge(state: PluginLifecycleState): { label: string; tone: TagTone } {
  switch (state) {
    case 'active':
      return { label: '运行中', tone: 'success' }
    case 'disabled':
      return { label: '已停用', tone: 'neutral' }
    case 'waiting_deps':
      return { label: '等待依赖', tone: 'warning' }
    case 'starting':
      return { label: '启动中', tone: 'info' }
    case 'stopping':
      return { label: '停止中', tone: 'warning' }
    case 'degraded':
      return { label: '异常降级', tone: 'danger' }
    case 'failed':
      return { label: '运行失败', tone: 'danger' }
    case 'rejected':
      return { label: '已拒载', tone: 'danger' }
    case 'stopped':
      return { label: '已停止', tone: 'neutral' }
    default:
      return { label: '已注册', tone: 'neutral' }
  }
}

export function PluginsPage() {
  const { language } = useAdminI18n()
  const pluginRuntime = usePluginRuntime()
  const loaded = useLoad<PluginsResponse>(() => api('/api/admin/plugins'), [])
  const [busyId, setBusyId] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [confirmDisable, setConfirmDisable] = useState<PluginStatusItem | null>(null)

  const plugins = useMemo(() => loaded.data?.plugins ?? [], [loaded.data])
  const coreProviders = useMemo(() => plugins.filter((p) => p.critical), [plugins])
  const businessPlugins = useMemo(() => plugins.filter((p) => !p.critical), [plugins])
  const activeCount = useMemo(() => plugins.filter((p) => p.state === 'active').length, [plugins])

  const actions = useMemo(
    () => (
      <>
        <Tag shape="pill" tone={activeCount > 0 ? 'success' : 'neutral'} dot>
          {t('运行中 {{active}} / {{total}}', { active: activeCount, total: plugins.length })}
        </Tag>
        <Button
          size="sm"
          onClick={() => void Promise.all([loaded.reload(), pluginRuntime.refresh()])}
          disabled={loaded.loading}
          aria-label={t('刷新')}
        >
          <RefreshCw size={14} />
          {t('刷新')}
        </Button>
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads active language
    [activeCount, plugins.length, loaded.loading, language],
  )

  usePageChrome(
    {
      description: t('管理 CoWorker 进程内外围插件的启停、重载与依赖级联状态'),
      actions,
    },
    [actions, language],
  )

  async function runAction(plugin: PluginStatusItem, verb: 'enable' | 'disable' | 'reload') {
    setBusyId(`${plugin.id}:${verb}`)
    setNotice(null)
    try {
      const encoded = encodeURIComponent(plugin.id)
      const res = await api<{ plugin: PluginStatusItem; cascaded?: string[] }>(
        `/api/admin/plugins/${encoded}/${verb}`,
        { method: 'POST' },
      )
      if (verb === 'disable' && res.cascaded && res.cascaded.length > 0) {
        setNotice({
          kind: 'success',
          text: t('已停用插件 {{id}}，并级联停用：{{deps}}', {
            id: plugin.id,
            deps: res.cascaded.join(', '),
          }),
        })
      } else if (verb === 'disable') {
        setNotice({ kind: 'success', text: t('已停用插件 {{id}}', { id: plugin.id }) })
      } else if (verb === 'enable') {
        setNotice({ kind: 'success', text: t('已启用插件 {{id}}', { id: plugin.id }) })
      } else {
        setNotice({ kind: 'success', text: t('已重载插件 {{id}}', { id: plugin.id }) })
      }
      await Promise.all([loaded.reload(), pluginRuntime.refresh()])
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('操作失败'),
      })
    } finally {
      setBusyId('')
      setConfirmDisable(null)
    }
  }

  if (loaded.loading && !loaded.data) {
    return <Loading error={loaded.error} />
  }

  const externalAllowed = Boolean(loaded.data?.external_allowed)
  const hostEnabled = loaded.data?.host_enabled !== false

  function renderPluginRow(plugin: PluginStatusItem) {
    const badge = stateBadge(plugin.state)
    const isBusy = busyId.startsWith(`${plugin.id}:`)
    const metaParts: string[] = [
      `${plugin.id} · v${plugin.version}`,
      plugin.trustTier === 'builtin' ? t('内置插件') : t('本地扩展'),
    ]
    if (plugin.parentId) {
      metaParts.push(t('隶属 {{parent}}', { parent: plugin.parentId }))
    }
    if (plugin.activeScopes && plugin.activeScopes.length > 0) {
      metaParts.push(t('作用域：{{scopes}}', { scopes: plugin.activeScopes.join(', ') }))
    }
    if (plugin.requires.length > 0) {
      metaParts.push(t('依赖：{{deps}}', { deps: plugin.requires.join(', ') }))
    }
    if (plugin.providesServices.length > 0) {
      metaParts.push(t('提供服务：{{services}}', { services: plugin.providesServices.join(', ') }))
    }

    const residualTasks = plugin.residualTasks ?? []
    const isRejected = plugin.state === 'rejected'

    return (
      <SettingsRow
        key={plugin.id}
        label={
          <span>
            <strong>{plugin.displayName}</strong> <Tag tone={badge.tone}>{t(badge.label)}</Tag>
            {plugin.critical && (
              <>
                {' '}
                <Tag tone="info">{t('核心能力')}</Tag>
              </>
            )}
          </span>
        }
        hint={
          <>
            {plugin.description && <span>{plugin.description} · </span>}
            <span>{metaParts.join(' · ')}</span>
            {plugin.cleanupTimedOut && (
              <>
                {' '}
                <Tag tone="warning">
                  {residualTasks.length > 0
                    ? t('卸载超时（残留任务：{{tasks}}）', { tasks: residualTasks.join(', ') })
                    : t('卸载超时')}
                </Tag>
              </>
            )}
            {plugin.error && (
              <>
                {' '}
                <span role="alert">
                  <Tag tone="danger">
                    {t('最近异常（{{time}}）：{{message}}', {
                      time: formatDateTime(plugin.error.since),
                      message: plugin.error.message,
                    })}
                  </Tag>
                </span>
              </>
            )}
          </>
        }
      >
        <div className="row-actions">
          {isRejected ? (
            <Tag tone="danger">{t('不可启用')}</Tag>
          ) : plugin.critical ? (
            <>
              {plugin.enabled && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => void runAction(plugin, 'reload')}
                >
                  <RotateCcw size={14} />
                  {t('重载')}
                </Button>
              )}
              <Tag tone="neutral">{t('核心受保护')}</Tag>
            </>
          ) : (
            <>
              {plugin.enabled && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => void runAction(plugin, 'reload')}
                >
                  <RotateCcw size={14} />
                  {t('重载')}
                </Button>
              )}
              {plugin.enabled ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => {
                    if (plugin.cascadeDependents.length > 0) {
                      setConfirmDisable(plugin)
                    } else {
                      void runAction(plugin, 'disable')
                    }
                  }}
                >
                  <Power size={14} />
                  {t('停用')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={isBusy}
                  onClick={() => void runAction(plugin, 'enable')}
                >
                  <Power size={14} />
                  {t('启用')}
                </Button>
              )}
            </>
          )}
        </div>
      </SettingsRow>
    )
  }

  return (
    <div className="page-stack">
      {notice && (
        <NoticeBanner
          tone={notice.kind === 'error' ? 'danger' : 'success'}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </NoticeBanner>
      )}

      {loaded.error && (
        <NoticeBanner tone="danger" role="alert">
          {loaded.error}
        </NoticeBanner>
      )}

      <Panel
        title="运行时插件列表"
        note="停用内置或本地插件会立即回收其注册的路由、工具、信道与定时器，并持久化到本地管理员配置。"
      >
        {!hostEnabled ? (
          <EmptyState message={`${t('插件宿主未启用')} — ${t('当前服务实例未挂载插件运行时。')}`} />
        ) : businessPlugins.length === 0 ? (
          <EmptyState
            message={`${t('暂无已注册插件')} — ${t('当前进程中尚未注册任何外围插件。')}`}
          />
        ) : (
          <div className="settings-list">{businessPlugins.map(renderPluginRow)}</div>
        )}
      </Panel>

      {hostEnabled && coreProviders.length > 0 && (
        <Panel
          title="核心能力提供者"
          note="提供 Core、Channels、I18n 与 Server 等运行时基础服务，随宿主自动装配且不可停用。"
        >
          <div className="settings-list">{coreProviders.map(renderPluginRow)}</div>
        </Panel>
      )}

      <Panel
        title="外部本地插件安全边界"
        note="外部本地插件与 CoWorker 运行在同一 Node.js 进程中，拥有本机进程同等信任级别，默认关闭。"
      >
        <SettingsRow
          label={t('外部白名单加载状态')}
          hint={t(
            '需同时配置环境变量 COWORKER_ALLOW_EXTERNAL_PLUGINS=1 与显式白名单 plugins.external（不支持自动扫描目录或通配符）。',
          )}
        >
          <Tag tone={externalAllowed ? 'warning' : 'neutral'}>
            <ShieldAlert size={12} />{' '}
            {t(externalAllowed ? '已允许白名单加载' : '已关闭（仅内置插件）')}
          </Tag>
        </SettingsRow>
      </Panel>

      {confirmDisable && (
        <ConfirmDialog
          title={t('确认停用插件 {{name}}？', { name: confirmDisable.displayName })}
          confirmLabel={t('确认停用')}
          cancelLabel={t('取消')}
          busy={busyId === `${confirmDisable.id}:disable`}
          onDismiss={() => setConfirmDisable(null)}
          onConfirm={() => void runAction(confirmDisable, 'disable')}
        >
          <p>{t('停用 {{id}} 将同时级联停用以下下游或嵌套插件：', { id: confirmDisable.id })}</p>
          <ul>
            {confirmDisable.cascadeDependents.map((depId) => (
              <li key={depId}>
                <code>{depId}</code>
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  )
}
