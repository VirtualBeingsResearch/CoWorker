import { ac } from './adminStyles'
import { useMemo, useState } from 'react'
import { BookOpen, Power, RefreshCw, RotateCcw, Search, ShieldAlert } from 'lucide-react'
import { ConfirmDialog, NoticeBanner } from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  SearchField,
  SegmentedControl,
  Tag,
  type TagTone,
} from '@coworker/ui/primitives'
import { useDateTime } from '../lib/DateTimeContext'
import { useAdminI18n, type AdminLanguage } from '../i18n/admin'
import { usePageChrome } from './pageChrome'
import {
  usePluginRuntime,
  type PluginLifecycleState,
  type PluginStatusItem,
  type PluginsResponse,
} from './pluginRuntime'
import type { UiManifestPluginEntry } from '@coworker/web-contracts'
import { useWebPluginHost, useWebPluginHostSnapshot } from '../runtime/WebPluginHostContext'
import { PluginDocsDrawer } from './PluginDocsDrawer'
import { api, Loading, Panel, useLoad } from './primitives'

function safeDocsUrl(raw: string | undefined): string | null {
  if (!raw || raw.trim() !== raw) return null
  for (const char of raw) {
    const code = char.charCodeAt(0)
    if (code <= 0x20 || code === 0x7f) return null
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    if (!/^https?:\/\//i.test(raw)) return null
    try {
      const parsed = new URL(raw)
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? raw : null
    } catch {
      return null
    }
  }
  if (raw.startsWith('//') || raw.includes('\\')) return null
  const pathPart = raw.split(/[?#]/, 1)[0] ?? ''
  return pathPart.split('/').some((segment) => segment === '..') ? null : raw
}

function stateBadge(state: PluginLifecycleState): { label: string; tone: TagTone } {
  switch (state) {
    case 'active':
      return { label: 'common.running', tone: 'success' }
    case 'disabled':
      return { label: 'plugins.disabled_2', tone: 'neutral' }
    case 'waiting_deps':
      return { label: 'plugins.waiting_for_dependencies', tone: 'warning' }
    case 'starting':
      return { label: 'plugins.starting', tone: 'info' }
    case 'stopping':
      return { label: 'plugins.stopping', tone: 'warning' }
    case 'degraded':
      return { label: 'plugins.degraded', tone: 'danger' }
    case 'failed':
      return { label: 'plugins.failed', tone: 'danger' }
    case 'rejected':
      return { label: 'plugins.rejected', tone: 'danger' }
    case 'stopped':
      return { label: 'plugins.stopped', tone: 'neutral' }
    default:
      return { label: 'plugins.registered', tone: 'neutral' }
  }
}

/** Coarse grouping so the flat runtime list stays scannable as plugins grow. */
type PluginCategory = 'channels' | 'network' | 'im' | 'tools' | 'other'

const CATEGORY_ORDER: readonly PluginCategory[] = ['channels', 'network', 'im', 'tools', 'other']

const CATEGORY_LABELS: Record<string, string> = {
  channels: 'plugins.messaging_channels',
  network: 'plugins.network_access',
  im: 'plugins.messaging_collaboration',
  tools: 'plugins.domain_tools',
  other: 'plugins.other_extensions',
}

function localizedPluginText(
  plugin: PluginStatusItem,
  language: AdminLanguage,
  field: 'displayName' | 'description',
): string {
  const locale = language === 'zh' ? 'zh-CN' : 'en'
  if (field === 'displayName') {
    return plugin.localizedDisplayName?.[locale]?.trim() || plugin.displayName
  }
  return plugin.localizedDescription?.[locale]?.trim() || plugin.description || ''
}

function pluginCategory(
  plugin: PluginStatusItem,
  manifestEntries: readonly UiManifestPluginEntry[],
): string {
  const declared = plugin.category?.trim()
  if (declared) return declared
  if (
    manifestEntries.some(
      (item) => item.channelMeta || item.declarativeConfig?.settingsGroup === 'channels',
    ) ||
    plugin.requires.includes('channels:registry')
  ) {
    return 'channels'
  }
  if (manifestEntries.some((item) => item.declarativeConfig?.settingsGroup === 'network')) {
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

function matchesQuery(plugin: PluginStatusItem, query: string, language: AdminLanguage): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    localizedPluginText(plugin, language, 'displayName').toLowerCase().includes(needle) ||
    plugin.id.toLowerCase().includes(needle) ||
    localizedPluginText(plugin, language, 'description').toLowerCase().includes(needle)
  )
}

export function PluginsPage() {
  const { formatDateTime } = useDateTime()
  const { language, t } = useAdminI18n()
  const pluginRuntime = usePluginRuntime()
  const webPluginHost = useWebPluginHost()
  const webHostSnapshot = useWebPluginHostSnapshot()
  const loaded = useLoad<PluginsResponse>(() => api('/api/admin/plugins'), [])
  const [busyId, setBusyId] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [confirmDisable, setConfirmDisable] = useState<PluginStatusItem | null>(null)
  const [docsPlugin, setDocsPlugin] = useState<PluginStatusItem | null>(null)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const plugins = useMemo(() => loaded.data?.plugins ?? [], [loaded.data])
  const coreProviders = useMemo(() => plugins.filter((p) => p.critical), [plugins])
  const businessPlugins = useMemo(() => plugins.filter((p) => !p.critical), [plugins])
  const activeCount = useMemo(() => plugins.filter((p) => p.state === 'active').length, [plugins])
  const localPlugins = useMemo(() => plugins.filter((p) => p.trustTier === 'local'), [plugins])

  const grouped = useMemo(() => {
    const out = new Map<string, PluginStatusItem[]>()
    for (const plugin of businessPlugins) {
      if (!matchesStatusFilter(plugin, statusFilter)) continue
      if (!matchesQuery(plugin, query, language)) continue
      const manifestEntries = webHostSnapshot.manifestPlugins.filter(
        (item) => item.id === plugin.id,
      )
      const category = pluginCategory(plugin, manifestEntries)
      const bucket = out.get(category) ?? []
      bucket.push(plugin)
      out.set(category, bucket)
    }
    return out
  }, [businessPlugins, statusFilter, query, language, webHostSnapshot.manifestPlugins])
  const orderedCategories = useMemo(() => {
    const rank = (category: string): number => {
      const index = (CATEGORY_ORDER as readonly string[]).indexOf(category)
      return index === -1 ? CATEGORY_ORDER.length : index
    }
    return [...grouped.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  }, [grouped])
  const filteredTotal = useMemo(
    () => [...grouped.values()].reduce((sum, items) => sum + items.length, 0),
    [grouped],
  )

  const actions = useMemo(
    () => (
      <>
        <Tag shape="pill" tone={activeCount > 0 ? 'success' : 'neutral'} dot>
          {t('plugins.active_active_total', { active: activeCount, total: plugins.length })}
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
          aria-label={t('common.refresh')}
        >
          <RefreshCw size={14} />
          {t('common.refresh')}
        </Button>
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads active language
    [activeCount, plugins.length, loaded.loading, language],
  )

  usePageChrome(
    {
      description: t('plugins.manage_coworker_in_process_plugin_enablement'),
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
          text: t('plugins.disabled_plugin_id_and_cascaded_stop_to_deps', {
            id: plugin.id,
            deps: res.cascaded.join(', '),
          }),
        })
      } else if (verb === 'disable') {
        setNotice({ kind: 'success', text: t('plugins.disabled_plugin_id', { id: plugin.id }) })
      } else if (verb === 'enable') {
        setNotice({ kind: 'success', text: t('plugins.enabled_plugin_id', { id: plugin.id }) })
      } else {
        setNotice({ kind: 'success', text: t('plugins.reloaded_plugin_id', { id: plugin.id }) })
      }
      await Promise.all([loaded.reload(), pluginRuntime.refresh(), webPluginHost?.loader.refresh()])
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('common.operation_failed'),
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

  function openDocs(plugin: PluginStatusItem, docsUrl: string) {
    if (plugin.trustTier === 'builtin') {
      setDocsPlugin(plugin)
      return
    }
    window.open(docsUrl, '_blank', 'noopener,noreferrer')
  }

  function renderActions(plugin: PluginStatusItem) {
    const isBusy = busyId.startsWith(`${plugin.id}:`)
    const isRejected = plugin.state === 'rejected'
    const docsUrl = safeDocsUrl(plugin.docsUrl)
    const docsAction = docsUrl ? (
      <Button size="sm" variant="ghost" onClick={() => openDocs(plugin, docsUrl)}>
        <BookOpen size={14} />
        {t('plugins.view_documentation')}
      </Button>
    ) : null
    if (isRejected) {
      return (
        <>
          {docsAction}
          <Tag tone="danger">{t('plugins.cannot_enable')}</Tag>
        </>
      )
    }
    return (
      <>
        {docsAction}
        {plugin.enabled && (
          <Button
            size="sm"
            variant="ghost"
            disabled={isBusy}
            onClick={() => void runAction(plugin, 'reload')}
          >
            <RotateCcw size={14} />
            {t('plugins.reload')}
          </Button>
        )}
        {plugin.critical ? (
          <Tag tone="neutral">{t('plugins.protected')}</Tag>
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
            {t('plugins.disabled')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={isBusy}
            onClick={() => void runAction(plugin, 'enable')}
          >
            <Power size={14} />
            {t('plugins.enabled')}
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
      <div className={ac('plugin-card-meta')}>
        <code className={ac('plugin-meta-id')}>{plugin.id}</code>
        <span className={ac('plugin-meta-item')}>v{plugin.version}</span>
        {hasTier1 && <Tag tone="neutral">{t('plugins.tier_1_declarative')}</Tag>}
        {hasTier2 && runtimeRecord?.phase === 'active' && (
          <Tag tone="success">{t('plugins.tier_2_active')}</Tag>
        )}
        {hasTier2 && runtimeRecord?.phase === 'loading' && (
          <Tag tone="info">{t('plugins.tier_2_loading')}</Tag>
        )}
        {hasTier2 && runtimeRecord?.phase === 'incompatible' && (
          <Tag tone="danger">{t('plugins.incompatible_web_api')}</Tag>
        )}
        {hasTier2 &&
          runtimeRecord?.phase !== 'incompatible' &&
          (runtimeRecord?.phase === 'load_failed' || Boolean(runtimeRecord?.error)) && (
            <>
              <Tag tone="danger">{t('plugins.web_bundle_failed')}</Tag>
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
                {t('plugins.retry_load')}
              </Button>
            </>
          )}
        {hasTier3 && <Tag tone="accent">{t('plugins.tier_3_standalone')}</Tag>}
        {[...surfaces].map((surface) => (
          <Tag key={surface} tone={surface === 'public' ? 'info' : 'neutral'}>
            {surface}
          </Tag>
        ))}
        {plugin.parentId && (
          <span className={ac('plugin-meta-item')}>
            {t('plugins.mounted_under_parent', { parent: plugin.parentId })}
          </span>
        )}
        {plugin.activeScopes && plugin.activeScopes.length > 0 && (
          <span className={ac('plugin-meta-item')}>
            {t('plugins.scopes_scopes', { scopes: plugin.activeScopes.join(', ') })}
          </span>
        )}
        {plugin.requires.length > 0 && (
          <span className={ac('plugin-meta-chips')}>
            <span className={ac('plugin-meta-label')}>{t('plugins.requires')}</span>
            {plugin.requires.map((dep) => (
              <code key={dep}>{dep}</code>
            ))}
          </span>
        )}
        {plugin.providesServices.length > 0 && (
          <span className={ac('plugin-meta-chips')}>
            <span className={ac('plugin-meta-label')}>{t('plugins.provides')}</span>
            {plugin.providesServices.map((svc) => (
              <code key={svc}>{svc}</code>
            ))}
          </span>
        )}
        {!plugin.critical && plugin.cascadeDependents.length > 0 && (
          <Tag tone="warning">
            {t('plugins.disabling_cascades_to_count_plugin_s', {
              count: plugin.cascadeDependents.length,
            })}
          </Tag>
        )}
        {plugin.cleanupTimedOut && (
          <Tag tone="warning">
            {residualTasks.length > 0
              ? t('plugins.cleanup_timed_out_residual_tasks_tasks', {
                  tasks: residualTasks.join(', '),
                })
              : t('plugins.cleanup_timed_out')}
          </Tag>
        )}
        {plugin.error && (
          <span role="alert">
            <Tag tone="danger">
              {t('plugins.last_error_time_message', {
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
    const title = localizedPluginText(plugin, language, 'displayName')
    const description = localizedPluginText(plugin, language, 'description')
    return (
      <article key={plugin.id} className={ac('plugin-card')} data-inactive={!plugin.enabled}>
        <header className={ac('plugin-card-head')}>
          <div className={ac('plugin-card-title')}>
            <Tag shape="pill" tone={badge.tone} dot>
              {t(badge.label)}
            </Tag>
            <strong>{title}</strong>
            {plugin.critical && <Tag tone="info">{t('plugins.core')}</Tag>}
            <Tag tone="neutral">
              {plugin.trustTier === 'builtin' ? t('plugins.built_in') : t('plugins.local')}
            </Tag>
          </div>
          <div className={ac('row-actions')}>{renderActions(plugin)}</div>
        </header>
        {description && <p className={ac('plugin-card-desc')}>{description}</p>}
        {renderMeta(plugin)}
      </article>
    )
  }

  return (
    <div className={ac('page-stack')}>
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

      <Panel title="plugins.runtime_plugins" note="plugins.disabling_a_built_in_or_local_plugin">
        {!hostEnabled ? (
          <EmptyState
            message={`${t('plugins.plugin_host_is_not_enabled')} — ${t('plugins.no_plugin_runtime_is_attached_to_this_server')}`}
          />
        ) : businessPlugins.length === 0 ? (
          <EmptyState
            message={`${t('plugins.no_plugins_registered')} — ${t('plugins.no_outer_plugins_are_registered_in_this_process')}`}
          />
        ) : (
          <>
            <div className={ac('plugin-toolbar')}>
              <SearchField
                className={ac('plugin-search')}
                aria-label={t('plugins.search_plugins_by_name_id_or_description')}
                value={query}
                onChange={setQuery}
                placeholder={t('plugins.search_plugins_by_name_id_or_description')}
                decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
              />
              <SegmentedControl
                className={ac('plugin-status-filter')}
                label={t('plugins.status_filter')}
                value={statusFilter}
                onChange={(next) => setStatusFilter(next as StatusFilter)}
                options={[
                  { value: 'all', label: t('common.all') },
                  { value: 'active', label: t('common.running') },
                  { value: 'inactive', label: t('common.disabled_2') },
                  { value: 'attention', label: t('common.failed_2') },
                ]}
              />
            </div>
            {filteredTotal === 0 ? (
              <EmptyState
                message={`${t('plugins.no_plugins_match')} — ${t('plugins.adjust_the_search_term_or_status_filter_and_try')}`}
              />
            ) : (
              orderedCategories.map((category) => {
                const items = grouped.get(category)
                if (!items || items.length === 0) return null
                const labelKey = CATEGORY_LABELS[category]
                return (
                  <section key={category} className={ac('plugin-group')}>
                    <header className={ac('plugin-group-head')}>
                      <h4>{labelKey ? t(labelKey) : category}</h4>
                      <span className={ac('plugin-group-count')}>{items.length}</span>
                    </header>
                    <div className={ac('plugin-group-list')}>{items.map(renderPluginCard)}</div>
                  </section>
                )
              })
            )}
          </>
        )}
      </Panel>

      {hostEnabled && coreProviders.length > 0 && (
        <Panel
          title="plugins.core_capability_providers"
          note="plugins.provides_foundational_core_channels_i18n_and"
        >
          <div className={ac('plugin-group-list')}>{coreProviders.map(renderPluginCard)}</div>
        </Panel>
      )}

      <Panel
        title="plugins.external_local_plugin_security_boundary"
        note="plugins.external_local_plugins_run_inside_the_same_node"
      >
        <div className={ac('plugin-boundary')}>
          <div className={ac('plugin-boundary-status')}>
            <Tag tone={externalAllowed ? 'warning' : 'neutral'}>
              <ShieldAlert size={12} />
              {t(externalAllowed ? 'plugins.whitelist_enabled' : 'plugins.disabled_built_in_only')}
            </Tag>
            <span className={ac('plugin-boundary-summary')}>
              {externalAllowed
                ? t('plugins.external_whitelist_is_on_only_explicitly_listed')
                : t('plugins.external_whitelist_loading_is_off')}
            </span>
          </div>
          {!externalAllowed && (
            <div className={ac('plugin-boundary-enable')}>
              <span className={ac('plugin-meta-label')}>
                {t('plugins.how_to_enable_both_required')}
              </span>
              <ol className={ac('plugin-boundary-steps')}>
                <li>{t('plugins.set_the_environment_variable_coworker_allow')}</li>
                <li>{t('plugins.list_local_absolute_paths_or_installed_package')}</li>
              </ol>
            </div>
          )}
          {localPlugins.length > 0 && (
            <div className={ac('plugin-meta-chips')}>
              <span className={ac('plugin-meta-label')}>
                {t('plugins.loaded_external_plugins')}
              </span>
              {localPlugins.map((item) => (
                <code key={item.id}>{item.id}</code>
              ))}
            </div>
          )}
        </div>
      </Panel>

      {docsPlugin && safeDocsUrl(docsPlugin.docsUrl) && (
        <PluginDocsDrawer
          pluginId={docsPlugin.id}
          title={localizedPluginText(docsPlugin, language, 'displayName')}
          docsUrl={safeDocsUrl(docsPlugin.docsUrl)!}
          onDismiss={() => setDocsPlugin(null)}
        />
      )}

      {confirmDisable && (
        <ConfirmDialog
          title={t('plugins.disable_plugin_name', {
            name: localizedPluginText(confirmDisable, language, 'displayName'),
          })}
          confirmLabel={t('plugins.disable_plugin')}
          cancelLabel={t('common.cancel')}
          busy={busyId === `${confirmDisable.id}:disable`}
          onDismiss={() => setConfirmDisable(null)}
          onConfirm={() => void runAction(confirmDisable, 'disable')}
        >
          <p>{t('plugins.disabling_id_will_also_cascade_stop_these', { id: confirmDisable.id })}</p>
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
