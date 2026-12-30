import { useMemo, useState } from 'react'
import { Power, RefreshCw, RotateCcw, Search, ShieldAlert } from 'lucide-react'
import { ConfirmDialog, NoticeBanner } from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  SearchField,
  SegmentedControl,
  Tag,
  type TagTone,
} from '@coworker/ui/primitives'
import { formatDateTime } from '../lib/dateTime'
import { t, useAdminI18n } from '../i18n/admin'
import { usePageChrome } from './pageChrome'
import {
  usePluginRuntime,
  type PluginLifecycleState,
  type PluginStatusItem,
  type PluginsResponse,
} from './pluginRuntime'
import type { UiManifestPluginEntry } from '@coworker/web-contracts'
import { useWebPluginHost, useWebPluginHostSnapshot } from '../runtime/WebPluginHostContext'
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

/** Coarse grouping so the flat runtime list stays scannable as plugins grow. */
type PluginCategory = 'channels' | 'network' | 'im' | 'tools' | 'other'

const CATEGORY_ORDER: readonly PluginCategory[] = ['channels', 'network', 'im', 'tools', 'other']

const CATEGORY_LABELS: Record<PluginCategory, string> = {
  channels: '消息信道',
  network: '网络接入',
  im: '消息与协作',
  tools: '领域工具',
  other: '其他扩展',
}

function pluginCategory(
  plugin: PluginStatusItem,
  manifestEntries: readonly UiManifestPluginEntry[],
): PluginCategory {
  if (
    manifestEntries.some(
      (item) => item.channelMeta || item.declarativeConfig?.settingsGroup === 'channels',
    ) ||
    plugin.requires.includes('channels:registry')
  ) {
    return 'channels'
  }
  if (
    manifestEntries.some((item) => item.declarativeConfig?.settingsGroup === 'network') ||
    plugin.providesServices.some(
      (svc) => svc === 'server:relay_status' || svc === 'server:tunnel_status',
    )
  ) {
    return 'network'
  }
  if (
    plugin.providesServices.some((svc) => svc.endsWith('.runtime')) ||
    plugin.requires.includes('core:attention')
  ) {
    return 'im'
  }
  if (
    manifestEntries.some((item) => item.declarativeConfig?.settingsGroup === 'tools') ||
    plugin.requires.includes('core:tools')
  ) {
    return 'tools'
  }
  return 'other'
}

type StatusFilter = 'all' | 'active' | 'inactive' | 'attention'

const ATTENTION_STATES = new Set<PluginLifecycleState>(['failed', 'rejected', 'degraded'])

function matchesStatusFilter(plugin: PluginStatusItem, filter: StatusFilter): boolean {
  if (filter === 'active') return plugin.state === 'active'
  if (filter === 'inactive') return !plugin.enabled
  if (filter === 'attention') {
    return (
      ATTENTION_STATES.has(plugin.state) || Boolean(plugin.error) || plugin.cleanupTimedOut === true
    )
  }
  return true
}

function matchesQuery(plugin: PluginStatusItem, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    plugin.displayName.toLowerCase().includes(needle) ||
    plugin.id.toLowerCase().includes(needle) ||
    (plugin.description ?? '').toLowerCase().includes(needle)
  )
}

