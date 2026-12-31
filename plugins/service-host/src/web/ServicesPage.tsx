import type { PluginHostContext } from '@coworker/plugin-sdk'
import {
  WEB_API_SERVICE,
  WEB_FORMAT_SERVICE,
  WEB_ROUTER_SERVICE,
  usePluginI18n,
} from '@coworker/web-contracts'
import {
  Alert,
  Close,
  Globe,
  Host,
  Plus,
  Retry,
  Search,
  Settings,
  Signal,
} from '@coworker/ui/icons'
import {
  Button,
  DisclosureRow,
  EmptyState,
  Field,
  Input,
  LoadingState,
  SearchField,
  SegmentedControl,
  Select,
  Switch,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import {
  CopyButton,
  Dialog,
  Drawer,
  FilterBar,
  MetricCard,
  NoticeBanner,
  PageHeader,
  SettingsPage,
  StatGrid,
  useConfirm,
} from '@coworker/ui/patterns'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import styles from './service-host.module.css'
import {
  ACCESS_VALUES,
  defaultCreateDraft,
  effectiveStatus,
  filterServices,
  formatLogEntries,
  isServiceReachable,
  normalizeSlug,
  serviceSource,
  statusTone,
  urlKind,
  validateCreateDraft,
  type CreateDraft,
  type CreateFieldErrors,
  type LogEntry,
  type LogStream,
  type ModeFilter,
  type Overview,
  type ServiceAccess,
  type ServiceItem,
  type ServiceMode,
  type StatusFilter,
} from './serviceView.js'

const PLUGIN_ID = 'builtin:service-host'
const SETTINGS_GROUP = 'service-host-config'
const POLL_INTERVAL_MS = 5_000

const ACCESS_LABEL_KEYS: Record<ServiceAccess, string> = {
  authenticated: 'access.authenticated',
  admin: 'access.admin',
  local_only: 'access.local_only',
  public: 'access.public',
}

const ACCESS_HINT_KEYS: Record<ServiceAccess, string> = {
  authenticated: 'access.authenticated_hint',
  admin: 'access.admin_hint',
  local_only: 'access.local_only_hint',
  public: 'access.public_hint',
}

const MODE_LABEL_KEYS: Record<ServiceMode, string> = {
  static: 'mode.static',
  managed: 'mode.managed',
  external: 'mode.external',
}

const isAccess = (value: string): value is ServiceAccess =>
  (ACCESS_VALUES as readonly string[]).includes(value)

export default function ServicesPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, PLUGIN_ID)
  const tRef = useRef(t)
  tRef.current = t
  const api = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const format = useMemo(() => ctx.services.require(WEB_FORMAT_SERVICE), [ctx])
  const router = useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx])
  const toast = useToast()
  const requestConfirm = useConfirm()
  const createFormId = useId()

  const [overview, setOverview] = useState<Overview | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [pendingActions, setPendingActions] = useState<Record<string, string>>({})
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({})

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all')

  const [creating, setCreating] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  const [createAttempted, setCreateAttempted] = useState(false)
  const [createError, setCreateError] = useState('')
  const [draft, setDraft] = useState<CreateDraft>(() => defaultCreateDraft())

  const [logs, setLogs] = useState<{ slug: string; name: string } | null>(null)
  const [logEntries, setLogEntries] = useState<LogEntry[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [logsError, setLogsError] = useState('')
  const [logStream, setLogStream] = useState<LogStream>('all')
  const [logTail, setLogTail] = useState(100)
  const [logAutoRefresh, setLogAutoRefresh] = useState(true)

  const mountedRef = useRef(true)
  const overviewAbortRef = useRef<AbortController | null>(null)
  const busyRef = useRef<Record<string, string>>({})
  const slugInputRef = useRef<HTMLInputElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const targetInputRef = useRef<HTMLInputElement>(null)
  const logsAbortRef = useRef<AbortController | null>(null)
  const logsInFlightRef = useRef(false)
  const logPreRef = useRef<HTMLPreElement>(null)
  const stickToBottomRef = useRef(true)

  const load = useCallback(
    async (mode: 'initial' | 'manual' | 'mutation' | 'poll' = 'poll'): Promise<boolean> => {
      if (mode === 'poll' && overviewAbortRef.current) return false
      overviewAbortRef.current?.abort()
      const controller = new AbortController()
      overviewAbortRef.current = controller
      if (mode === 'manual') setRefreshing(true)
      try {
        const next = await api.request<Overview>('/api/admin/service-host/overview', {
          signal: controller.signal,
        })
        if (!mountedRef.current || controller.signal.aborted) return false
        setOverview(next)
        setLoadError('')
        return true
      } catch (reason) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          (reason instanceof DOMException && reason.name === 'AbortError')
        ) {
          return false
        }
        setLoadError(
          reason instanceof Error && reason.message
            ? reason.message
            : tRef.current('notice.failed'),
        )
        return false
      } finally {
        if (overviewAbortRef.current === controller) overviewAbortRef.current = null
        if (mountedRef.current && !controller.signal.aborted) {
          setLoading(false)
          if (mode === 'manual') setRefreshing(false)
        }
      }
    },
    [api],
  )

  useEffect(() => {
    mountedRef.current = true
    void load('initial')
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void load('poll')
      }
    }, POLL_INTERVAL_MS)
    return () => {
      mountedRef.current = false
      overviewAbortRef.current?.abort()
      logsAbortRef.current?.abort()
      window.clearInterval(timer)
    }
  }, [load])

  const setCardBusy = (slug: string, action: string | null) => {
    if (action) busyRef.current = { ...busyRef.current, [slug]: action }
    else {
      const next = { ...busyRef.current }
      delete next[slug]
      busyRef.current = next
    }
    setPendingActions(busyRef.current)
  }

  const clearActionError = (slug: string) => {
    setActionErrors((current) => {
      if (!(slug in current)) return current
      const next = { ...current }
      delete next[slug]
      return next
    })
  }

  const runAction = async (
    slug: string,
    action: string,
    request: () => Promise<unknown>,
    successKey?: string,
  ): Promise<boolean> => {
    if (busyRef.current[slug]) return false
    setCardBusy(slug, action)
    clearActionError(slug)
    try {
      await request()
      if (mountedRef.current && successKey) toast({ message: t(successKey) })
      await load('mutation')
      return true
    } catch (reason) {
      if (mountedRef.current) {
        setActionErrors((current) => ({
          ...current,
          [slug]: reason instanceof Error && reason.message ? reason.message : t('notice.failed'),
        }))
      }
      return false
    } finally {
      setCardBusy(slug, null)
    }
  }

  const accessAllowed = (access: string) =>
    access !== 'public' || overview?.config['allowPublicExposure'] === true

  const accessOptions = ACCESS_VALUES.map((value) => ({
    value,
    label:
      value === 'public' && !accessAllowed('public')
        ? `${t(ACCESS_LABEL_KEYS[value])} · ${t('access.public_locked')}`
        : t(ACCESS_LABEL_KEYS[value]),
    disabled: value === 'public' && !accessAllowed('public'),
  }))

  const openCreate = () => {
    setDraft(defaultCreateDraft(overview?.config))
    setCreateAttempted(false)
    setCreateError('')
    setCreateBusy(false)
    setCreating(true)
  }

  const closeCreate = () => {
    if (!createBusy) setCreating(false)
  }

  const openLogs = (service: ServiceItem) => {
    logsAbortRef.current?.abort()
    stickToBottomRef.current = true
    setLogStream('all')
    setLogTail(100)
    setLogEntries([])
    setLogsError('')
    setLogsLoading(true)
    setLogs({ slug: service.spec.slug, name: service.spec.name })
  }

  const closeLogs = useCallback(() => {
    logsAbortRef.current?.abort()
    logsAbortRef.current = null
    setLogs(null)
    setLogEntries([])
    setLogsError('')
    setLogsLoading(false)
  }, [])

  const loadLogs = useCallback(
    async (slug: string, stream: LogStream, tail: number, showLoading: boolean) => {
      if (!showLoading && logsInFlightRef.current) return
      logsAbortRef.current?.abort()
      const controller = new AbortController()
      logsAbortRef.current = controller
      logsInFlightRef.current = true
      if (showLoading) setLogsLoading(true)
      try {
        const result = await api.request<LogEntry[]>(
          `/api/admin/service-host/services/${encodeURIComponent(slug)}/logs?tail=${tail}&stream=${stream}`,
          { signal: controller.signal },
        )
        if (controller.signal.aborted || !mountedRef.current) return
        setLogEntries(Array.isArray(result) ? result : [])
        setLogsError('')
      } catch (reason) {
        if (
          controller.signal.aborted ||
          (reason instanceof DOMException && reason.name === 'AbortError') ||
          !mountedRef.current
        ) {
          return
        }
        setLogsError(
          reason instanceof Error && reason.message
            ? reason.message
            : tRef.current('notice.failed'),
        )
      } finally {
        if (logsAbortRef.current === controller) {
          logsAbortRef.current = null
          logsInFlightRef.current = false
          if (mountedRef.current && !controller.signal.aborted) setLogsLoading(false)
        }
      }
    },
    [api],
  )

  useEffect(() => {
    if (!logs) return
    void loadLogs(logs.slug, logStream, logTail, true)
  }, [logs, logStream, logTail, loadLogs])

  useEffect(() => {
    if (!logs || !logAutoRefresh) return
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void loadLogs(logs.slug, logStream, logTail, false)
      }
    }, 3_000)
    return () => window.clearInterval(timer)
  }, [logs, logStream, logTail, logAutoRefresh, loadLogs])

  useEffect(() => {
    if (!stickToBottomRef.current || !logPreRef.current) return
    logPreRef.current.scrollTop = logPreRef.current.scrollHeight
  }, [logEntries])

  const rows = useMemo(() => overview?.services ?? [], [overview])
  const filteredRows = useMemo(
    () => filterServices(rows, { query, status: statusFilter, mode: modeFilter }),
    [rows, query, statusFilter, modeFilter],
  )
  const filtersActive = Boolean(query.trim() || statusFilter !== 'all' || modeFilter !== 'all')
  const clearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setModeFilter('all')
  }

  const maxServices =
    typeof overview?.config['maxServices'] === 'number'
      ? Number(overview.config['maxServices'])
      : undefined
  const maxRunningProcesses =
    typeof overview?.config['maxRunningProcesses'] === 'number'
      ? Number(overview.config['maxRunningProcesses'])
      : undefined
  const limitReached = maxServices !== undefined && rows.length >= maxServices

  const fieldErrors: CreateFieldErrors = useMemo(
    () =>
      validateCreateDraft(
        draft,
        rows.map((service) => service.spec.slug),
      ),
    [draft, rows],
  )
  const visibleFieldErrors = createAttempted ? fieldErrors : {}
  const draftDirty = Boolean(draft.slug || draft.name || draft.rootDir || draft.targetUrl)

  const submitCreate = async () => {
    setCreateAttempted(true)
    setCreateError('')
    if (Object.keys(fieldErrors).length > 0) {
      if (fieldErrors.slug) slugInputRef.current?.focus()
      else if (fieldErrors.name) nameInputRef.current?.focus()
      else targetInputRef.current?.focus()
      return
    }
    if (limitReached || createBusy) return
    setCreateBusy(true)
    try {
      await api.request('/api/admin/service-host/services', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: normalizeSlug(draft.slug),
          name: draft.name.trim(),
          mode: draft.mode,
          access: draft.access,
          ...(draft.mode === 'static' && draft.rootDir.trim()
            ? { rootDir: draft.rootDir.trim() }
            : {}),
          ...(draft.mode === 'external' ? { targetUrl: draft.targetUrl.trim() } : {}),
        }),
      })
      await load('mutation')
      toast({ message: t('notice.created', { name: draft.name.trim() }) })
      setCreating(false)
      setDraft(defaultCreateDraft(overview?.config))
    } catch (reason) {
      setCreateError(
        reason instanceof Error && reason.message ? reason.message : t('notice.failed'),
      )
    } finally {
      setCreateBusy(false)
    }
  }

  const confirmDelete = (service: ServiceItem) => {
    const slug = service.spec.slug
    void requestConfirm({
      title: t('delete.title'),
      description: t('delete.description', { slug }),
      tone: 'danger',
      confirmLabel: t('action.delete'),
      cancelLabel: t('action.cancel'),
      onConfirm: async () => {
        await api.request(`/api/admin/service-host/services/${encodeURIComponent(slug)}`, {
          method: 'DELETE',
        })
        setLogs((current) => (current?.slug === slug ? null : current))
        await load('mutation')
        toast({ message: t('notice.deleted', { slug }) })
      },
    })
  }

  const renderLifecycleActions = (service: ServiceItem, cardBusy: string) => {
    const slug = service.spec.slug
    const locked = Boolean(cardBusy)
    if (service.spec.mode === 'managed') {
      const active = service.spec.enabled && service.status !== 'failed'
      return active ? (
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() =>
              void runAction(
                slug,
                'restart',
                () =>
                  api.request(
                    `/api/admin/service-host/services/${encodeURIComponent(slug)}/restart`,
                    { method: 'POST' },
                  ),
                'notice.updated',
              )
            }
          >
            {cardBusy === 'restart' ? t('action.working') : t('action.restart')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() =>
              void runAction(
                slug,
                'stop',
                () =>
                  api.request(`/api/admin/service-host/services/${encodeURIComponent(slug)}/stop`, {
                    method: 'POST',
                  }),
                'notice.updated',
              )
            }
          >
            {cardBusy === 'stop' ? t('action.working') : t('action.stop')}
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="primary"
          disabled={locked}
          onClick={() =>
            void runAction(
              slug,
              'start',
              () =>
                api.request(`/api/admin/service-host/services/${encodeURIComponent(slug)}/start`, {
                  method: 'POST',
                }),
              'notice.updated',
            )
          }
        >
          {cardBusy === 'start' ? t('action.working') : t('action.start')}
        </Button>
      )
    }

    const enabled = service.spec.enabled
    return (
      <Button
        size="sm"
        variant={enabled ? 'outline' : 'primary'}
        disabled={locked}
        onClick={() =>
          void runAction(
            slug,
            enabled ? 'stop' : 'start',
            () =>
              api.request(
                `/api/admin/service-host/services/${encodeURIComponent(slug)}/${enabled ? 'stop' : 'start'}`,
                { method: 'POST' },
              ),
            'notice.updated',
          )
        }
      >
        {cardBusy === 'start' || cardBusy === 'stop'
          ? t('action.working')
          : t(enabled ? 'action.disable' : 'action.enable')}
      </Button>
    )
  }

  const renderCard = (service: ServiceItem) => {
    const slug = service.spec.slug
    const state = effectiveStatus(service)
    const reachable = isServiceReachable(service)
    const cardBusy = pendingActions[slug] ?? ''
    const source = serviceSource(service)
    const meta = [
      service.port !== null ? t('service.port', { port: service.port }) : '',
      service.pid !== null ? `PID ${service.pid}` : '',
      service.spec.mode === 'managed' && service.restartCount
        ? t('service.restarts', { count: service.restartCount })
        : '',
      service.startedAt ? t('service.started', { time: format.dateTime(service.startedAt) }) : '',
      service.spec.expiresAt
        ? t('service.expires', { time: format.dateTime(service.spec.expiresAt) })
        : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const selectedAccess = isAccess(service.spec.access)
      ? service.spec.access
      : ('authenticated' as ServiceAccess)

    return (
      <article className={styles.card} key={slug} data-cw-service-slug={slug}>
        <div className={styles.cardTop}>
          <div className={styles.cardHeading}>
            <h2 className={styles.cardTitle}>{service.spec.name}</h2>
            <code className={styles.slug}>{slug}</code>
          </div>
          <div className={styles.tags}>
            <Tag>{t(MODE_LABEL_KEYS[service.spec.mode])}</Tag>
            <Tag shape="pill" tone={statusTone(state)} dot>
              {t(`status.${state}`)}
            </Tag>
          </div>
        </div>

        {meta && <p className={styles.metaLine}>{meta}</p>}

        {source && (
          <div className={styles.sourceBox}>
            <span className={styles.sourceLabel}>{t(source.labelKey)}</span>
            <code className={styles.sourceValue} title={source.value}>
              {source.value}
            </code>
          </div>
        )}

        {service.error && (
          <NoticeBanner className={styles.notice} tone="danger" role="alert">
            <Alert size={15} />
            <span className={styles.noticeText}>{service.error}</span>
          </NoticeBanner>
        )}

        {actionErrors[slug] && (
          <NoticeBanner className={styles.notice} tone="danger" role="alert">
            <Alert size={15} />
            <span className={styles.noticeText}>{actionErrors[slug]}</span>
            <Button size="sm" variant="ghost" onClick={() => clearActionError(slug)}>
              {t('action.close')}
            </Button>
          </NoticeBanner>
        )}

        {service.urls.length > 0 && (
          <div className={styles.urls}>
            <span className={styles.urlsLabel}>{t('service.urls_label')}</span>
            {service.urls.map((url) => (
              <div className={styles.urlRow} key={url}>
                <span className={styles.urlKind}>{t(`url.${urlKind(url)}`)}</span>
                {reachable ? (
                  <a
                    className={styles.urlLink}
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    title={url}
                  >
                    {url}
                  </a>
                ) : (
                  <span className={styles.urlText} title={url}>
                    {url}
                  </span>
                )}
                <CopyButton
                  iconOnly
                  variant="ghost"
                  size="sm"
                  value={url}
                  label={t('action.copy')}
                  copiedLabel={t('action.copied')}
                  failedLabel={t('notice.failed')}
                />
                {reachable ? (
                  <a className={styles.urlOpen} href={url} target="_blank" rel="noreferrer">
                    {t('action.open')}
                  </a>
                ) : (
                  <span className={styles.urlUnavailable} title={t('service.open_unavailable')}>
                    {t('action.open')}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        <Field
          className={styles.accessField}
          label={t('service.access_label')}
          hint={t(
            selectedAccess === 'public' && !accessAllowed('public')
              ? 'access.public_blocked_hint'
              : ACCESS_HINT_KEYS[selectedAccess],
          )}
        >
          {(control) => (
            <Select
              {...control}
              className={styles.accessSelect}
              value={service.spec.access}
              disabled={Boolean(cardBusy)}
              onChange={(access) =>
                void runAction(
                  slug,
                  'access',
                  () =>
                    api.request(
                      `/api/admin/service-host/services/${encodeURIComponent(slug)}/access`,
                      {
                        method: 'PATCH',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ access }),
                      },
                    ),
                  'notice.updated',
                )
              }
              options={accessOptions}
            />
          )}
        </Field>

        <div className={styles.cardFooter}>
          <div className={styles.buttonGroup}>{renderLifecycleActions(service, cardBusy)}</div>
          <div className={styles.buttonGroup}>
            {service.spec.mode === 'managed' && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(cardBusy)}
                onClick={() => openLogs(service)}
              >
                {t('action.logs')}
              </Button>
            )}
            <Button
              size="sm"
              variant="danger"
              disabled={Boolean(cardBusy)}
              onClick={() => confirmDelete(service)}
            >
              {t('action.delete')}
            </Button>
          </div>
        </div>
      </article>
    )
  }

  const defaultAccessLabel =
    typeof overview?.config['defaultAccess'] === 'string' &&
    isAccess(overview.config['defaultAccess'])
      ? t(ACCESS_LABEL_KEYS[overview.config['defaultAccess'] as ServiceAccess])
      : t(ACCESS_LABEL_KEYS.authenticated)

  return (
    <SettingsPage wide className={styles.page} data-cw-plugin-panel={PLUGIN_ID}>
      <PageHeader
        title={t('page.title')}
        description={t('page.summary')}
        actions={
          <div className={styles.headerActions}>
            <Button variant="outline" disabled={refreshing} onClick={() => void load('manual')}>
              <Retry size={14} className={refreshing ? styles.spin : undefined} />
              {t(refreshing ? 'page.refreshing' : 'action.refresh')}
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                router.navigate(`/admin/settings?group=${encodeURIComponent(SETTINGS_GROUP)}`)
              }
            >
              <Settings size={14} />
              {t('action.open_settings')}
            </Button>
            <Button variant="primary" disabled={!overview} onClick={openCreate}>
              <Plus size={15} />
              {t('action.create')}
            </Button>
          </div>
        }
      />

      {overview?.config['subpathOriginPolicy'] === 'trusted' && (
        <NoticeBanner className={styles.notice} tone="warning" role="alert">
          <Alert size={16} />
          <span className={styles.noticeText}>{t('routing.trusted')}</span>
        </NoticeBanner>
      )}

      {overview?.config['allowPublicExposure'] === true &&
        rows.some((service) => service.spec.enabled && service.spec.access === 'public') && (
          <NoticeBanner className={styles.notice} tone="warning" role="status">
            <Alert size={16} />
            <span className={styles.noticeText}>{t('routing.public_active')}</span>
          </NoticeBanner>
        )}

      {loadError && (
        <NoticeBanner
          className={styles.notice}
          tone="danger"
          role="alert"
          title={loadError}
          actions={
            <Button size="sm" variant="outline" onClick={() => void load('manual')}>
              {t('action.retry')}
            </Button>
          }
        />
      )}

      {loading && !overview ? (
        <LoadingState message={t('page.loading')} />
      ) : overview ? (
        <>
          <StatGrid>
            <MetricCard
              label={t('summary.total')}
              value={rows.length}
              note={
                maxServices !== undefined
                  ? t('summary.limit_note', { count: maxServices })
                  : undefined
              }
              icon={<Host size={16} className={styles.metricsIcon} />}
            />
            <MetricCard
              label={t('summary.running')}
              value={rows.filter((service) => effectiveStatus(service) === 'running').length}
              note={t('summary.starting_note', {
                count: rows.filter((service) => effectiveStatus(service) === 'starting').length,
              })}
              icon={<Signal size={16} className={styles.metricsIcon} />}
            />
            <MetricCard
              label={t('summary.processes')}
              value={`${overview.runningProcesses} / ${maxRunningProcesses ?? '—'}`}
              note={t('summary.process_note')}
              icon={<Settings size={16} className={styles.metricsIcon} />}
            />
            <MetricCard
              label={t('summary.failed')}
              value={rows.filter((service) => effectiveStatus(service) === 'failed').length}
              note={t('summary.public_note', {
                count: rows.filter(
                  (service) => service.spec.enabled && service.spec.access === 'public',
                ).length,
              })}
              icon={<Alert size={16} className={styles.metricsIcon} />}
            />
          </StatGrid>

          {rows.length === 0 ? (
            <EmptyState
              bordered
              align="center"
              icon={<Host size={22} />}
              message={
                <>
                  <strong>{t('empty.title')}</strong>
                  <p>{t('empty.description')}</p>
                </>
              }
              action={
                <Button variant="primary" onClick={openCreate}>
                  <Plus size={15} />
                  {t('action.create')}
                </Button>
              }
              hint={t('empty.hint')}
            />
          ) : (
            <>
              <div className={styles.toolbar}>
                <div className={styles.toolbarTop}>
                  <SearchField
                    value={query}
                    onChange={setQuery}
                    aria-label={t('filter.search_placeholder')}
                    placeholder={t('filter.search_placeholder')}
                    decoration={{
                      className: styles.search,
                      icon: <Search size={15} />,
                      clear: { label: t('filter.search_clear'), icon: <Close size={13} /> },
                    }}
                  />
                  <div className={styles.filters}>
                    <FilterBar
                      label={t('filter.status_label')}
                      value={statusFilter}
                      onChange={setStatusFilter}
                      options={[
                        { value: 'all', label: t('filter.all') },
                        { value: 'running', label: t('status.running') },
                        { value: 'stopped', label: t('status.stopped') },
                        { value: 'failed', label: t('status.failed') },
                      ]}
                    />
                    <Select
                      className={styles.modeFilter}
                      aria-label={t('filter.mode_label')}
                      value={modeFilter}
                      onChange={(value) => setModeFilter(value as ModeFilter)}
                      options={[
                        { value: 'all', label: t('filter.mode_all') },
                        ...(['static', 'managed', 'external'] as const).map((mode) => ({
                          value: mode,
                          label: t(MODE_LABEL_KEYS[mode]),
                        })),
                      ]}
                    />
                  </div>
                </div>
                <div className={styles.resultsMeta}>
                  <p className={styles.resultsCount}>
                    {t('results.count', { visible: filteredRows.length, total: rows.length })}
                  </p>
                  {filtersActive && (
                    <Button size="sm" variant="ghost" onClick={clearFilters}>
                      {t('filter.clear')}
                    </Button>
                  )}
                </div>
              </div>

              {filteredRows.length === 0 ? (
                <EmptyState
                  announce
                  bordered
                  align="center"
                  icon={<Search size={22} />}
                  message={
                    <>
                      <strong>{t('filter.empty_title')}</strong>
                      <p>{t('filter.empty_description')}</p>
                    </>
                  }
                  action={
                    <Button variant="outline" onClick={clearFilters}>
                      {t('filter.clear')}
                    </Button>
                  }
                />
              ) : (
                <div className={styles.list}>{filteredRows.map(renderCard)}</div>
              )}
            </>
          )}

          <DisclosureRow
            variant="card"
            icon={<Globe size={17} />}
            badge={
              <Tag
                shape="pill"
                tone={overview.config['subpathOriginPolicy'] === 'trusted' ? 'warning' : 'neutral'}
              >
                {t(
                  overview.config['subpathOriginPolicy'] === 'trusted'
                    ? 'routing.badge_trusted'
                    : 'routing.badge_isolated',
                )}
              </Tag>
            }
            summary={t('routing.title')}
            description={t('routing.detail')}
          >
            <div className={styles.routingBody}>
              <p className={styles.routingHintText}>{t('routing.hint')}</p>
              <dl className={styles.routingFacts}>
                <div className={styles.routingFact}>
                  <dt>{t('routing.fact_default_access_label')}</dt>
                  <dd>{defaultAccessLabel}</dd>
                </div>
                <div className={styles.routingFact}>
                  <dt>{t('routing.fact_public_policy_label')}</dt>
                  <dd>
                    {t(
                      overview.config['allowPublicExposure'] === true
                        ? 'routing.allowed'
                        : 'routing.disallowed',
                    )}
                  </dd>
                </div>
                <div className={styles.routingFact}>
                  <dt>{t('routing.fact_origin_policy_label')}</dt>
                  <dd>
                    {t(
                      overview.config['subpathOriginPolicy'] === 'trusted'
                        ? 'routing.origin_trusted'
                        : 'routing.origin_sandbox',
                    )}
                  </dd>
                </div>
                <div className={styles.routingFact}>
                  <dt>{t('routing.fact_ports_label')}</dt>
                  <dd>
                    {Number(overview.config['portRangeStart'] ?? 19100)}–
                    {Number(overview.config['portRangeEnd'] ?? 19999)}
                  </dd>
                </div>
              </dl>
              <div className={styles.routingFooter}>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    router.navigate(`/admin/settings?group=${encodeURIComponent(SETTINGS_GROUP)}`)
                  }
                >
                  <Settings size={13} />
                  {t('action.open_settings')}
                </Button>
              </div>
            </div>
          </DisclosureRow>
        </>
      ) : null}

      {creating && (
        <Dialog
          title={t('create.title')}
          description={t('create.description')}
          closeLabel={t('action.close')}
          size="lg"
          busy={createBusy}
          dismissOnBackdrop={!draftDirty}
          onDismiss={closeCreate}
          footer={
            <div className={styles.formFooter}>
              <Button variant="outline" disabled={createBusy} onClick={closeCreate}>
                {t('action.cancel')}
              </Button>
              <Button
                variant="primary"
                type="submit"
                form={createFormId}
                disabled={createBusy || limitReached}
              >
                {t(createBusy ? 'action.creating' : 'action.create')}
              </Button>
            </div>
          }
        >
          <form
            id={createFormId}
            className={styles.form}
            noValidate
            onSubmit={(event) => {
              event.preventDefault()
              void submitCreate()
            }}
          >
            {limitReached && maxServices !== undefined && (
              <NoticeBanner className={styles.formNotice} tone="warning" role="status">
                <Alert size={16} />
                <span className={styles.noticeText}>
                  {t('create.limit_reached', { count: rows.length, max: maxServices })}
                </span>
              </NoticeBanner>
            )}
            {createError && (
              <NoticeBanner className={styles.formNotice} tone="danger" role="alert">
                <Alert size={16} />
                <span className={styles.noticeText}>{createError}</span>
              </NoticeBanner>
            )}

            <Field className={styles.formField} label={t('create.mode')}>
              <SegmentedControl
                label={t('create.mode')}
                value={draft.mode}
                disabled={createBusy}
                onChange={(mode) =>
                  setDraft({
                    ...draft,
                    mode: mode === 'external' ? 'external' : 'static',
                  })
                }
                options={[
                  {
                    value: 'static',
                    label: t('mode.static'),
                    description: t('mode.static_desc'),
                  },
                  {
                    value: 'external',
                    label: t('mode.external'),
                    description: t('mode.external_desc'),
                  },
                ]}
              />
            </Field>

            <div className={styles.formGrid}>
              <Field
                className={styles.formField}
                label={t('create.slug')}
                required
                hint={t('create.slug_hint')}
                error={
                  visibleFieldErrors.slug ? t(`validation.${visibleFieldErrors.slug}`) : undefined
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    ref={slugInputRef}
                    value={draft.slug}
                    placeholder="my-site"
                    maxLength={64}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={createBusy}
                    onChange={(event) => setDraft({ ...draft, slug: event.target.value })}
                  />
                )}
              </Field>
              <Field
                className={styles.formField}
                label={t('create.name')}
                required
                error={
                  visibleFieldErrors.name ? t(`validation.${visibleFieldErrors.name}`) : undefined
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    ref={nameInputRef}
                    value={draft.name}
                    placeholder={t('create.name_placeholder')}
                    maxLength={120}
                    disabled={createBusy}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  />
                )}
              </Field>
            </div>

            {draft.mode === 'static' ? (
              <Field
                className={styles.formField}
                label={t('create.root')}
                hint={t('create.root_hint')}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={draft.rootDir}
                    placeholder="services/my-site"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={createBusy}
                    onChange={(event) => setDraft({ ...draft, rootDir: event.target.value })}
                  />
                )}
              </Field>
            ) : (
              <Field
                className={styles.formField}
                label={t('create.target')}
                required
                hint={t('create.target_hint')}
                error={
                  visibleFieldErrors.targetUrl
                    ? t(`validation.${visibleFieldErrors.targetUrl}`)
                    : undefined
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    ref={targetInputRef}
                    type="url"
                    value={draft.targetUrl}
                    placeholder="http://127.0.0.1:3000"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={createBusy}
                    onChange={(event) => setDraft({ ...draft, targetUrl: event.target.value })}
                  />
                )}
              </Field>
            )}

            <Field
              className={styles.formField}
              label={t('create.access')}
              hint={t(
                ACCESS_HINT_KEYS[
                  isAccess(draft.access) ? (draft.access as ServiceAccess) : 'authenticated'
                ],
              )}
            >
              {(control) => (
                <Select
                  {...control}
                  value={draft.access}
                  disabled={createBusy}
                  onChange={(access) => setDraft({ ...draft, access })}
                  options={accessOptions}
                />
              )}
            </Field>
          </form>
        </Dialog>
      )}

      {logs && (
        <Drawer
          title={t('logs.title', { slug: logs.slug })}
          description={t('logs.description')}
          closeLabel={t('action.close')}
          size="lg"
          onDismiss={closeLogs}
        >
          <div className={styles.logsStack}>
            <div className={styles.logsToolbar}>
              <div className={styles.logsFilters}>
                <FilterBar
                  label={t('logs.stream_label')}
                  value={logStream}
                  onChange={(value) => setLogStream(value)}
                  options={[
                    { value: 'all', label: t('logs.stream.all') },
                    { value: 'stdout', label: t('logs.stream.stdout') },
                    { value: 'stderr', label: t('logs.stream.stderr') },
                  ]}
                />
                <Select
                  className={styles.logsSelect}
                  aria-label={t('logs.tail_label')}
                  value={String(logTail)}
                  onChange={(value) => setLogTail(Number(value) || 100)}
                  options={[
                    { value: '100', label: t('logs.tail_lines', { count: 100 }) },
                    { value: '200', label: t('logs.tail_lines', { count: 200 }) },
                    { value: '500', label: t('logs.tail_lines', { count: 500 }) },
                  ]}
                />
              </div>
            </div>
            <div className={styles.logsToolbar}>
              <Switch
                checked={logAutoRefresh}
                onChange={(event) => setLogAutoRefresh(event.target.checked)}
              >
                {t('logs.auto_refresh')}
              </Switch>
              <div className={styles.buttonGroup}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={logsLoading}
                  onClick={() => {
                    stickToBottomRef.current = true
                    void loadLogs(logs.slug, logStream, logTail, true)
                  }}
                >
                  {logsLoading ? t('action.working') : t('action.refresh')}
                </Button>
                <CopyButton
                  value={formatLogEntries(logEntries)}
                  label={t('action.copy')}
                  copiedLabel={t('action.copied')}
                  failedLabel={t('notice.failed')}
                  disabled={logEntries.length === 0}
                />
              </div>
            </div>

            {logsError && (
              <NoticeBanner className={styles.notice} tone="danger" role="alert">
                <Alert size={15} />
                <span className={styles.noticeText}>{logsError}</span>
              </NoticeBanner>
            )}

            {logsLoading && logEntries.length === 0 ? (
              <LoadingState message={t('logs.loading')} />
            ) : logEntries.length === 0 ? (
              <div className={styles.logEmpty}>
                <strong>{t('logs.empty')}</strong>
                <p>{t('logs.empty_hint')}</p>
              </div>
            ) : (
              <pre
                ref={logPreRef}
                className={styles.logPre}
                tabIndex={0}
                aria-label={t('logs.title', { slug: logs.slug })}
                onScroll={(event) => {
                  const element = event.currentTarget
                  stickToBottomRef.current =
                    element.scrollHeight - element.scrollTop - element.clientHeight < 48
                }}
              >
                {formatLogEntries(logEntries)}
              </pre>
            )}
          </div>
        </Drawer>
      )}
    </SettingsPage>
  )
}