export function PluginsPage() {
  const { language } = useAdminI18n()
  const pluginRuntime = usePluginRuntime()
  const webPluginHost = useWebPluginHost()
  const webHostSnapshot = useWebPluginHostSnapshot()
  const loaded = useLoad<PluginsResponse>(() => api('/api/admin/plugins'), [])
  const [busyId, setBusyId] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [confirmDisable, setConfirmDisable] = useState<PluginStatusItem | null>(null)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const plugins = useMemo(() => loaded.data?.plugins ?? [], [loaded.data])
  const coreProviders = useMemo(() => plugins.filter((p) => p.critical), [plugins])
  const businessPlugins = useMemo(() => plugins.filter((p) => !p.critical), [plugins])
  const activeCount = useMemo(() => plugins.filter((p) => p.state === 'active').length, [plugins])
  const localPlugins = useMemo(() => plugins.filter((p) => p.trustTier === 'local'), [plugins])

  const grouped = useMemo(() => {
    const out = new Map<PluginCategory, PluginStatusItem[]>()
    for (const plugin of businessPlugins) {
      if (!matchesStatusFilter(plugin, statusFilter)) continue
      if (!matchesQuery(plugin, query)) continue
      const manifestEntries = webHostSnapshot.manifestPlugins.filter(
        (item) => item.id === plugin.id,
      )
      const category = pluginCategory(plugin, manifestEntries)
      const bucket = out.get(category) ?? []
      bucket.push(plugin)
      out.set(category, bucket)
    }
    return out
  }, [businessPlugins, statusFilter, query, webHostSnapshot.manifestPlugins])
  const filteredTotal = useMemo(
    () => [...grouped.values()].reduce((sum, items) => sum + items.length, 0),
    [grouped],
  )

  const actions = useMemo(
    () => (
      <>
        <Tag shape="pill" tone={activeCount > 0 ? 'success' : 'neutral'} dot>
          {t('运行中 {{active}} / {{total}}', { active: activeCount, total: plugins.length })}
        </Tag>
        <Button
          size="sm"
          onClick={() =>
            void Promise.all([
              loaded.reload(),
              pluginRuntime.refresh(),
              webPluginHost?.loader.refresh(),
            ])
          }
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
      await Promise.all([loaded.reload(), pluginRuntime.refresh(), webPluginHost?.loader.refresh()])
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

  function renderActions(plugin: PluginStatusItem) {
    const isBusy = busyId.startsWith(`${plugin.id}:`)
    const isRejected = plugin.state === 'rejected'
    if (isRejected) {
      return <Tag tone="danger">{t('不可启用')}</Tag>
    }
    return (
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
        {plugin.critical ? (
          <Tag tone="neutral">{t('核心受保护')}</Tag>
        ) : plugin.enabled ? (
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
    )
  }

  /** Meta facts as compact chips: identity, frontend mount state, lifecycle wiring, and impact hints. */
  function renderMeta(plugin: PluginStatusItem) {
    const residualTasks = plugin.residualTasks ?? []
    const manifestEntries = webHostSnapshot.manifestPlugins.filter((item) => item.id === plugin.id)
    const runtimeRecord = webHostSnapshot.runtimeById.get(plugin.id)
    const hasTier1 = manifestEntries.some((item) =>
      Boolean(item.declarativeConfig || item.channelMeta),
    )
    const hasTier2 = Boolean(runtimeRecord?.entryUrl || runtimeRecord?.phase === 'incompatible')
    const hasTier3 = manifestEntries.some((item) => Boolean(item.standalonePage))
    const surfaces = new Set<'admin' | 'public'>()
    for (const item of manifestEntries) {
      if (item.surface === 'both') {
        surfaces.add('admin')
        surfaces.add('public')
      } else {
        surfaces.add(item.surface)
      }
    }
    return (
      <div className="plugin-card-meta">
        <code className="plugin-meta-id">{plugin.id}</code>
        <span className="plugin-meta-item">v{plugin.version}</span>
        {hasTier1 && <Tag tone="neutral">{t('Tier 1 声明式')}</Tag>}
        {hasTier2 && runtimeRecord?.phase === 'active' && (
          <Tag tone="success">{t('Tier 2 运行中')}</Tag>
        )}
        {hasTier2 && runtimeRecord?.phase === 'loading' && (
          <Tag tone="info">{t('Tier 2 加载中')}</Tag>
        )}
        {hasTier2 && runtimeRecord?.phase === 'incompatible' && (
          <Tag tone="danger">{t('前端版本不兼容')}</Tag>
        )}
        {hasTier2 &&
          runtimeRecord?.phase !== 'incompatible' &&
          (runtimeRecord?.phase === 'load_failed' || Boolean(runtimeRecord?.error)) && (
            <>
              <Tag tone="danger">{t('前端加载失败')}</Tag>
              {runtimeRecord?.error && (
                <span role="alert">
                  <Tag tone="danger">{runtimeRecord.error}</Tag>
                </span>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={!webPluginHost}
                onClick={() => void webPluginHost?.loader.reloadPlugin(plugin.id)}
              >
                <RotateCcw size={13} />
                {t('重试加载')}
              </Button>
            </>
          )}
        {hasTier3 && <Tag tone="accent">{t('Tier 3 整页')}</Tag>}
        {[...surfaces].map((surface) => (
          <Tag key={surface} tone={surface === 'public' ? 'info' : 'neutral'}>
            {surface}
          </Tag>
        ))}
        {plugin.parentId && (
          <span className="plugin-meta-item">
            {t('隶属 {{parent}}', { parent: plugin.parentId })}
          </span>
        )}
        {plugin.activeScopes && plugin.activeScopes.length > 0 && (
          <span className="plugin-meta-item">
            {t('作用域：{{scopes}}', { scopes: plugin.activeScopes.join(', ') })}
          </span>
        )}
        {plugin.requires.length > 0 && (
          <span className="plugin-meta-chips">
            <span className="plugin-meta-label">{t('依赖')}</span>
            {plugin.requires.map((dep) => (
              <code key={dep}>{dep}</code>
            ))}
          </span>
        )}
        {plugin.providesServices.length > 0 && (
          <span className="plugin-meta-chips">
            <span className="plugin-meta-label">{t('提供服务')}</span>
            {plugin.providesServices.map((svc) => (
              <code key={svc}>{svc}</code>
            ))}
          </span>
        )}
        {!plugin.critical && plugin.cascadeDependents.length > 0 && (
          <Tag tone="warning">
            {t('停用将级联 {{count}} 个插件', { count: plugin.cascadeDependents.length })}
          </Tag>
        )}
        {plugin.cleanupTimedOut && (
          <Tag tone="warning">
            {residualTasks.length > 0
              ? t('卸载超时（残留任务：{{tasks}}）', { tasks: residualTasks.join(', ') })
              : t('卸载超时')}
          </Tag>
        )}
        {plugin.error && (
          <span role="alert">
            <Tag tone="danger">
              {t('最近异常（{{time}}）：{{message}}', {
                time: formatDateTime(plugin.error.since),
                message: plugin.error.message,
              })}
            </Tag>
          </span>
        )}
      </div>
    )
  }

  function renderPluginCard(plugin: PluginStatusItem) {
    const badge = stateBadge(plugin.state)
    return (
      <article key={plugin.id} className="plugin-card" data-inactive={!plugin.enabled}>
        <header className="plugin-card-head">
          <div className="plugin-card-title">
            <Tag shape="pill" tone={badge.tone} dot>
              {t(badge.label)}
            </Tag>
            <strong>{plugin.displayName}</strong>
            {plugin.critical && <Tag tone="info">{t('核心能力')}</Tag>}
            <Tag tone="neutral">
              {plugin.trustTier === 'builtin' ? t('内置插件') : t('本地扩展')}
            </Tag>
          </div>
          <div className="row-actions">{renderActions(plugin)}</div>
        </header>
        {plugin.description && <p className="plugin-card-desc">{plugin.description}</p>}
        {renderMeta(plugin)}
      </article>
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
          <>
            <div className="plugin-toolbar">
              <SearchField
                className="plugin-search"
                aria-label={t('搜索插件名称、ID 或描述')}
                value={query}
                onChange={setQuery}
                placeholder={t('搜索插件名称、ID 或描述')}
                decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
              />
              <SegmentedControl
                className="plugin-status-filter"
                label={t('状态筛选')}
                value={statusFilter}
                onChange={(next) => setStatusFilter(next as StatusFilter)}
                options={[
                  { value: 'all', label: t('全部') },
                  { value: 'active', label: t('运行中') },
                  { value: 'inactive', label: t('未启用') },
                  { value: 'attention', label: t('异常') },
                ]}
              />
            </div>
            {filteredTotal === 0 ? (
              <EmptyState
                message={`${t('没有匹配的插件')} — ${t('调整搜索词或状态筛选后重试。')}`}
              />
            ) : (
              CATEGORY_ORDER.map((category) => {
                const items = grouped.get(category)
                if (!items || items.length === 0) return null
                return (
                  <section key={category} className="plugin-group">
                    <header className="plugin-group-head">
                      <h4>{t(CATEGORY_LABELS[category])}</h4>
                      <span className="plugin-group-count">{items.length}</span>
                    </header>
                    <div className="plugin-group-list">{items.map(renderPluginCard)}</div>
                  </section>
                )
              })
            )}
          </>
        )}
      </Panel>

      {hostEnabled && coreProviders.length > 0 && (
        <Panel
          title="核心能力提供者"
          note="提供 Core、Channels、I18n 与 Server 等运行时基础服务，随宿主自动装配且不可停用。"
        >
          <div className="plugin-group-list">{coreProviders.map(renderPluginCard)}</div>
        </Panel>
      )}

      <Panel
        title="外部本地插件安全边界"
        note="外部本地插件与 CoWorker 运行在同一 Node.js 进程中，拥有本机进程同等信任级别，默认关闭。"
      >
        <div className="plugin-boundary">
          <div className="plugin-boundary-status">
            <Tag tone={externalAllowed ? 'warning' : 'neutral'}>
              <ShieldAlert size={12} />
              {t(externalAllowed ? '已允许白名单加载' : '已关闭（仅内置插件）')}
            </Tag>
            <span className="plugin-boundary-summary">
              {externalAllowed
                ? t('外部白名单已开启，仅加载显式列出的条目。')
                : t('外部白名单加载未开启。')}
            </span>
          </div>
          {!externalAllowed && (
            <div className="plugin-boundary-enable">
              <span className="plugin-meta-label">{t('开启方式（需同时满足）')}</span>
              <ol className="plugin-boundary-steps">
                <li>
                  {t(
                    '设置环境变量 COWORKER_ALLOW_EXTERNAL_PLUGINS=1（或配置 PLUGINS__ALLOW_EXTERNAL=true）。',
                  )}
                </li>
                <li>
                  {t(
                    '在 PLUGINS__EXTERNAL 或 admin_config.json 的 plugins.external 中显式列出本地绝对路径或已安装包名（不支持自动扫描目录或通配符）。',
                  )}
                </li>
              </ol>
            </div>
          )}
          {localPlugins.length > 0 && (
            <div className="plugin-meta-chips">
              <span className="plugin-meta-label">{t('已加载的外部插件')}</span>
              {localPlugins.map((item) => (
                <code key={item.id}>{item.id}</code>
              ))}
            </div>
          )}
        </div>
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
